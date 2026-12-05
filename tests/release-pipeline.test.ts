import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  androidVersionCode,
  bumpVersion,
  checkVersions,
  FILES,
  parseVersion,
} from "../scripts/bump-version.mjs";
import {
  markdownToPlain,
  parseNotes,
  renderPlatformNotes,
  renderReleaseBody,
  renderTestflight,
  TESTFLIGHT_INTRO,
  TESTFLIGHT_LIMIT,
  validateNotes,
} from "../scripts/release-notes.mjs";
import { androidApkName, compareAssets, expectedAssets } from "../scripts/release-assets.mjs";
import { notesForUpdater } from "../scripts/update-notes.mjs";
import { extractLocaleNotes } from "../src/services/updateNotes.ts";

const repoFile = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// ---------------------------------------------------------------------------
// One version number
// ---------------------------------------------------------------------------

/** The real files, held in memory so a bump can be checked without writing. */
function realTree() {
  const files = new Map<string, string>(FILES.map(({ file }) => [file, repoFile(file)]));
  return {
    files,
    read: (f: string) => {
      const text = files.get(f);
      if (text === undefined) throw new Error(`not loaded: ${f}`);
      return text;
    },
    write: (f: string, t: string) => void files.set(f, t),
  };
}

test("the repository's version files agree today", () => {
  const tree = realTree();
  const { ok, rows } = checkVersions(tree.read);
  assert.ok(ok, JSON.stringify(rows.filter((r) => !r.ok)));
});

test("a bump moves every file and nothing else", () => {
  const tree = realTree();
  const before = new Map(tree.files);
  bumpVersion("9.8.7", tree.read, tree.write);
  const after = checkVersions(tree.read);
  assert.equal(after.version, "9.8.7");
  assert.ok(after.ok, JSON.stringify(after.rows));
  for (const [file, text] of tree.files) {
    const old = before.get(file)!;
    // Only the version strings changed: same line count, and every changed
    // line carries the new version.
    const a = old.split("\n");
    const b = text.split("\n");
    assert.equal(a.length, b.length, file);
    const changed = b.filter((line, i) => line !== a[i]);
    assert.ok(changed.length > 0, `${file} unchanged`);
    for (const line of changed) assert.match(line, /9\.8\.7/, `${file}: ${line}`);
  }
});

test("the iOS plist keeps its hand-written UTImportedTypeDeclarations comment", () => {
  // xcodegen has eaten this comment three times; a text edit must not.
  const tree = realTree();
  const plist = "src-tauri/gen/apple/lantern_iOS/Info.plist";
  const comment = /<!--[\s\S]*?-->\s*<key>UTImportedTypeDeclarations<\/key>/;
  assert.match(tree.read(plist), comment);
  bumpVersion("9.8.7", tree.read, tree.write);
  assert.match(tree.read(plist), comment);
});

test("a pre-release version gives the iOS plist only its numeric core", () => {
  const tree = realTree();
  bumpVersion("4.0.1-rc.1", tree.read, tree.write);
  const plist = tree.read("src-tauri/gen/apple/lantern_iOS/Info.plist");
  assert.match(plist, /<key>CFBundleShortVersionString<\/key>\s*<string>4\.0\.1<\/string>/);
  assert.match(tree.read("src-tauri/tauri.conf.json"), /"version": "4\.0\.1-rc\.1"/);
  assert.ok(checkVersions(tree.read).ok);
});

test("a lagging file fails the check", () => {
  const tree = realTree();
  const plist = "src-tauri/gen/apple/lantern_iOS/Info.plist";
  tree.write(plist, tree.read(plist).replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]*/, "$12.15.5"));
  const { ok, rows } = checkVersions(tree.read);
  assert.equal(ok, false);
  assert.deepEqual(rows.filter((r) => !r.ok).map((r) => r.file), [plist]);
});

test("a bump refuses a malformed version without touching anything", () => {
  const tree = realTree();
  const before = new Map(tree.files);
  assert.throws(() => bumpVersion("4.0", tree.read, tree.write), /not a version/);
  assert.deepEqual(tree.files, before);
});

