#!/usr/bin/env node
/**
 * Android cloud-drive sync on the emulator (package 10): the app in the
 * emulator and a second device on the runner sync through one WebDAV server.
 *
 *   node scripts/android-sync-check.mjs <debug.apk> <lib-test-binary> <book.epub> <other-book.epub> <out-dir>
 *
 * Environment: LANTERN_E2E_DAV_PORT (the runner's WebDAV server, plain http
 * on 127.0.0.1), LANTERN_E2E_DAV_USER, LANTERN_E2E_DAV_PASSWORD. The emulator
 * reaches it as http://127.0.0.1:<port>/ through `adb reverse`; plain http to
 * the device itself needs no consent (webdav.rs).
 *
 * The other device is the lib's test binary running the ignored test
 * `sync::remote::tests::e2e_android_drive_peer` (the same transfer code, on
 * its own folder). The app is driven through its own commands over the debug
 * WebView's DevTools, and through the system UIs (share sheet, file picker)
 * with real taps. Checks, in order:
 *
 *   1. sign-in: the app signs in to the drive and receives the other device's
 *      book and word;
 *   2. on demand: that book is not downloaded until it is asked for, then
 *      comes down (status `cloud_drive`, then available);
 *   3. metered: with Wi-Fi off the app reports a metered connection; a book
 *      opened from another app and a word added then reach the other device,
 *      the book's file does not (it waits for Wi-Fi); going to the back sends
 *      them (HOME, no "sync now");
 *   4. Wi-Fi back: the waiting book file goes up;
 *   5. export: 导出到其他设备 writes the file and opens the share sheet;
 *   6. import: 从其他设备导入 through the system picker merges a third
 *      device's export, which reaches the other device through the drive.
 *
 * Writes sync.json and screenshots to <out-dir>; exits non-zero when a check
 * failed. Runs on a CI emulator only: it clears the app's data first.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const [apk, testBin, peerEpub, otherEpub, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: android-sync-check.mjs <debug.apk> <lib-test-binary> <book.epub> <other-book.epub> <out-dir>");
  process.exit(2);
}
const OUT = outArg;
mkdirSync(OUT, { recursive: true });
const { LANTERN_E2E_DAV_PORT: davPort, LANTERN_E2E_DAV_USER: davUser, LANTERN_E2E_DAV_PASSWORD: davPassword } = process.env;
if (!davPort || !davUser || !davPassword) {
  console.error("LANTERN_E2E_DAV_PORT, LANTERN_E2E_DAV_USER and LANTERN_E2E_DAV_PASSWORD must be set");
  process.exit(2);
}
const PKG = "com.klaragraff.lantern";
const ACT = `${PKG}/.MainActivity`;
const PORT = 9224;
const PEER_DIR = join(tmpdir(), `lantern-android-peer-${Date.now()}`);
const THIRD_DIR = join(tmpdir(), `lantern-third-${Date.now()}`);
const PEER_TITLE = "Lantern Peer Book";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (message) => console.log(`android-sync: ${message}`);
const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
/**
 * One argument as the device's shell reads it: `adb shell` joins its arguments
 * into one command line, so `'`, spaces and `||` would otherwise be the
 * device shell's, not the argument's.
 */
const quote = (arg) => (/^[\w./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);
/**
 * A shell command on the device, each argument passed as is. A non-zero exit is
 * not an error here (`pidof` exits 1 while the app is not running yet): its
 * output is returned as is.
 */
const shell = (...args) => {
  let out;
  try {
    out = adb("shell", ...args.map(quote));
  } catch (error) {
    out = String(error.stdout ?? "");
  }
  return out.replace(/\r/g, "").trim();
};
const screenshot = (name) => {
  try {
    writeFileSync(join(OUT, `${name}.png`), execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 << 20, timeout: 30_000 }));
  } catch (error) {
    log(`screenshot ${name} failed: ${error.message}`);
  }
};

const report = { checks: {}, notes: {}, failures: [] };
const check = (name, ok, detail = null) => {
  report.checks[name] = { ok: Boolean(ok), detail };
  if (!ok) report.failures.push(name);
  log(`${ok ? "ok  " : "FAIL"} ${name}${detail === null ? "" : ` ${JSON.stringify(detail).slice(0, 400)}`}`);
  return Boolean(ok);
};

