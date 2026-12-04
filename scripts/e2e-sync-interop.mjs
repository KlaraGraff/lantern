#!/usr/bin/env node
// Real-window check of syncing between devices on Windows: two Windows
// devices through a WebDAV drive, and the export file another platform made.
//
//   node scripts/e2e-sync-interop.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir> [<other.lantern> <its-word>]
//
// Environment: LANTERN_E2E_DAV_URL, LANTERN_E2E_DAV_USER, LANTERN_E2E_DAV_PASSWORD
// — the WebDAV server the two devices share (a local dufs on the runner, or the
// 坚果云 test account in a folder of its own under lantern-ci/). The password
// is typed into the app's own sign-in form and never printed.
//
// <lantern.exe> is a debug build whose window asks WebView2 for a DevTools port
// (see e2e-sync-interop.yml); the sign-in is typed and clicked over that port
// the way a person would. <lib-test.exe> is the lib's test binary: between
// launches it runs the ignored test `e2e_sync_interop_phase` to seed a book and
// a word, import an export file into the sync folder (as 从其他设备导入 does),
// check what arrived and write an export (导出到其他设备).
//
// The two devices are one runner taking turns: device 1's app folder is put
// aside while device 2 runs in an empty one, then swapped back. Each folder
// holds its own device id, database, secrets.db and account, so to the app
// and the drive they are two installs.
//
// Steps:
//  1. Device 1 has a book and the word "meadow"; it signs in through the
//     settings form ("Other WebDAV") and uploads.
//  2. With <other.lantern>: device 1 imports it while signed in (the file a Mac
//     exported, with <its-word>); the import must reach the drive.
//  3. Device 2 starts empty, signs in through the form, and must receive the
//     book, "meadow" and <its-word>; it adds "orchard" in the running app.
//  4. Device 1 opens again and must receive "orchard"; then it exports the
//     merged library to <out-dir>/windows.lantern for the other platform.
// Runs on a runner only: it empties the app's own data folder first.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, dataDir, endApp, logDir, pageTarget, printLogs, readLog, sleep } from "./e2e-windows-lib.mjs";

const [appBin, testBin, epub, outArg, otherFile, otherWord] = process.argv.slice(2).map((arg, i) => (arg && i < 5 ? resolve(arg) : arg));
if (!outArg) {
  console.error("usage: e2e-sync-interop.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir> [<other.lantern> <its-word>]");
  process.exit(2);
}
const { LANTERN_E2E_DAV_URL: davUrl, LANTERN_E2E_DAV_USER: davUser, LANTERN_E2E_DAV_PASSWORD: davPassword } = process.env;
if (!davUrl || !davUser || !davPassword) {
  console.error("LANTERN_E2E_DAV_URL, LANTERN_E2E_DAV_USER and LANTERN_E2E_DAV_PASSWORD must be set");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const work = join(tmpdir(), `lantern-interop-${Date.now()}`);
mkdirSync(work, { recursive: true });
const data = dataDir();
const parked = { 1: join(work, "device-1"), 2: join(work, "device-2") };

// The form's words in both languages the runner might show.
const i18n = ["en", "zh"].map((lang) => JSON.parse(readFileSync(new URL(`../src/i18n/${lang}.json`, import.meta.url), "utf8")));
const words = (key) => i18n.map((strings) => strings[key]).filter(Boolean);

let page = null;
let app = null;

function fail(message) {
  console.error(`e2e: FAILED: ${message}`);
  printLogs(80);
  endApp();
  process.exit(1);
}

function phase(name, extra = {}) {
  const result = spawnSync(
    testBin,
    ["--ignored", "--exact", "--nocapture", "commands::transfer::tests::e2e_sync_interop_phase"],
    { env: { ...process.env, LANTERN_E2E_PHASE: name, LANTERN_E2E_DIR: data, LANTERN_E2E_EPUB: epub, ...extra }, stdio: "inherit" },
  );
  if (result.status !== 0) fail(`phase ${name} failed (${result.status})`);
}

/** Switch the runner to device `n`: put the current folder aside, bring n's back (or none). */
function become(current, n) {
  if (current) renameSync(data, parked[current]);
  if (existsSync(parked[n])) renameSync(parked[n], data);
  console.log(`e2e: now device ${n}`);
}

async function launch(label) {
  app = spawn(appBin, [], { stdio: "ignore" });
  app.on("exit", (code) => console.log(`e2e: app exited (${code}) [${label}]`));
  const target = await pageTarget(180).catch((error) => fail(`${label}: ${error.message}`));
  page = await connect(target.webSocketDebuggerUrl);
  await until(`${label}: the app's page`, () =>
    page.evaluate(`!!(window.__TAURI_INTERNALS__ && document.querySelector("#root")?.children.length)`),
  );
  await sleep(3000); // first-load work (settings, library) settles
  console.log(`e2e: launch '${label}' ok`);
}

/** Close the window as a person would (WM_CLOSE), then make sure nothing is left. */
async function quit(label) {
  page?.close();
  page = null;
  spawnSync("taskkill", ["/T", "/IM", "lantern.exe"], { stdio: "ignore" });
  for (let i = 0; i < 20 && app && app.exitCode === null; i += 1) await sleep(500);
  endApp();
  await sleep(2000);
  console.log(`e2e: closed '${label}'`);
}

async function until(what, check, seconds = 120) {
  let last;
  for (let i = 0; i < seconds; i += 1) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(1000);
  }
  fail(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

const invoke = (command, args = {}) =>
  page.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);

async function shot(name) {
  const { data: png } = await page.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(out, `${name}.png`), Buffer.from(png, "base64"));
}

