#!/usr/bin/env node
// Real-app check of 备份 → 重置全部数据 → 从备份恢复 on Windows.
//
//   node scripts/e2e-backup-restore.mjs <lantern.exe> <lib-test.exe> <book.epub>
//
// Same flow as scripts/e2e-backup-restore.sh (macOS). <lantern.exe> is a debug
// build (`npx tauri build --debug --no-bundle`); <lib-test.exe> is the lib's
// test binary, which runs the ignored test `e2e_backup_reset_restore_phase`
// between launches to seed a book with a highlight, a note, a word and reading
// progress, back up, ask for a reset, then stage a restore. The reset and the
// restore are applied by the app's own startup — on Windows that is where the
// old database file must be let go of before it can be moved aside.
// The app uses the runner's own data folder, emptied first, so only run it on
// a runner.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dataDir, endApp, logDir, printLogs, readLog, sleep, startCount } from "./e2e-windows-lib.mjs";

const [appBin, testBin, epub] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!epub) {
  console.error("usage: e2e-backup-restore.mjs <lantern.exe> <lib-test.exe> <book.epub>");
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "lantern-e2e-"));
const backup = join(work, "backup");
mkdirSync(backup, { recursive: true });
const data = dataDir();
console.log(`e2e: work dir ${work}, data dir ${data}`);

function fail(message) {
  console.error(`e2e: ${message}`);
  printLogs();
  endApp();
  process.exit(1);
}

/** One launch of the app: wait for its start line, let startup settle, end it. */
async function launch(label) {
  const before = startCount();
  const app = spawn(appBin, [], { stdio: "ignore" });
  let exited = null;
  app.on("exit", (code) => (exited = code ?? -1));
  for (let i = 0; i < 120 && startCount() <= before; i += 1) {
    if (exited !== null) fail(`app exited (${exited}) during launch '${label}'`);
    await sleep(1000);
  }
  if (startCount() <= before) fail(`no start line for '${label}'`);
  await sleep(8000); // let startup work (migrations, watchers) settle
  if (exited !== null) fail(`app died (${exited}) after launch '${label}'`);
  endApp();
  await sleep(3000);
  console.log(`e2e: launch '${label}' ok`);
}

function phase(name) {
  const result = spawnSync(
    testBin,
    ["--ignored", "--exact", "--nocapture", "commands::library_backup::tests::e2e_backup_reset_restore_phase"],
    {
      env: {
        ...process.env,
        LANTERN_E2E_PHASE: name,
        LANTERN_E2E_DIR: data,
        LANTERN_E2E_BACKUP: backup,
        LANTERN_E2E_EPUB: epub,
      },
      stdio: "inherit",
    },
  );
  if (result.status !== 0) fail(`phase ${name} failed (${result.status})`);
}

endApp();
rmSync(data, { recursive: true, force: true });
rmSync(logDir(), { recursive: true, force: true });

await launch("first-run");
phase("seed");
await launch("reset");
if (!readLog().includes("reset: local data wiped")) fail("app did not apply the reset");
phase("after_reset");
await launch("restore");
if (!readLog().includes("restore: backup snapshot swapped in")) fail("app did not swap the backup in");
phase("after_restore");
await launch("after-restore");
const errors = readLog().split("\n").filter((line) => /panicked|\[ERROR\]/i.test(line) && !line.includes("tauri_plugin_updater")); // the launch-time update check uses the real feed
if (errors.length) fail(`errors in the app log:\n${errors.join("\n")}`);
console.log("e2e: PASS — book, highlight, note, word and progress survived backup → reset → restore");
rmSync(work, { recursive: true, force: true });
