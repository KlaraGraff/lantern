#!/usr/bin/env node
// Real-app check of opening books from the file manager on Windows, where a
// double-click or 打开方式 runs `lantern.exe "<path>"` (src-tauri/src/platform/
// open_files.rs, src/components/OpenRequests.tsx).
//
//   node scripts/e2e-open-with.mjs <lantern.exe> <book.epub>
//
// <lantern.exe> is a debug build whose window asks WebView2 for a DevTools port
// (see e2e-open-with.yml); the checks read the app's own state over it.
//  1. A launch without a book makes the library. Onboarding and the open card
//     are switched off, so an opened book goes straight into the reader.
//  2. Launched with <book.epub>: the book is imported and the reader shows it.
//  3. Launched again while it runs, from another folder, with a relative path
//     that has spaces and Chinese in it: that launch exits, the running app
//     imports the book and opens it, and one lantern.exe is left.
//  4. A TXT the same way: it opens once its preparation has finished.
//  5. A file that is not a book: nothing is imported, the reader stays.
//  6. The app's own relaunch (重置全部数据 and 从备份恢复 use it): the relaunched
//     app does not import its launch book a second time.
//  7. Lantern closed, two books opened at once (Explorer starts one process
//     per file): one lantern.exe is left and both books are in.
// Runs on a runner only: it empties the app's own data folder first.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEVTOOLS_PORT, connect, dataDir, endApp, logDir, printLogs, readLog, sleep, startCount } from "./e2e-windows-lib.mjs";

const [appBin, epub] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!epub) {
  console.error("usage: e2e-open-with.mjs <lantern.exe> <book.epub>");
  process.exit(2);
}
const fixtures = resolve(import.meta.dirname, "..", "tests", "fixtures");
const work = mkdtempSync(join(tmpdir(), "lantern-open-with-"));
let devtools = null;

function fail(message) {
  console.error(`e2e: FAILED: ${message}`);
  printLogs(80);
  endApp();
  process.exit(1);
}
const expect = (condition, message) => condition || fail(message);
const pass = (message) => console.log(`e2e: ok — ${message}`);

/** How many lantern.exe processes are running. */
function lanternProcesses() {
  const list = spawnSync("tasklist", ["/FI", "IMAGENAME eq lantern.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" });
  return list.stdout.split("\n").filter((line) => line.toLowerCase().includes("lantern.exe")).length;
}

/** Starts lantern.exe with `args` from `cwd`, as the shell does; `exited` and `code` fill in when it ends. */
function launch(args, cwd = work) {
  const state = { exited: false, code: null };
  const child = spawn(appBin, args, { cwd, stdio: "ignore", detached: true });
  child.on("exit", (code) => Object.assign(state, { exited: true, code }));
  child.unref();
  return state;
}

/** Polls `check` until it gives something; fails with `what` (and `now()`, the state at the end) if it never does. */
async function waitFor(what, seconds, check, now = async () => null) {
  for (let i = 0; i < seconds * 4; i += 1) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(250);
  }
  const state = await now().catch(() => null);
  fail(`${what} (waited ${seconds} s${state ? `; now ${state}` : ""})`);
}

/**
 * A DevTools connection to the app started after `startsBefore` start lines,
 * once its frontend is up. Each page it attaches to is marked, so a page of
 * the app before a relaunch, still listed for a moment, is never taken again.
 */
