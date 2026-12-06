#!/usr/bin/env node
/**
 * Release notes are written once, in `docs/releases/v<version>.md`, and every
 * place that shows them is generated from that file:
 *
 *   body        the GitHub release page (and, through it, `latest.json`'s
 *               `notes`, which the in-app update prompt shows — see
 *               scripts/update-notes.mjs and src/services/updateNotes.ts)
 *   testflight  TestFlight's "What to Test" (plain text, Chinese, iPhone items)
 *   platform    the notes one platform shows, as Markdown (Android's update
 *               prompt, once there is one)
 *   check       validate one file, or every file under docs/releases/
 *
 *   node scripts/release-notes.mjs body <tag> [--version <bundle version>] [--macos-result success|failure|skipped]
 *        [--macos-signed true|false] [--windows-result success|failure|skipped]
 *        [--android-result success|failure|skipped] [--android-key release|ci-key]
 *   node scripts/release-notes.mjs testflight <version>
 *   node scripts/release-notes.mjs platform <version> <zh|en> <macos|windows|iphone|android>
 *   node scripts/release-notes.mjs check [<version>]
 *
 * The source format is in docs/releases/README.md. In short: a Chinese and an
 * English block behind `<a id="chinese">` / `<a id="english">` anchors, `###`
 * sections inside each, and list items that belong to one platform only start
 * with a tag — `[macOS]`, `[Windows]`, `[iPhone]`, `[Android]`, combinable.
 * The release page groups the items by platform inside each language (all
 * platforms first, then one subsection per platform that has items of its
 * own), and the download section is written here from what the build jobs
 * actually produced, never by hand.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { androidApkName } from "./release-assets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASES_DIR = path.join(ROOT, "docs", "releases");

export const LANGUAGES = ["zh", "en"];
const ANCHOR = { zh: "chinese", en: "english" };
const LANGUAGE_TITLE = { zh: "简体中文", en: "English" };

/** Platform keys in the order the release page lists them. */
export const PLATFORMS = ["macos", "windows", "iphone", "android"];
const PLATFORM_NAME = { macos: "macOS", windows: "Windows", iphone: "iPhone", android: "Android" };
const ALL_PLATFORMS_TITLE = { zh: "全部平台", en: "All platforms" };
const DOWNLOAD_TITLE = { zh: "下载", en: "Download" };

const TAG_RE = /^\[(macOS|Windows|iPhone|Android)\]\s*/i;
const TAG_KEY = { macos: "macos", windows: "windows", iphone: "iphone", android: "android" };

const ANY_ANCHOR = /^<a\s+id=["'](chinese|english)["']\s*>\s*<\/a>\s*$/i;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Split a source file into its two language blocks:
 * `{ zh: { preface: string[], sections: [{ title, items: [{ platforms, lines }] }] }, en: … }`.
 *
 * `platforms` is `null` for an item every platform gets, otherwise the set of
 * platform keys its leading tags named. An item is a top-level `- ` line plus
 * every indented or continuation line after it, so nested sub-items travel
 * with their parent.
 */
export function parseNotes(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks = {};
  let current = null;
  for (const line of lines) {
    const anchor = ANY_ANCHOR.exec(line.trim());
    if (anchor) {
      const lang = anchor[1].toLowerCase() === "chinese" ? "zh" : "en";
      current = blocks[lang] = [];
      continue;
    }
    if (current) current.push(line);
  }
  const out = {};
  for (const lang of LANGUAGES) {
    if (blocks[lang]) out[lang] = parseBlock(blocks[lang]);
  }
  return out;
}

function parseBlock(lines) {
  const block = { preface: [], sections: [] };
  let section = null;
  let item = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (/^##\s/.test(line)) continue; // the language heading; regenerated
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading) {
      section = { title: heading[1].trim(), items: [] };
      block.sections.push(section);
      item = null;
      continue;
    }
    // Text before the first section (a notice every reader must see) is
    // kept verbatim, list items included.
    if (!section) {
      if (line !== "" || block.preface.length) block.preface.push(line);
      continue;
    }
    if (/^-\s/.test(line)) {
      const { platforms, text } = readTags(line.slice(2));
      item = { platforms, lines: [`- ${text}`] };
      section.items.push(item);
    } else if (line === "") {
      item = null;
    } else if (item) {
      item.lines.push(line); // a nested item or a wrapped line of this one
    } else if (/^\s/.test(line) && section.items.length) {
      section.items.at(-1).lines.push(line); // a nested item after a blank line
    } else {
      // A paragraph inside a section belongs to every platform.
      item = { platforms: null, lines: [line] };
      section.items.push(item);
    }
  }
  while (block.preface.at(-1) === "") block.preface.pop();
  return block;
}