test("Android version codes follow Tauri's derivation and keep increasing", () => {
  assert.equal(androidVersionCode("4.0.0"), 4_000_000);
  assert.equal(androidVersionCode("4.1.12"), 4_001_012);
  assert.ok(androidVersionCode("4.10.0") > androidVersionCode("4.9.999"));
  assert.throws(() => androidVersionCode("4.1000.0"));
  assert.equal(parseVersion("4.0.1-rc.1").core, "4.0.1");
});

// ---------------------------------------------------------------------------
// One notes file
// ---------------------------------------------------------------------------

const SOURCE = `<a id="chinese"></a>
## 简体中文

所有设备都更新到 4.1.0 才能互相同步。

### 新功能
- **备份**：每天一份。
  - 最多保留 7 天。
- [macOS] 红绿灯不再压着头像。
- [iPhone] 浮动栏换成玻璃。

### 问题修复
- 修好了 \`it's\` 查不到，见 [#75](https://example.com/75)。
- [macOS][Windows] 桌面版拖入导入有进度。

<a id="english"></a>
## English

Update every device to 4.1.0 before they can sync with each other.

### What's New
- **Backup**: one a day.
  - The last 7 days are kept.
- [macOS] The traffic lights no longer cover the avatar.
- [iPhone] The floating bar is glass now.

### Bug Fixes
- \`it's\` is found again, see [#75](https://example.com/75).
- [macOS][Windows] Dropping books into the window shows progress.
`;

const BUILD = { macos: { result: "success", signed: true }, windows: { result: "success" } };

test("the template and the sample source are valid", () => {
  assert.deepEqual(validateNotes(repoFile("docs/releases/TEMPLATE.md")), []);
  assert.deepEqual(validateNotes(SOURCE), []);
});

test("validation names the mistakes people make", () => {
  assert.match(validateNotes(SOURCE.replace("[macOS] The traffic", "[iOS] The traffic")).join("\n"), /\[iOS\]/);
  assert.match(validateNotes(SOURCE.replace(/<a id="english">[\s\S]*/, "")).join("\n"), /english/);
  assert.match(validateNotes(`${SOURCE}\n### Download\n- x\n`).join("\n"), /generated from the build/);
  assert.match(
    validateNotes(SOURCE.replace("- [iPhone] The floating bar is glass now.\n", "")).join("\n"),
    /different number of items/,
  );
  // A link at the start of an item is not a tag.
  assert.deepEqual(validateNotes(SOURCE.replace("- 修好了", "- [#1](https://x) 修好了")), []);
});