// --- The other device ---------------------------------------------------------

function peer(phase, extra = {}) {
  const result = spawnSync(testBin, ["--ignored", "--exact", "--nocapture", "sync::remote::tests::e2e_android_drive_peer"], {
    env: {
      ...process.env,
      LANTERN_E2E_PHASE: phase,
      LANTERN_E2E_DIR: PEER_DIR,
      LANTERN_E2E_DAV_URL: `http://127.0.0.1:${davPort}/`,
      LANTERN_E2E_DAV_USER: davUser,
      LANTERN_E2E_DAV_PASSWORD: davPassword,
      ...extra,
    },
    encoding: "utf8",
  });
  const output = `${result.stdout}\n${result.stderr}`;
  for (const line of output.split("\n")) if (/e2e peer:|panicked|assert/.test(line)) log(`  peer: ${line.trim()}`);
  return result.status === 0;
}

/** A device that never synced with either: its export, for 从其他设备导入. */
function thirdDeviceExport(file, word) {
  for (const phase of ["seed", "export"]) {
    const result = spawnSync(testBin, ["--ignored", "--exact", "--nocapture", "commands::transfer::tests::e2e_sync_interop_phase"], {
      env: { ...process.env, LANTERN_E2E_PHASE: phase, LANTERN_E2E_DIR: THIRD_DIR, LANTERN_E2E_EPUB: otherEpub, LANTERN_E2E_WORD: word, LANTERN_E2E_FILE: file },
      encoding: "utf8",
    });
    if (result.status !== 0) {
      log(`third device ${phase} failed:\n${result.stdout}\n${result.stderr}`.slice(0, 3000));
      return false;
    }
  }
  return true;
}

// --- DevTools -------------------------------------------------------------------

let socket = null;
let nextId = 1;

function disconnect() {
  socket?.close();
  socket = null;
  try {
    adb("forward", "--remove", `tcp:${PORT}`);
  } catch {
    // nothing forwarded
  }
}

async function connect() {
  disconnect();
  let name = "";
  for (let i = 0; i < 60 && !name; i += 1) {
    const pid = shell("pidof", PKG);
    if (pid && shell("cat", "/proc/net/unix").includes(`webview_devtools_remote_${pid}`)) name = `webview_devtools_remote_${pid}`;
    if (!name) await sleep(1000);
  }
  if (!name) throw new Error("no WebView DevTools socket (is this a debug build?)");
  adb("forward", `tcp:${PORT}`, `localabstract:${name}`);
  let target = null;
  for (let i = 0; i < 30 && !target; i += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(5000) })).json();
      target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    } catch {
      // not forwarded yet
    }
    if (!target) await sleep(1000);
  }
  if (!target) throw new Error("no DevTools page target");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", fail, { once: true });
    setTimeout(() => fail(new Error("DevTools socket did not open in 15 s")), 15_000);
  });
  await waitFor(() => page(() => Boolean(window.__TAURI_INTERNALS__ && document.body?.innerText.trim())), "the app's page", 60_000);
}