function readTags(text) {
  const platforms = new Set();
  let rest = text;
  for (let m = TAG_RE.exec(rest); m; m = TAG_RE.exec(rest)) {
    platforms.add(TAG_KEY[m[1].toLowerCase()]);
    rest = rest.slice(m[0].length);
  }
  return { platforms: platforms.size ? platforms : null, text: rest };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Problems with a source file, as strings; empty when it is fine. */
export function validateNotes(markdown) {
  const problems = [];
  const parsed = parseNotes(markdown);
  for (const lang of LANGUAGES) {
    const block = parsed[lang];
    if (!block) {
      problems.push(`missing <a id="${ANCHOR[lang]}"></a> block`);
      continue;
    }
    const items = block.sections.flatMap((s) => s.items);
    if (items.length === 0 && block.preface.length === 0) problems.push(`${lang}: the block is empty`);
    for (const s of block.sections) {
      if (s.items.length === 0) problems.push(`${lang}: section "${s.title}" has no items`);
      if (DOWNLOAD_HEADING.test(`### ${s.title}`)) {
        problems.push(`${lang}: remove the "${s.title}" section — the download section is generated from the build`);
      }
      if (/^(全部平台|all platforms|macos|windows|iphone|android)$/i.test(s.title)) {
        problems.push(`${lang}: "${s.title}" is a generated platform heading — tag the items instead ([macOS] …)`);
      }
    }
  }
  for (const line of markdown.split("\n")) {
    // `[…]` right after the bullet, not followed by `(` (that is a link).
    const tags = /^-\s+((?:\[[^\]]+\])+)(?!\()/.exec(line);
    if (!tags) continue;
    for (const [, name] of tags[1].matchAll(/\[([^\]]+)\]/g)) {
      if (!TAG_KEY[name.toLowerCase()]) {
        problems.push(`unknown platform tag [${name}] in: ${line.trim()} (use [macOS] [Windows] [iPhone] [Android])`);
      }
    }
  }
  if (parsed.zh && parsed.en) {
    const zh = parsed.zh.sections.flatMap((s) => s.items).length;
    const en = parsed.en.sections.flatMap((s) => s.items).length;
    if (zh !== en) problems.push(`the two languages list a different number of items (zh ${zh}, en ${en})`);
  }
  return [...new Set(problems)];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const DOWNLOAD_HEADING = /^#{2,4}\s*(下载|下載|downloads?\b)/i;

/** Items of one section that `platform` gets (`null` = only untagged ones). */
function itemsFor(section, platform) {
  return section.items.filter((it) =>
    platform === null ? it.platforms === null : it.platforms?.has(platform),
  );
}

function renderSections(sections, platform, level) {
  const out = [];
  for (const section of sections) {
    const items = itemsFor(section, platform);
    if (items.length === 0) continue;
    out.push(`${"#".repeat(level)} ${section.title}`, "");
    for (const it of items) out.push(...it.lines);
    out.push("");
  }
  return out;
}

/**
 * The block's changes, grouped by platform. With no tagged items at all the
 * sections render flat (`### 新功能`), exactly like the releases before
 * platform tags existed; otherwise the untagged items go under "全部平台" and
 * each platform that has items of its own gets a subsection after it.
 */
export function renderChanges(block, lang) {
  const tagged = PLATFORMS.filter((p) => block.sections.some((s) => itemsFor(s, p).length));
  if (tagged.length === 0) return renderSections(block.sections, null, 3);
  const out = [];
  const general = renderSections(block.sections, null, 4);
  if (general.length) out.push(`### ${ALL_PLATFORMS_TITLE[lang]}`, "", ...general);
  for (const p of tagged) out.push(`### ${PLATFORM_NAME[p]}`, "", ...renderSections(block.sections, p, 4));
  return out;
}

const SIGNING = {
  signed: {
    zh: "安装包已使用 Developer ID 证书签名并通过 Apple 公证，下载后可直接打开。",
    en: "Signed with a Developer ID certificate and notarized by Apple, so it opens without a Gatekeeper prompt.",
  },
  adhoc: {
    zh: "这个安装包只有临时签名、未经 Apple 公证，首次打开时 Gatekeeper 会要求确认。",
    en: "This installer carries an ad-hoc signature and was not notarized, so Gatekeeper will ask for confirmation on first launch.",
  },
};

/**
 * The download section, from what the build jobs reported. It is the only
 * part of the page that speaks about signing — both build jobs write the
 * release body and the Windows one cannot know how macOS was signed, which is
 * how v2.9.0 once claimed notarization with no macOS asset at all.
 */
export function renderDownload(lang, { version, macos, windows, android = null }) {
  const zh = lang === "zh";
  const out = [`### ${DOWNLOAD_TITLE[lang]}`, ""];
  if (macos.result === "success") {
    const sign = macos.signed ? SIGNING.signed[lang] : SIGNING.adhoc[lang];
    out.push(
      zh
        ? `- **macOS**（macOS 12 或更高版本，Apple Silicon）：\`Lantern_${version}_aarch64.dmg\`。${sign}`
        : `- **macOS** (macOS 12 or later, Apple Silicon): \`Lantern_${version}_aarch64.dmg\`. ${sign}`,
    );
  } else {
    out.push(
      zh
        ? "- 这个版本没有 macOS 安装包：macOS 构建未成功。"
        : "- This release has no macOS installer: the macOS build did not succeed.",
    );
  }
  if (windows.result === "success") {
    out.push(
      zh
        ? `- **Windows**（Windows 11 或更高版本）：\`Lantern_${version}_x64-setup.exe\`。安装包没有签名，第一次打开时 Windows 会提示「Windows 已保护你的电脑」：点「更多信息」，再点「仍要运行」。`
        : `- **Windows** (Windows 11 or later): \`Lantern_${version}_x64-setup.exe\`. The installer is not signed, so the first time it opens Windows shows "Windows protected your PC": click "More info", then "Run anyway".`,
    );
  } else {
    out.push(
      zh
        ? "- 这个版本没有 Windows 安装包：Windows 构建未成功。"
        : "- This release has no Windows installer: the Windows build did not succeed.",
    );
  }
  // `android` is null for callers from before the APK was part of a release.
  if (android) out.push(...renderAndroidDownload(lang, version, android));
  out.push(
    zh
      ? "- 下载区其余文件供应用内自动更新使用，无需下载。"
      : "- The other files in the assets list are for in-app updates; there is no need to download them.",
  );
  return out;
}

/**
 * The APK line. `key` is `release` for a pushed tag and `ci-key` for a
 * rehearsal, which signs with a throwaway key (android-build.yml) — an APK
 * that can never be updated by a real one, so the page says not to keep it.
 */
function renderAndroidDownload(lang, version, { result, key = "release" }) {
  const zh = lang === "zh";
  if (result !== "success") {
    return [
      zh
        ? "- 这个版本没有 Android 安装包：Android 构建未成功。"
        : "- This release has no Android installer: the Android build did not succeed.",
    ];
  }
  const file = `\`${androidApkName(version)}\``;
  const line = zh
    ? `- **Android**（Android 7.0 或更高版本）：${file}。在手机上下载后点开安装；第一次安装时，系统会请你允许浏览器「安装未知应用」。`
    : `- **Android** (Android 7.0 or later): ${file}. Download it on the phone and tap it to install; the first time, Android asks you to allow your browser to install unknown apps.`;
  if (key === "release") return [line];
  return [
    line +
      (zh
        ? "这次演练的安装包用临时密钥签名，以后无法覆盖安装正式版，只供检查。"
        : " This rehearsal's APK is signed with a throwaway key and can never be updated by a real release; it is for checking only."),
  ];
}

const PRERELEASE_NOTICE = {
  zh: "这是一个预发布版本，只供测试。应用内的更新提示不会推送它——更新检查只读取正式发布。",
  en: "This is a pre-release, published for testing only. The in-app updater will not offer it: update checks read the latest stable release.",
};
const FALLBACK_PREFACE = {
  zh: (tag) => `Lantern ${tag} 的安装包已准备完成。`,
  en: (tag) => `The Lantern ${tag} installers are ready.`,
};

/**
 * The full GitHub release body.
 *
 * `source` is the notes file's text, or `null` when there is none (a
 * rehearsal, or a tag pushed before its notes were written) — the page then
 * says only that the installers are ready, as every release did before this
 * pipeline existed. `build` is `null` at build time, when the download
 * section cannot be written yet; the `release-notes` job renders again with
 * the real results.
 */
export function renderReleaseBody(source, { tag, repo, build = null, version = tag.replace(/^v/, "") }) {
  // `version` is what the bundle file names carry. It equals the tag on a
  // real release (release.yml refuses anything else); a rehearsal passes the
  // version files' number, since its tag name is made up.
  const prerelease = tag.includes("-");
  const parsed = source ? parseNotes(source) : {};
  const out = ["[简体中文](#chinese) · [English](#english)", ""];
  for (const lang of LANGUAGES) {
    const block = parsed[lang] ?? null;
    out.push(`<a id="${ANCHOR[lang]}"></a>`, `## ${LANGUAGE_TITLE[lang]}`, "");
    if (prerelease) out.push(PRERELEASE_NOTICE[lang], "");
    if (block?.preface.length) out.push(...block.preface, "");
    if (block) out.push(...renderChanges(block, lang));
    else out.push(FALLBACK_PREFACE[lang](tag), "");
    if (build) out.push(...renderDownload(lang, { version, ...build }), "");
    if (!block && repo) {
      out.push(
        lang === "zh"
          ? `[查看此版本的提交记录](https://github.com/${repo}/commits/${tag})`
          : `[View commits in this release](https://github.com/${repo}/commits/${tag})`,
        "",
      );
    }
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** One platform's notes in one language, as Markdown with flat `###` sections. */
export function renderPlatformNotes(source, lang, platform) {
  const block = parseNotes(source)[lang];
  if (!block) return null;
  const out = [];
  if (block.preface.length) out.push(...block.preface, "");
  for (const section of block.sections) {
    const items = section.items.filter((it) => it.platforms === null || it.platforms.has(platform));
    if (!items.length) continue;
    out.push(`### ${section.title}`, "");
    for (const it of items) out.push(...it.lines);
    out.push("");
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text || null;
}

/** Markdown → the plain text TestFlight shows (it renders no formatting). */
export function markdownToPlain(markdown) {
  return markdown
    .split("\n")
    .map((line) => {
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      if (heading) return `${heading[1]}：`;
      return line
        .replace(/^(\s*)[-*]\s+/, (_, indent) => `${indent}• `)
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** App Store Connect rejects a longer `whatsNew`. */
export const TESTFLIGHT_LIMIT = 4000;

export const TESTFLIGHT_INTRO =
  "Lantern 是一款英文原著阅读器：导入 EPUB / PDF 等电子书，双击查词，AI 按你读到的位置讲解。请导入任意公版书（如 Project Gutenberg）试读、查词、划线。AI 功能需要在设置里填入自己的 API Key，其余功能无需登录。";

/**
 * TestFlight's "What to Test": the standing description Beta App Review reads
 * first, then this version's changes for iPhone. Without a notes file it is
 * the description alone, which is what every manual upload used.
 */
export function renderTestflight(source, version) {
  const changes = source ? renderPlatformNotes(source, "zh", "iphone") : null;
  let text = TESTFLIGHT_INTRO;
  if (changes) text += `\n\nLantern ${version} 更新内容\n\n${markdownToPlain(changes)}`;
  if (text.length > TESTFLIGHT_LIMIT) text = `${text.slice(0, TESTFLIGHT_LIMIT - 1)}…`;
  return text;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function notesPath(version) {
  return path.join(RELEASES_DIR, `v${version.replace(/^v/, "")}.md`);
}

function readSource(version) {
  const file = notesPath(version);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function flag(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
}

function main(argv) {
  const [command, ...rest] = argv;
  const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));

  if (command === "body") {
    const tag = positional[0];
    if (!tag) throw new Error("usage: release-notes.mjs body <tag> [--macos-result …]");
    const source = readSource(tag);
    const hasBuild = rest.includes("--macos-result") || rest.includes("--windows-result");
    const build = hasBuild
      ? {
          macos: { result: flag(rest, "--macos-result", "skipped"), signed: flag(rest, "--macos-signed", "false") === "true" },
          windows: { result: flag(rest, "--windows-result", "skipped") },
          android: rest.includes("--android-result")
            ? { result: flag(rest, "--android-result", "skipped"), key: flag(rest, "--android-key", "release") }
            : null,
        }
      : null;
    if (!source) console.error(`no ${path.relative(ROOT, notesPath(tag))}; writing the neutral body`);
    const version = flag(rest, "--version", tag.replace(/^v/, ""));
    process.stdout.write(
      renderReleaseBody(source, { tag, repo: process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY, build, version }),
    );
    return;
  }

  if (command === "testflight") {
    const version = positional[0];
    if (!version) throw new Error("usage: release-notes.mjs testflight <version>");
    process.stdout.write(`${renderTestflight(readSource(version), version.replace(/^v/, ""))}\n`);
    return;
  }

  if (command === "platform") {
    const [version, lang, platform] = positional;
    if (!LANGUAGES.includes(lang) || !PLATFORMS.includes(platform)) {
      throw new Error("usage: release-notes.mjs platform <version> <zh|en> <macos|windows|iphone|android>");
    }
    const source = readSource(version);
    if (!source) throw new Error(`no ${path.relative(ROOT, notesPath(version))}`);
    process.stdout.write(`${renderPlatformNotes(source, lang, platform) ?? ""}\n`);
    return;
  }

  if (command === "check") {
    const files = positional[0]
      ? [notesPath(positional[0])]
      : readdirSync(RELEASES_DIR)
          .filter((f) => /^v\d.*\.md$/.test(f))
          .map((f) => path.join(RELEASES_DIR, f));
    let bad = 0;
    for (const file of files) {
      if (!existsSync(file)) {
        console.error(`missing: ${path.relative(ROOT, file)}`);
        bad++;
        continue;
      }
      const problems = validateNotes(readFileSync(file, "utf8"));
      for (const p of problems) console.error(`${path.relative(ROOT, file)}: ${p}`);
      if (problems.length) bad++;
      else console.log(`ok  ${path.relative(ROOT, file)}`);
    }
    if (bad) process.exit(1);
    return;
  }

  throw new Error("usage: release-notes.mjs body|testflight|platform|check …");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exit(1);
  }
}
