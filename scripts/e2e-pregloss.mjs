#!/usr/bin/env node
// Real-app check of English-book pregloss (英文书难词预注) on Windows: small
// Chinese glosses above hard words, and the card a tap on one opens. Driven
// over the DevTools port of the app's own WebView2, as in
// scripts/e2e-dock-morph.mjs.
//
//   node scripts/e2e-pregloss.mjs <lantern.exe> <lib-test.exe> <book.epub> <book.txt> <out-dir>
//
// The glosses come from scripts/e2e-fake-ai.mjs, a stand-in AI service the
// seeded LM Studio profile points at, so no real model or key is used.
// The ignored test `e2e_pregloss_phase` seeds both books, that profile and the
// pregloss switch in the runner's own data folder, emptied first, so only run
// this on a runner.
//
// For each book, scripts/e2e-pregloss-driver.js waits for the glosses and
// checks them; then a real click on one, and the card is checked.
// LANTERN_E2E_TEXT_BOOK=soft (the default) lets the plain-text book have no
// glosses at all, for a branch whose text reader has no pregloss yet; `hard`
// fails on that too. A text book that does show glosses is checked in full
// either way. <out-dir>/report.json holds everything.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [appBin, testBin, epub, text, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: e2e-pregloss.mjs <lantern.exe> <lib-test.exe> <book.epub> <book.txt> <out-dir>");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const here = dirname(fileURLToPath(import.meta.url));
const DRIVER = readFileSync(join(here, "e2e-pregloss-driver.js"), "utf8");
const EXPECTED = JSON.parse(readFileSync(join(here, "../tests/fixtures/e2e/pregloss-answer.json"), "utf8")).items;
const TEXT_BOOK = process.env.LANTERN_E2E_TEXT_BOOK === "hard" ? "hard" : "soft";
const IDENTIFIER = "com.klaragraff.lantern-dev";
const PORT = 9222;
const AI_PORT = 4891;
const report = { textBookMode: TEXT_BOOK, failures: [] };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function endApp() {
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) {
    spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
  }
}

function printLogs(root) {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { recursive: true })) {
    if (!String(entry).endsWith(".log")) continue;
    const log = readFileSync(join(root, String(entry)), "utf8");
    console.log(`--- ${entry} (last 60 lines)\n${log.split("\n").slice(-60).join("\n")}`);
  }
}