/** Centre of the first element `find` (a JS expression) returns, scrolled into view. */
async function centre(find, what) {
  const box = await until(what, () =>
    page.evaluate(`(() => { const el = ${find}; if (!el || el.disabled) return null; el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect(); return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`),
  30);
  return box;
}

async function click(find, what) {
  const { x, y } = await centre(find, what);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  }
}

/** Click into a field and type, as from the keyboard. */
async function type(find, what, text) {
  await click(find, what);
  await page.evaluate(`(() => { const el = ${find}; el.focus(); el.select?.(); })()`);
  await page.send("Input.insertText", { text });
}

const buttonWithText = (texts) =>
  `[...document.querySelectorAll("button")].find((b) => ${JSON.stringify(texts)}.includes(b.textContent.trim()))`;
const fieldLabelled = (texts) =>
  `[...document.querySelectorAll("input")].find((i) => ${JSON.stringify(texts)}.includes(i.getAttribute("aria-label")))`;

/** 设置 → 书库与同步 → 网盘: "Other WebDAV", address, account, password, connect. */
async function signIn(device) {
  await page.evaluate(`dispatchEvent(new CustomEvent("open-settings", { detail: "library" }))`);
  await click(buttonWithText(words("settings.cloudSync.providerWebdav")), "the Other WebDAV choice");
  await type(fieldLabelled(words("settings.cloudSync.server")), "the server field", davUrl);
  await type(fieldLabelled(words("settings.cloudSync.account")), "the account field", davUser);
  await type(fieldLabelled(words("settings.cloudSync.password")), "the password field", davPassword);
  await shot(`device-${device}-1-sign-in`);
  await click(buttonWithText(words("settings.cloudSync.connect")), "the connect button");
  const view = await until(`device ${device} signed in`, async () => {
    const v = await invoke("remote_sync_status");
    return v.signed_in && v.running ? v : null;
  });
  // The form gives way to the signed-in row with its disconnect button.
  await centre(buttonWithText(words("settings.cloudSync.signOut")), "the disconnect button");
  console.log(`e2e: device ${device} signed in (${view.provider})`);
}

