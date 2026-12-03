#!/usr/bin/env node
// Real-window UI latency check, macOS and Windows: how long the main thread
// is busy while a 50-book import's background work runs.
//
//   node scripts/e2e-ui-latency.mjs <lantern-binary> <lib-test-binary> <book.epub> <out-dir> [label]
//
// <lantern-binary> is a CI-only debug build that carries
// scripts/e2e-ui-latency-driver.js set to run by itself
// (scripts/e2e-ui-latency-inject.mjs). <lib-test-binary> is the lib's test
// binary; its ignored test `e2e_ui_latency_seed` fills the library with 50
// copies of <book.epub>. The app runs on the runner's own folders, emptied
// first (Windows), or under a throwaway HOME (macOS), so only run this on a
// runner. The driver's report lands in <out-dir>/latency-<label>.json and is
// printed as a table.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [appBin, testBin, epub, outArg] = process.argv.slice(2, 6).map((arg) => arg && resolve(arg));
const label = process.argv[6] ?? "run";
if (!outArg) {
  console.error("usage: e2e-ui-latency.mjs <lantern-binary> <lib-test-binary> <book.epub> <out-dir> [label]");
  process.exit(2);
}
mkdirSync(outArg, { recursive: true });
const IDENTIFIER = "com.klaragraff.lantern-dev";
const BOOKS = Number(process.env.E2E_LATENCY_BOOKS ?? 50);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const windows = process.platform === "win32";

let appEnv = { ...process.env };
let dataDir;
let logDir;
if (windows) {
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
  dataDir = join(process.env.APPDATA, IDENTIFIER);
  logDir = join(process.env.LOCALAPPDATA, IDENTIFIER, "logs");
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
} else {
  const home = mkdtempSync(join(tmpdir(), "lantern-latency-"));
  appEnv = { ...appEnv, HOME: home, XDG_DATA_HOME: join(home, ".local", "share") };
  if (process.platform === "darwin") {
    dataDir = join(home, "Library", "Application Support", IDENTIFIER);
    logDir = join(home, "Library", "Logs", IDENTIFIER);
  } else {
    // Linux, for trying the check locally; CI runs macOS and Windows.
    dataDir = join(home, ".local", "share", IDENTIFIER);
    logDir = join(dataDir, "logs");
  }
}

const seed = spawnSync(testBin, ["--ignored", "--exact", "--nocapture", "commands::ui_latency_e2e::e2e_ui_latency_seed"], {
  env: { ...process.env, LANTERN_E2E_DIR: dataDir, LANTERN_E2E_EPUB: epub, LANTERN_E2E_BOOKS: String(BOOKS) },
  stdio: "inherit",
});
if (seed.status !== 0) throw new Error(`seeding failed (${seed.status})`);

/** The app's log text, oldest file first; a file rotated away mid-read is skipped. */
function readLog() {
  if (!existsSync(logDir)) return "";
  return readdirSync(logDir)
    .filter((name) => name.endsWith(".log"))
    .sort()
    .map((name) => {
      try {
        return readFileSync(join(logDir, name), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

const app = spawn(appBin, [], { env: appEnv, stdio: "ignore" });
const MARK = "webview fallback [e2e-latency]: ";
let status = null;
const pieces = [];
const deadline = Date.now() + 20 * 60_000;
let seen = 0;
while (!status) {
  if (Date.now() > deadline) status = "TIMEOUT";
  else if (app.exitCode !== null) status = `EXITED ${app.exitCode}`;
  const lines = readLog().split("\n").filter((line) => line.includes(MARK));
  for (const line of lines.slice(seen)) {
    const message = line.slice(line.indexOf(MARK) + MARK.length);
    if (message.startsWith("START")) console.log(`e2e: driver started ${message.slice(6)}`);
    else if (message.startsWith("RESULT ")) pieces.push(message.replace(/^RESULT \d+\/\d+ /, ""));
    else if (message.startsWith("DONE")) status = "DONE";
  }
  seen = lines.length;
  if (!status) await sleep(500);
}
if (windows) {
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
} else {
  app.kill();
}
writeFileSync(join(outArg, `lantern-log-${label}.txt`), readLog().split("\n").slice(-200).join("\n"));
console.log(`e2e: driver says ${status}`);
if (status !== "DONE") process.exit(1);

const report = JSON.parse(pieces.join(""));
report.label = label;
report.platform = process.platform;
writeFileSync(join(outArg, `latency-${label}.json`), JSON.stringify(report, null, 2));
const row = (phase, kind) => {
  const s = report[phase]?.[kind] ?? {};
  return `| ${label} | ${phase} | ${kind} | ${s.n ?? "-"} | ${s.p50 ?? "-"} | ${s.p99 ?? "-"} | ${s.max ?? "-"} | ${s.over100 ?? "-"} |`;
};
console.log(`| variant | phase | call | n | p50 ms | p99 ms | max ms | >100 ms |`);
console.log(`| --- | --- | --- | --- | --- | --- | --- | --- |`);
for (const phase of ["idle", "load"]) for (const kind of ["ping", "write", "read"]) console.log(row(phase, kind));
console.log(`| variant | phase | frames | turns | p50 ms | p99 ms | max ms | >50 ms | read-pool waits (fg / bg) |`);
console.log(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
for (const phase of ["idle", "load"]) {
  const f = report[phase]?.frames ?? {};
  const w = report[phase]?.readPoolWaits;
  console.log(`| ${label} | ${phase} | ${f.n ?? "-"} | ${f.turns ?? "-"} | ${f.p50 ?? "-"} | ${f.p99 ?? "-"} | ${f.max ?? "-"} | ${f.over50 ?? "-"} | ${w ? `${w.foreground} / ${w.background}` : "-"} |`);
}
for (const phase of ["idle", "load"]) {
  const r = report[phase];
  if (r?.slowPings) console.log(`e2e: ${phase} pings over 100 ms (start ms into the phase / ms): ${r.slowPings.map((p) => `${p.at}/${p.ms}`).join(" ") || "none"}; marks ${JSON.stringify(r.marks ?? {})}`);
}
console.log(`e2e: load phase background ${report.load?.backgroundMs} ms over ${report.books} books; errors ${report.load?.errorCount ?? "-"}`);
if (report.failures.length) {
  console.error(`e2e: FAILED\n${report.failures.join("\n")}`);
  process.exit(1);
}
console.log("e2e: PASS");