async function pageTarget(app) {
  for (let i = 0; i < 120; i += 1) {
    if (app.exitCode !== null) throw new Error(`the app exited (${app.exitCode})`);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error(`no DevTools port ${PORT} after a minute`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((open, fail) => {
    socket.onopen = open;
    socket.onerror = () => fail(new Error("DevTools connection failed"));
  });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const reply = waiting.get(message.id);
    if (!reply) return;
    waiting.delete(message.id);
    if (message.error) reply.fail(new Error(message.error.message));
    else reply.done(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      next += 1;
      waiting.set(next, { done, fail });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  return { send, close: () => socket.close() };
}

endApp();
const dataDir = join(process.env.APPDATA, IDENTIFIER);
rmSync(dataDir, { recursive: true, force: true });
const ai = spawn(process.execPath, [join(here, "e2e-fake-ai.mjs"), String(AI_PORT), join(out, "fake-ai-requests.log")], {
  stdio: "inherit",
});
await sleep(1000);
const seeded = spawnSync(
  testBin,
  ["--ignored", "--exact", "--nocapture", "commands::pregloss::tests::e2e_pregloss_phase"],
  {
    env: {
      ...process.env,
      LANTERN_E2E_DIR: dataDir,
      LANTERN_E2E_OUT: out,
      LANTERN_E2E_EPUB: epub,
      LANTERN_E2E_TEXT: text,
      LANTERN_E2E_AI_URL: `http://127.0.0.1:${AI_PORT}`,
    },
    stdio: "inherit",
  },
);
if (seeded.status !== 0) {
  ai.kill();
  throw new Error(`seeding failed (${seeded.status})`);
}

const app = spawn(appBin, [], { stdio: "inherit" });
let devtools;
try {
  devtools = await connect((await pageTarget(app)).webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const step = (name, arg) => evaluate(`window.__lanternPreglossE2E.${name}(${arg === undefined ? "" : JSON.stringify(arg)})`);
  const shot = async (file, clip) => {
    const { data } = await devtools.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
    writeFileSync(join(out, `${file}.png`), Buffer.from(data, "base64"));
  };
  const click = async (point) => {
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await devtools.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    }
  };

  await devtools.send("Page.enable");
  // The page can still reload once while the app starts, which ends any
  // evaluation in flight; wait it out and inject the driver again.
  const driver = `window.__LANTERN_PREGLOSS_E2E = ${JSON.stringify({ expected: EXPECTED })};\n${DRIVER}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await evaluate(`new Promise((done) => { const wait = () => window.__TAURI_INTERNALS__ && document.readyState === "complete" ? done() : setTimeout(wait, 200); wait(); })`);
      await sleep(3000);
      await evaluate(driver);
      if (await evaluate("Boolean(window.__lanternPreglossE2E)")) break;
      if (attempt >= 5) throw new Error("the driver did not stay in the page");
    } catch (error) {
      if (attempt >= 5 || !/context/i.test(error.message)) throw error;
      console.log(`e2e: the page reloaded (${error.message}); waiting again`);
      await sleep(2000);
    }
  }

  for (const kind of ["epub", "text"]) {
    const result = { kind };
    report[kind] = result;
    try {
      result.open = await step("open", kind);
      console.log(`e2e: ${kind} open ${JSON.stringify(result.open)}`);
      const glosses = await step("waitForGlosses", { kind, ms: kind === "epub" ? 120_000 : 60_000 });
      if (!glosses) {
        result.status = "no-glosses";
        result.page = await step("probe");
        await shot(`windows-${kind}-no-glosses`);
        console.log(`e2e: ${kind}: no glosses ${JSON.stringify(result.page)}`);
        continue;
      }
      Object.assign(result, glosses);
      console.log(`e2e: ${kind} glosses ${JSON.stringify(glosses.checks)}`);
      await shot(`windows-${kind}-glosses`);
      result.tapped = await step("target", { kind });
      if (result.tapped) {
        const { left, top, width, height } = result.tapped.rect;
        const x = Math.max(0, left - 160);
        const y = Math.max(0, top - 70);
        await shot(`windows-${kind}-glosses-zoom`, { x, y, width: width + 320, height: height + 140, scale: 2 });
      }
      if (!glosses.checks.pass) throw new Error(`${kind} glosses: ${JSON.stringify(glosses.checks)}`);
      if (!result.tapped) throw new Error(`${kind}: no gloss on screen to tap`);
      await click(result.tapped.point);
      result.card = await step("waitForCard", result.tapped);
      console.log(`e2e: ${kind} card ${JSON.stringify(result.card)}`);
      await shot(`windows-${kind}-card`);
      if (!result.card.checks.pass) throw new Error(`${kind} card: ${JSON.stringify(result.card.checks)}`);
      await step("closeCard");
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.error = error.message.slice(0, 500);
      result.page = await step("probe").catch(() => null);
      await shot(`windows-${kind}-failed`).catch(() => {});
      console.error(`e2e: ${kind} FAILED: ${result.error}`);
    }
  }
} catch (error) {
  console.error(`e2e: FAILED: ${error.message}`);
  report.failures.push(error.message.slice(0, 500));
} finally {
  devtools?.close();
  endApp();
  ai.kill();
}

if (report.epub?.status !== "pass") report.failures.push(`epub: ${report.epub?.status ?? "not run"} ${report.epub?.error ?? ""}`.trim());
if (report.text?.status === "no-glosses" && TEXT_BOOK === "soft") {
  report.textBookNote = "text book: no glosses (feature not on this branch)";
  console.log(`e2e: ${report.textBookNote}; soft skip (LANTERN_E2E_TEXT_BOOK=soft)`);
} else if (report.text?.status !== "pass") {
  report.failures.push(`text: ${report.text?.status ?? "not run"} ${report.text?.error ?? ""}`.trim());
}
if (report.failures.length) printLogs(join(process.env.LOCALAPPDATA, IDENTIFIER));
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
if (report.failures.length) {
  console.log(`e2e: failed: ${report.failures.join("; ")}`);
  process.exit(1);
}
console.log("e2e: PASS");