/** Ask for a pass and wait for it; the pass must be clean. */
async function syncPass(label) {
  const before = (await invoke("remote_sync_status")).status?.passes ?? 0;
  await invoke("remote_sync_now");
  const status = await until(`${label}: a finished pass`, async () => {
    const s = (await invoke("remote_sync_status")).status;
    return s && s.passes > before ? s : null;
  }, 180);
  const problems = [status.last_error, status.own_conflict, ...status.failed.map(([path, code]) => `${path}: ${code}`)].filter(Boolean);
  if (problems.length) fail(`${label}: pass reported ${problems.join("; ")}`);
  return status;
}

/** Sync until every word in `want` is in this device's library. */
async function receive(label, want) {
  for (let round = 0; round < 12; round += 1) {
    await syncPass(label);
    await sleep(4000); // the watcher replays what came down
    const have = (await invoke("list_all_vocab_words")).map((w) => w.word);
    if (want.every((w) => have.includes(w))) {
      console.log(`e2e: ${label}: has ${want.join(", ")}`);
      return;
    }
    console.log(`e2e: ${label}: has ${have.join(", ") || "no words"} so far`);
  }
  fail(`${label}: ${want.join(", ")} never arrived`);
}

/** The library page shows the book (what a person would look at). */
async function bookOnShelf(label) {
  await page.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
  await until(`${label}: the book on the shelf`, () => page.evaluate(`document.body.innerText.includes("Pride")`), 60);
}

// ---------------------------------------------------------------------------

endApp();
rmSync(data, { recursive: true, force: true });
rmSync(logDir(), { recursive: true, force: true });
const theirs = otherFile ? [otherWord] : [];

// 1. Device 1: a book and a word, then sign in from the settings form.
phase("seed", { LANTERN_E2E_WORD: "meadow" });
await launch("device 1, first");
await signIn(1);
await syncPass("device 1 upload");
await shot("device-1-2-signed-in");
await quit("device 1, first");

// 2. Device 1 imports the other platform's export while signed in.
if (otherFile) {
  phase("import", { LANTERN_E2E_FILE: otherFile });
  await launch("device 1, after import");
  await receive("device 1 after import", ["meadow", ...theirs]);
  await syncPass("device 1 uploads the import");
  await quit("device 1, after import");
}

// 3. Device 2: empty, signs in, receives everything, adds a word of its own.
become(1, 2);
phase("fresh");
await launch("device 2");
await signIn(2);
await receive("device 2", ["meadow", ...theirs]);
await bookOnShelf("device 2");
await shot("device-2-library");
const books = (await invoke("list_books", {})).books ?? [];
await invoke("add_vocab_word", {
  bookId: books[0]?.id ?? null,
  word: "orchard",
  definition: "e2e interop word",
  contextSentence: "The orchard was written on device 2.",
});
await sleep(3000); // the writer publishes; the transfer is told after its debounce
await syncPass("device 2 upload");
await syncPass("device 2 upload, settled");
await quit("device 2");
phase("expect", { LANTERN_E2E_WORDS: ["meadow", "orchard", ...theirs].join(",") });

// 4. Device 1 again: receives device 2's word, then exports for the other platform.
become(2, 1);
await launch("device 1, again");
await receive("device 1 again", ["meadow", "orchard", ...theirs]);
await shot("device-1-3-merged");
await quit("device 1, again");
phase("expect", { LANTERN_E2E_WORDS: ["meadow", "orchard", ...theirs].join(",") });
phase("export", { LANTERN_E2E_FILE: join(out, "windows.lantern") });

const log = readLog();
if (log.includes(davPassword)) fail("the password appears in the app log");
const errors = log
  .split("\n")
  .filter((line) => /panicked|\[ERROR\]/i.test(line) && !line.includes("tauri_plugin_updater"));
if (errors.length) fail(`errors in the app log:\n${errors.join("\n")}`);
console.log("e2e: PASS — two Windows devices synced through WebDAV" + (otherFile ? ", with the other platform's export" : ""));
rmSync(work, { recursive: true, force: true });