test("the release page groups items by platform inside each language", () => {
  const body = renderReleaseBody(SOURCE, { tag: "v4.1.0", repo: "o/r", build: BUILD });
  const zh = body.slice(body.indexOf('<a id="chinese">'), body.indexOf('<a id="english">'));
  const order = ["所有设备都更新到", "### 全部平台", "#### 新功能", "**备份**", "最多保留", "#### 问题修复", "### macOS", "红绿灯", "拖入导入", "### Windows", "### iPhone", "浮动栏", "### 下载"];
  let at = -1;
  for (const needle of order) {
    const next = zh.indexOf(needle, at + 1);
    assert.ok(next > at, `"${needle}" out of order in:\n${zh}`);
    at = next;
  }
  // The desktop-only item is under both desktop platforms, nowhere else.
  assert.equal(zh.split("拖入导入").length - 1, 2);
  // Tags never reach the page.
  assert.doesNotMatch(body, /\[(macOS|Windows|iPhone)\]/);
  assert.match(body, /^\[简体中文\]\(#chinese\) · \[English\]\(#english\)/);
});

test("without platform tags the sections stay flat, like every release before", () => {
  const flat = SOURCE.split("\n").filter((l) => !/^- \[/.test(l)).join("\n");
  const body = renderReleaseBody(flat, { tag: "v4.1.0", repo: "o/r", build: BUILD });
  assert.doesNotMatch(body, /全部平台|All platforms|^####/m);
  assert.match(body, /^### 新功能$/m);
});

test("the download section speaks only of what was built", () => {
  const signed = renderReleaseBody(SOURCE, { tag: "v4.1.0", repo: "o/r", build: BUILD });
  assert.match(signed, /`Lantern_4\.1\.0_aarch64\.dmg`。安装包已使用 Developer ID 证书签名并通过 Apple 公证/);
  assert.match(signed, /`Lantern_4\.1\.0_x64-setup\.exe`/);
  assert.doesNotMatch(signed, /xattr/);

  const adhoc = renderReleaseBody(SOURCE, {
    tag: "v4.1.0",
    repo: "o/r",
    build: { macos: { result: "success", signed: false }, windows: { result: "failure" } },
  });
  assert.match(adhoc, /只有临时签名、未经 Apple 公证/);
  assert.doesNotMatch(adhoc, /通过 Apple 公证，/);
  assert.match(adhoc, /没有 Windows 安装包/);
  assert.match(adhoc, /has no Windows installer/);

  // The APK line follows the Android job; callers that pass no Android
  // result (every release before it) get no line at all.
  assert.doesNotMatch(signed, /\.apk/);
  const withApk = renderReleaseBody(SOURCE, {
    tag: "v4.1.0",
    repo: "o/r",
    build: { ...BUILD, android: { result: "success", key: "release" } },
  });
  assert.match(withApk, /\*\*Android\*\*（Android 7\.0 或更高版本）：`Lantern_4\.1\.0_arm64\.apk`/);
  assert.match(withApk, /\*\*Android\*\* \(Android 7\.0 or later\): `Lantern_4\.1\.0_arm64\.apk`/);
  assert.doesNotMatch(withApk, /临时密钥|throwaway/);
  const rehearsalApk = renderReleaseBody(SOURCE, {
    tag: "v4.1.0-rehearsal.1",
    repo: "o/r",
    build: { ...BUILD, android: { result: "success", key: "ci-key" } },
  });
  assert.match(rehearsalApk, /临时密钥签名/);
  assert.match(rehearsalApk, /throwaway key/);
  const noApk = renderReleaseBody(SOURCE, {
    tag: "v4.1.0",
    repo: "o/r",
    build: { ...BUILD, android: { result: "failure" } },
  });
  assert.match(noApk, /没有 Android 安装包/);
  assert.match(noApk, /has no Android installer/);
  assert.doesNotMatch(noApk, /arm64\.apk/);

  // At build time nothing is known yet, so nothing is claimed.
  const buildTime = renderReleaseBody(SOURCE, { tag: "v4.1.0", repo: "o/r" });
  assert.doesNotMatch(buildTime, /### 下载|### Download|公证|notarized/);
});

test("a tag without a notes file gets the neutral body; a pre-release says so", () => {
  const body = renderReleaseBody(null, { tag: "v4.0.1-rc.1", repo: "o/r", build: BUILD });
  assert.match(body, /Lantern v4\.0\.1-rc\.1 的安装包已准备完成。/);
  assert.match(body, /这是一个预发布版本/);
  assert.match(body, /This is a pre-release/);
  assert.match(body, /\/commits\/v4\.0\.1-rc\.1/);
  // A rehearsal's made-up tag does not rename the bundles it lists.
  const rehearsal = renderReleaseBody(null, { tag: "v4.0.1-rehearsal.1", repo: "o/r", build: BUILD, version: "3.3.0" });
  assert.match(rehearsal, /`Lantern_3\.3\.0_aarch64\.dmg`/);
  assert.match(rehearsal, /这是一个预发布版本/);
});

test("the updater shows the reader's language, all-platform items and its own platform only", () => {
  const body = renderReleaseBody(SOURCE, { tag: "v4.1.0", repo: "o/r", build: BUILD });
  const notes = notesForUpdater(body)!;
  // The download section never reaches the update prompt.
  assert.doesNotMatch(notes, /Lantern_4\.1\.0|### 下载|### Download/);

  const windows = extractLocaleNotes(notes, "zh", "windows")!;
  assert.match(windows, /所有设备都更新到/);
  assert.match(windows, /\*\*备份\*\*/);
  assert.match(windows, /拖入导入/);
  assert.match(windows, /^### Windows$/m);
  assert.doesNotMatch(windows, /红绿灯|浮动栏|### macOS|### iPhone|全部平台/);
  assert.doesNotMatch(windows, /Backup/);

  const mac = extractLocaleNotes(notes, "en", "macos")!;
  assert.match(mac, /traffic lights/);
  assert.match(mac, /Dropping books/);
  assert.doesNotMatch(mac, /glass|### Windows|备份/);

  // Without a platform (older callers) nothing is filtered.
  assert.match(extractLocaleNotes(notes, "zh")!, /红绿灯[\s\S]*浮动栏/);
});

test("the updater filter leaves releases without platform headings alone", () => {
  const legacy = notesForUpdater(repoFile("tests/fixtures/update-notes/release-body-v2.15.2.md"))!;
  assert.equal(extractLocaleNotes(legacy, "zh", "windows"), extractLocaleNotes(legacy, "zh"));
});

test("TestFlight gets the standing description plus the iPhone notes, as plain text", () => {
  const text = renderTestflight(SOURCE, "4.1.0");
  assert.ok(text.startsWith(TESTFLIGHT_INTRO));
  assert.match(text, /Lantern 4\.1\.0 更新内容/);
  assert.match(text, /• 备份：每天一份。/);
  assert.match(text, /浮动栏换成玻璃/);
  assert.match(text, /修好了 it's 查不到，见 #75。/);
  assert.doesNotMatch(text, /红绿灯|拖入导入|\*\*|`|\]\(/);
  assert.equal(renderTestflight(null, "4.1.0"), TESTFLIGHT_INTRO);
  const long = SOURCE.replace("每天一份。", "很长。".repeat(2000));
  assert.equal(renderTestflight(long, "4.1.0").length, TESTFLIGHT_LIMIT);
});

test("Android's notes are the all-platform items plus [Android] ones", () => {
  const source = SOURCE.replace("- [iPhone] 浮动栏换成玻璃。", "- [Android] 返回手势。");
  const notes = renderPlatformNotes(source, "zh", "android")!;
  assert.match(notes, /返回手势/);
  assert.match(notes, /\*\*备份\*\*/);
  assert.doesNotMatch(notes, /红绿灯|拖入导入/);
  assert.equal(markdownToPlain("### 新功能\n- **a** `b`"), "新功能：\n• a b");
  assert.equal(parseNotes(source).zh!.sections.length, 2);
});

// ---------------------------------------------------------------------------
// Asset list
// ---------------------------------------------------------------------------

test("the expected asset list is the seven files releases carry today", () => {
  const assets = expectedAssets("3.3.0").map((a) => ({ name: a.name, size: a.minBytes * 2 }));
  assert.deepEqual(
    assets.map((a) => a.name),
    [
      "Lantern_3.3.0_aarch64.dmg",
      "Lantern_3.3.0_x64-setup.exe",
      "Lantern_3.3.0_arm64.apk",
      "Lantern_3.3.0_x64-setup.exe.sig",
      "Lantern_aarch64.app.tar.gz",
      "Lantern_aarch64.app.tar.gz.sig",
      "latest.json",
    ],
  );
  assert.ok(compareAssets(assets, "3.3.0").ok);

  const missing = compareAssets(assets.slice(1), "3.3.0");
  assert.equal(missing.ok, false);
  assert.equal(missing.rows[0].status, "missing");

  const tiny = compareAssets([{ ...assets[0], size: 10 }, ...assets.slice(1)], "3.3.0");
  assert.equal(tiny.rows[0].status, "too small");

  const extra = compareAssets([...assets, { name: "Lantern_3.3.0_x64_en-US.msi", size: 9e6 }], "3.3.0");
  assert.equal(extra.rows.at(-1)!.status, "unexpected");

  // The Android update prompt links to this name (platform/update/mod.rs).
  assert.equal(androidApkName("4.0.0"), "Lantern_4.0.0_arm64.apk");
  assert.match(
    repoFile("src-tauri/src/platform/update/mod.rs"),
    /releases\/download\/v\{version\}\/Lantern_\{version\}_arm64\.apk/,
  );
  assert.equal(expectedAssets("4.0.0").find((a) => a.name.endsWith(".apk"))!.label, "Android 安装包");

  // A wrong version in a file name is a missing asset, not a pass.
  assert.equal(compareAssets(assets, "3.3.1").ok, false);
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

test("release.yml reads the notes file and no longer carries placeholder bodies", () => {
  const workflow = repoFile(".github/workflows/release.yml");
  assert.doesNotMatch(workflow, /的安装包已准备完成/);
  // Signed, signed rehearsal (not notarized), ad-hoc on macOS; Windows.
  assert.equal(workflow.match(/releaseBody: \$\{\{ needs\.prepare\.outputs\.body \}\}/g)?.length, 4);
  assert.match(workflow, /node scripts\/release-notes\.mjs body "\$TAG"/);
  assert.match(workflow, /node scripts\/bump-version\.mjs --check/);
  assert.match(workflow, /node scripts\/release-assets\.mjs/);
  // TestFlight rides the same tag, uploads only for a stable one.
  assert.match(workflow, /uses: \.\/\.github\/workflows\/ios-testflight\.yml/);
  assert.match(workflow, /upload: \$\{\{ !contains\(inputs\.tag \|\| github\.ref_name, '-'\) \}\}/);
  // A rehearsal may never be a stable release.
  assert.match(workflow, /a rehearsal needs a pre-release tag name/);
  // Android: the whole android-build.yml run, the release key only for a
  // pushed tag, and the APK attached only when that run passed.
  assert.match(workflow, /uses: \.\/\.github\/workflows\/android-build\.yml/);
  assert.match(workflow, /release_key: \$\{\{ github\.event_name == 'push' \}\}/);
  assert.match(workflow, /needs: \[prepare, build-macos, build-windows, build-android\]/);
  assert.match(workflow, /if: needs\.build-android\.result == 'success'/);
  assert.match(workflow, /--android-result "\$ANDROID_RESULT"/);
});

test("android-build.yml signs with the release key only when release.yml asks", () => {
  const workflow = repoFile(".github/workflows/android-build.yml");
  assert.match(workflow, /^  workflow_call:$/m);
  // No tag trigger of its own: release.yml is the one place a tag builds an APK.
  assert.doesNotMatch(workflow, /tags: \["v\*"\]/);
  for (const secret of ["ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS"]) {
    const uses = [...workflow.matchAll(new RegExp(`\\$\\{\\{ (.*)secrets\\.${secret}`, "g"))].map((m) => m[1]);
    // Once in the keystore check (rehearsals), once behind inputs.release_key.
    assert.deepEqual(uses, ["", "inputs.release_key && "], secret);
  }
  assert.match(workflow, /if: inputs\.check_release_key && !inputs\.release_key/);
});

test("ios-testflight.yml can be called and still has its manual button", () => {
  const workflow = repoFile(".github/workflows/ios-testflight.yml");
  assert.match(workflow, /^  workflow_call:$/m);
  assert.match(workflow, /^  workflow_dispatch:$/m);
  assert.match(workflow, /if: github\.event_name != 'pull_request' && inputs\.upload/);
  assert.match(workflow, /--next-build-number/);
});

test("every row of release-candidate.yml is a workflow that accepts the call", () => {
  const rc = repoFile(".github/workflows/release-candidate.yml");
  const called = [...rc.matchAll(/uses: \.\/\.github\/workflows\/([\w-]+\.yml)/g)].map((m) => m[1]);
  assert.ok(called.length >= 9);
  for (const file of called) {
    assert.match(repoFile(`.github/workflows/${file}`), /^  workflow_call:/m, file);
  }
});

test("ci.yaml checks the version files and the notes", () => {
  const ci = repoFile(".github/workflows/ci.yaml");
  assert.match(ci, /node scripts\/bump-version\.mjs --check/);
  assert.match(ci, /node scripts\/release-notes\.mjs check/);
});