async function attach(startsBefore) {
  await waitFor("the app logs its start", 120, async () => startCount() > startsBefore);
  devtools?.close();
  const claim =
    "typeof window.__TAURI_INTERNALS__?.invoke === 'function' && document.readyState === 'complete'" +
    " && !window.__e2eAttached && (window.__e2eAttached = true)";
  devtools = await waitFor("the new app's page comes up over DevTools", 120, async () => {
    const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`)).json();
    for (const target of targets.filter((entry) => entry.type === "page" && entry.webSocketDebuggerUrl)) {
      const page = await connect(target.webSocketDebuggerUrl).catch(() => null);
      if (!page) continue;
      if (await page.evaluate(claim).catch(() => false)) return page;
      page.close();
    }
    return null;
  });
}

const invoke = (command, args = {}) =>
  devtools.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
const books = async () => (await invoke("list_books", { limit: 100 })).books;
const pathname = () => devtools.evaluate("location.pathname");
const shelfNow = async () => `${(await books()).length} books, page ${await pathname()}`;

/** Waits until the library holds one book more than `before` and the reader shows it; returns that book. */
async function expectOpened(before, what) {
  const known = new Set(before.map((book) => book.id));
  const book = await waitFor(
    `${what}: one book more than ${before.length}, open in the reader`,
    90,
    async () => {
      const added = (await books()).filter((entry) => !known.has(entry.id));
      if (added.length !== 1) return null;
      return (await pathname()) === `/reader/${added[0].id}` ? added[0] : null;
    },
    shelfNow,
  );
  pass(`${what}: "${book.title}" imported and open in the reader`);
  return book;
}

endApp();
rmSync(dataDir(), { recursive: true, force: true });
rmSync(logDir(), { recursive: true, force: true });
console.log(`e2e: work dir ${work}`);

// 1. A library to open books into.
let starts = startCount();
launch([]);
await attach(starts);
await invoke("set_settings_bulk", { settings: { onboarding_state: "done", book_open_card_enabled: "false" } });
expect((await books()).length === 0, "a new library is not empty");
endApp();
await sleep(3000);
pass("library made; onboarding and the open card off");

// 2. Double-click a book with Lantern closed.
starts = startCount();
launch([epub]);
await attach(starts);
await expectOpened([], "launched with a book");
expect(lanternProcesses() === 1, `${lanternProcesses()} lantern.exe processes after one launch`);

// 3. And another while it runs: a relative path with spaces and Chinese, from another folder.
const folder = join(work, "书 folder with spaces");
mkdirSync(folder);
copyFileSync(join(fixtures, "e2e", "weave-lamp.epub"), join(folder, "灯 The Lamp.epub"));
let shelf = await books();
const handover = launch(["灯 The Lamp.epub"], folder);
await waitFor("the second launch exits", 30, async () => handover.exited);
expect(handover.code === 0, `the second launch exited with ${handover.code}`);
expect(startCount() === starts + 1, "the second launch started a whole app");
await expectOpened(shelf, "launched again while running");
expect(lanternProcesses() === 1, `${lanternProcesses()} lantern.exe processes after the second launch`);

// 4. A TXT opens once its preparation is done.
const txt = join(work, "Usher.txt");
copyFileSync(join(fixtures, "e2e", "pregloss-usher.txt"), txt);
shelf = await books();
launch([txt]);
const prepared = await expectOpened(shelf, "a TXT");
const state = (await invoke("get_book", { id: prepared.id })).preparation_state;
expect(state === "ready", `the TXT opened while its preparation was ${state}`);

// 5. Not a book.
const notBook = join(work, "notes.docx");
writeFileSync(notBook, "not a book");
const rejected = launch([notBook]);
await waitFor("the launch with a non-book exits", 30, async () => rejected.exited);
await sleep(3000);
expect((await books()).length === 3, `a non-book changed the library (${await shelfNow()})`);
expect((await pathname()) === `/reader/${prepared.id}`, `a non-book moved the reader (${await shelfNow()})`);
pass("a file that is not a book is left out");

// 6. The app's own relaunch must not bring its launch book back.
starts = startCount();
// The app exits as it relaunches, so this never answers.
void devtools.evaluate(`window.__TAURI_INTERNALS__.invoke("plugin:process|restart"); 1`).catch(() => {});
await attach(starts);
await sleep(5000);
expect((await books()).length === 3, `the relaunch imported its launch book again (${await shelfNow()})`);
expect((await pathname()) === "/", `the relaunch opened a book (${await shelfNow()})`);
expect(lanternProcesses() === 1, `${lanternProcesses()} lantern.exe processes after the relaunch`);
pass("the relaunch does not import the launch book again");

// 7. Lantern closed, two books at once: both are imported, the reader shows one.
const known = new Set((await books()).map((book) => book.id));
endApp();
await sleep(3000);
const pair = ["Pair One.epub", "Pair Two.epub"].map((name) => join(work, name));
for (const path of pair) copyFileSync(join(fixtures, "reader-compat", "minimal-deflated.epub"), path);
starts = startCount();
for (const path of pair) launch([path]);
await attach(starts);
const added = await waitFor("both books of a double launch imported, one open", 90, async () => {
  const fresh = (await books()).filter((book) => !known.has(book.id));
  const page = await pathname();
  return fresh.length === 2 && fresh.some((book) => page === `/reader/${book.id}`) ? fresh : null;
}, shelfNow);
await sleep(3000);
expect((await books()).length === 5, `more than the two books came in (${await shelfNow()})`);
expect(lanternProcesses() === 1, `${lanternProcesses()} lantern.exe processes after two launches at once`);
expect(startCount() === starts + 1, "two launches at once started two apps");
pass(`two books opened at once: one app, both imported (${added.map((book) => book.id).join(", ")})`);

const errors = readLog().split("\n").filter((line) => /panicked|\[ERROR\]/i.test(line) && !line.includes("tauri_plugin_updater"));
expect(errors.length === 0, `errors in the app log:\n${errors.join("\n")}`);
devtools.close();
endApp();
rmSync(work, { recursive: true, force: true });
console.log("e2e: PASS — books opened from the file manager are imported and opened, by one Lantern");
process.exit(0);