function page(fn, ...args) {
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  return new Promise((done, fail) => {
    const id = nextId++;
    const timer = setTimeout(() => fail(new Error("DevTools evaluate timed out")), 120_000);
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      if (message.error) fail(new Error(JSON.stringify(message.error)));
      else if (message.result.exceptionDetails) fail(new Error(JSON.stringify(message.result.exceptionDetails).slice(0, 500)));
      else done(message.result.result.value);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}

/** One of the app's own commands, as the page calls it. Rejections come back as `{ error }`. */
const invoke = (cmd, args = {}) =>
  page(
    (c, a) => window.__TAURI_INTERNALS__.invoke(c, a).then((value) => ({ value: value ?? null }), (error) => ({ error: String(error?.message ?? error) })),
    cmd,
    args,
  );

async function waitFor(probe, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    let value = null;
    try {
      value = await probe();
    } catch {
      // not there yet
    }
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

const books = async () => (await invoke("list_books", { limit: 100 })).value?.books ?? [];
const words = async () => ((await invoke("list_all_vocab_words")).value ?? []).map((w) => w.word);
const status = async () => (await invoke("remote_sync_status")).value;

// --- System UI (uiautomator) ----------------------------------------------------

function dumpUi() {
  shell("rm", "-f", "/sdcard/sync-ui.xml");
  try {
    shell("uiautomator", "dump", "/sdcard/sync-ui.xml");
  } catch {
    return "";
  }
  return shell("cat", "/sdcard/sync-ui.xml");
}

/** Tap the first node whose text or description matches `pattern` in full. */
function tapLabel(xml, pattern) {
  const re = new RegExp(`(?:text|content-desc)="(?:${pattern})"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`);
  const m = xml.match(re);
  if (!m) return false;
  const [x1, y1, x2, y2] = m.slice(1).map(Number);
  adb("shell", "input", "tap", String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)));
  return true;
}

async function launch() {
  shell("am", "start", "-n", ACT);
  await connect();
}

// --- The run --------------------------------------------------------------------

async function run() {
  log("installing a clean app");
  try {
    adb("uninstall", PKG);
  } catch {
    // not installed
  }
  adb("install", "-r", apk);
  adb("reverse", `tcp:${davPort}`, `tcp:${davPort}`);
  shell("svc", "wifi", "enable");
  await launch();

  // 1. Sign in; the other device's book and word arrive.
  check("peer seeds a book and 'meadow'", peer("seed", { LANTERN_E2E_EPUB: peerEpub, LANTERN_E2E_WORD: "meadow" }));
  const enabled = await invoke("remote_sync_enable", {
    provider: "webdav",
    serverUrl: `http://127.0.0.1:${davPort}/`,
    username: davUser,
    password: davPassword,
  });
  if (!check("signs in to the drive", !enabled.error, enabled.error ?? null)) return;
  let peerBook = null;
  try {
    peerBook = await waitFor(async () => (await books()).find((b) => b.title === PEER_TITLE), "the other device's book", 120_000);
  } catch (error) {
    check("receives the other device's book", false, { error: error.message, status: await status() });
    return;
  }
  check("receives the other device's book", true, { id: peerBook.id });
  const arrived = await waitFor(async () => (await words()).includes("meadow"), "'meadow'", 60_000).catch(() => false);
  check("receives the other device's word", arrived);
  screenshot("1-signed-in");

  // 2. On demand.
  const view = await status();
  report.notes.afterSignIn = view;
  check("a phone keeps books on the drive until opened", view?.books_on_demand === true && peerBook.available === false, {
    books_on_demand: view?.books_on_demand,
    available: peerBook.available,
    remote_only_books: view?.status?.remote_only_books,
  });
  const first = await invoke("check_book_available", { id: peerBook.id });
  check("an unopened book reports it is on the drive", first.value?.status === "cloud_drive" || first.value?.available === true, first);
  const fetched = await waitFor(async () => (await invoke("check_book_available", { id: peerBook.id })).value?.available, "the book to come down", 90_000).catch(() => false);
  check("opening it brings the book down", fetched);

  // 3. Metered: Wi-Fi off, mobile data on.
  // Mobile data first, so the cell network is up when Wi-Fi goes. The
  // emulator's cell network sometimes does not come up at all ("Active
  // default network: none"); the app then rightly reads "no network, not
  // metered", yet still reaches the drive through `adb reverse`. So wait for
  // the cell network to be the default, nudging the modem, before asking.
  shell("svc", "data", "enable");
  await sleep(3000);
  shell("svc", "wifi", "disable");
  const defaultNetwork = () => (shell("dumpsys", "connectivity").match(/Active default network: (\S+)/) ?? [])[1] ?? "none";
  const cell = await waitFor(
    async () => {
      if (defaultNetwork() !== "none") return true;
      try {
        adb("emu", "gsm", "data", "on");
      } catch {
        // Not every emulator console answers; the toggle below still helps.
      }
      shell("svc", "data", "disable");
      await sleep(1000);
      shell("svc", "data", "enable");
      await sleep(5000);
      return defaultNetwork() !== "none";
    },
    "the mobile data network",
    90_000,
  ).catch(() => false);
  report.notes.mobileData = { up: cell, defaultNetwork: defaultNetwork() };
  const metered = await waitFor(async () => (await status())?.metered === true, "a metered connection", 45_000).catch(() => false);
  check("reports mobile data as metered", metered, { metered: (await status())?.metered });
  if (!metered) {
    // What the system told the app, for the report.
    const lines = shell("logcat", "-d").split("\n").filter((line) => /network: /.test(line));
    for (const line of lines.slice(-20)) log(`  ${line}`);
    log(`  ${shell("dumpsys", "connectivity").split("\n").filter((line) => /NetworkAgentInfo|Active default network/.test(line)).slice(0, 6).join("\n  ")}`);
  }
  // A book from another app ("Open with"), and a word.
  adb("push", otherEpub, "/sdcard/Download/Other_Book.epub");
  shell("am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Download/Other_Book.epub");
  await sleep(2000);
  const id = (shell("content", "query", "--uri", "content://media/external/file", "--projection", "_id", "--where", "_display_name='Other_Book.epub'").match(/_id=(\d+)/) ?? [])[1];
  const uri = id ? `content://media/external/file/${id}` : "content://com.android.externalstorage.documents/document/primary%3ADownload%2FOther_Book.epub";
  const before = (await books()).length;
  shell("am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", uri, "-t", "application/epub+zip", "--grant-read-uri-permission", "-p", PKG);
  const imported = await waitFor(async () => (await books()).length > before, "the opened book", 60_000).catch(() => false);
  check("a book opened from another app is imported", imported);
  const added = await invoke("add_vocab_word", { bookId: peerBook.id, word: "orchard", definition: "added on the phone" });
  check("adds a word on the phone", !added.error, added.error ?? null);
  // To the back: the pass on going to the back sends the word, without "sync now".
  shell("input", "keyevent", "KEYCODE_HOME");
  await sleep(20_000);
  check(
    "going to the back sends the word; the book waits for Wi-Fi",
    peer("expect", { LANTERN_E2E_WORDS: "meadow,orchard", LANTERN_E2E_OTHER_BOOKS: "absent" }),
  );

  // 4. Wi-Fi back.
  // The emulator's Wi-Fi does not always join its network again after being
  // switched back on (2026-12-05: every run for hours stayed on mobile data,
  // "Wi-Fi is enabled" with no Wi-Fi network). The app then rightly still
  // reads "metered". So wait until Android itself is on Wi-Fi, asking it to
  // join the emulator's network and switching the radio again, before asking
  // the app.
  shell("svc", "wifi", "enable");
  const onWifi = () => /NetworkAgentInfo\{[^\n]*ni\{WIFI[^\n]*CONNECTED/.test(shell("dumpsys", "connectivity"));
  const wifiUp = await waitFor(
    async () => {
      if (onWifi()) return true;
      try {
        shell("cmd", "wifi", "connect-network", "AndroidWifi", "open");
      } catch {
        // Older system images have no such command; the toggle below still helps.
      }
      await sleep(8000);
      if (onWifi()) return true;
      shell("svc", "wifi", "disable");
      await sleep(2000);
      shell("svc", "wifi", "enable");
      await sleep(8000);
      return onWifi();
    },
    "the Wi-Fi network",
    150_000,
  ).catch(() => false);
  await launch();
  const unmetered = await waitFor(async () => (await status())?.metered === false, "Wi-Fi", 60_000).catch(() => false);
  // What Android itself says when this fails: without it a slow emulator
  // radio and a wrong answer from the app look the same in the log.
  const wifiState = async () => ({
    appMetered: await status().then((value) => value?.metered ?? null).catch((error) => String(error).slice(0, 80)),
    androidOnWifi: wifiUp,
    wifi: (shell("dumpsys", "wifi").match(/Wi-Fi is (\w+)/) ?? [])[1] ?? "?",
    networks: shell("dumpsys", "connectivity").split("\n").filter((line) => /NetworkAgentInfo\{/.test(line)).map((line) => (line.match(/ni\{[^}]{0,40}/) ?? [line.trim().slice(0, 60)])[0]),
  });
  check("reports Wi-Fi as not metered", unmetered, unmetered ? null : await wifiState());
  await invoke("remote_sync_now");
  await sleep(20_000);
  check("on Wi-Fi the waiting book goes up", peer("expect", { LANTERN_E2E_WORDS: "orchard", LANTERN_E2E_OTHER_BOOKS: "present" }));
  report.notes.afterWifi = await status();

  // 5. Export through the share sheet.
  const exported = await invoke("transfer_export", { includeBooks: false });
  await sleep(3000);
  const shareUi = dumpUi();
  screenshot("5-share-sheet");
  const files = shell("run-as", PKG, "sh", "-c", "ls -lR cache/transfer-out 2>/dev/null || true");
  check("export writes the file", !exported.error && /\.lantern/.test(files), { error: exported.error ?? null, files: files.slice(0, 300) });
  check("export opens the share sheet", /intentresolver|android:id\/resolver|chooser|Share|分享/i.test(shareUi), shareUi.match(/package="[^"]+"/)?.[0] ?? null);
  shell("input", "keyevent", "KEYCODE_BACK");
  await sleep(1000);

  // 6. Import a third device's export through the system picker.
  const exportFile = join(THIRD_DIR, "third-device.lantern");
  mkdirSync(THIRD_DIR, { recursive: true });
  if (!check("a third device exports its library", thirdDeviceExport(exportFile, "lamplight"))) return;
  adb("push", exportFile, "/sdcard/Download/third-device.lantern");
  shell("am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Download/third-device.lantern");
  await sleep(2000);
  await launch();
  await page(() => {
    window.__syncPick = window.__TAURI_INTERNALS__.invoke("transfer_choose_import").then((v) => ({ value: v }), (e) => ({ error: String(e?.message ?? e) }));
    return true;
  });
  let picked = false;
  for (let i = 0; i < 15 && !picked; i += 1) {
    await sleep(2000);
    const xml = dumpUi();
    if (!/package="com\.[a-z.]*documentsui"/.test(xml)) continue;
    if (i === 0 || !report.notes.pickerShot) {
      screenshot("6-picker");
      report.notes.pickerShot = true;
    }
    if (tapLabel(xml, "third-device\\.lantern")) picked = true;
    else if (!tapLabel(xml, "Downloads|Download")) tapLabel(xml, "Show roots");
  }
  check("the system picker offers the export file", picked);
  if (!picked) return;
  await connect();
  const chosen = await waitFor(() => page(() => window.__syncPick), "the picked file", 60_000).catch(() => null);
  check("the picked file is read for the confirm dialog", chosen?.value?.preview, chosen);
  const merged = await invoke("transfer_import");
  check("the import merges", !merged.error, merged.error ?? merged.value?.counts ?? null);
  check("the third device's word is in the library", (await words()).includes("lamplight"));
  await invoke("remote_sync_now");
  await sleep(20_000);
  check("the import reaches the other device through the drive", peer("expect", { LANTERN_E2E_WORDS: "meadow,orchard,lamplight" }));
  screenshot("6-imported");
}

try {
  await run();
} catch (error) {
  check("run", false, error.stack ?? String(error));
} finally {
  try {
    writeFileSync(join(OUT, "logcat.txt"), execFileSync("adb", ["logcat", "-d"], { maxBuffer: 256 << 20, encoding: "utf8" }));
  } catch {
    // no log
  }
  disconnect();
  rmSync(PEER_DIR, { recursive: true, force: true });
  rmSync(THIRD_DIR, { recursive: true, force: true });
}
writeFileSync(join(OUT, "sync.json"), JSON.stringify(report, null, 2));
const lines = ["### Android cloud-drive sync", "", "| Check | |", "|---|---|", ...Object.entries(report.checks).map(([name, c]) => `| ${name} | ${c.ok ? "ok" : "**FAIL**"} |`)];
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`, { flag: "a" });
console.log(lines.join("\n"));
process.exit(report.failures.length === 0 && Object.keys(report.checks).length > 0 ? 0 : 1);
