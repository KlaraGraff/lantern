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
// For each book, scripts/e2e-pregloss-driver.js waits for the sentence
// translation lines, then for the glosses and checks them; then a real click
// on one, and the card is checked. Then the lines are checked and one gets a
// real click and its card; in the text book (second, as 这句我懂 hides that
// sentence in every book) 这句我懂 must take the line away. Last the
// interface goes English (setting and cache, then a reload) and a pregloss
// card's footer buttons must sit on one line. Every part must pass.
// <out-dir>/report.json holds everything.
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
const IDENTIFIER = "com.klaragraff.lantern-dev";
const PORT = 9222;
const AI_PORT = 4891;
const report = { failures: [] };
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
  // evaluation in flight; wait it out and inject the driver again. Also run
  // after the reload into English.
  const driver = `window.__LANTERN_PREGLOSS_E2E = ${JSON.stringify({ expected: EXPECTED })};\n${DRIVER}`;
  const inject = async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await evaluate(`new Promise((done) => { const wait = () => window.__TAURI_INTERNALS__ && document.readyState === "complete" ? done() : setTimeout(wait, 200); wait(); })`);
        await sleep(3000);
        await evaluate(driver);
        if (await evaluate("Boolean(window.__lanternPreglossE2E)")) return;
        if (attempt >= 5) throw new Error("the driver did not stay in the page");
      } catch (error) {
        if (attempt >= 5 || !/context/i.test(error.message)) throw error;
        console.log(`e2e: the page reloaded (${error.message}); waiting again`);
        await sleep(2000);
      }
    }
  };
  await inject();

  const pregloss = async (kind) => {
    const result = { kind };
    report[kind] = result;
    try {
      const glosses = await step("waitForGlosses", { kind });
      if (!glosses) {
        result.status = "no-glosses";
        result.page = await step("probe");
        await shot(`windows-${kind}-no-glosses`);
        console.log(`e2e: ${kind}: no glosses ${JSON.stringify(result.page)}`);
        return;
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
      // The card is tried even when a gloss check failed, so one run shows both.
      if (!result.tapped) throw new Error(`${kind}: no gloss on screen to tap`);
      await click(result.tapped.point);
      result.card = await step("waitForCard", result.tapped);
      console.log(`e2e: ${kind} card ${JSON.stringify(result.card)}`);
      await shot(`windows-${kind}-card`);
      if (!glosses.checks.pass) throw new Error(`${kind} glosses: ${JSON.stringify(glosses.checks)}`);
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
  };

  const sentences = async (kind, came) => {
    const name = `${kind}Sentence`;
    const result = { kind };
    report[name] = result;
    try {
      if (!came) {
        result.status = "no-lines";
        result.page = await step("probe");
        await shot(`windows-sentence-${kind}-none`);
        console.log(`e2e: ${kind}: no [data-sentence-gloss] line ${JSON.stringify(result.page)}`);
        return;
      }
      await step("closeCard").catch(() => {});
      Object.assign(result, await step("waitForSentences", { kind, ms: 10_000 }));
      console.log(`e2e: ${kind} sentence lines ${JSON.stringify(result.checks)}`);
      await shot(`windows-sentence-${kind}`);
      result.tapped = await step("sentenceTarget", { kind });
      if (!result.tapped) throw new Error("no translation line on screen to tap");
      const { left, top, width, height } = result.tapped.rect;
      const y = Math.max(0, top - 40);
      await shot(`windows-sentence-${kind}-zoom`, { x: Math.max(0, left - 40), y, width: Math.min(width + 80, 900), height: height + 160, scale: 2 });
      await click(result.tapped.point);
      result.card = await step("waitForSentenceCard", result.tapped);
      console.log(`e2e: ${kind} sentence card ${JSON.stringify(result.card)}`);
      await shot(kind === "epub" ? "windows-sentence-card" : "windows-sentence-card-text");
      if (kind === "text") {
        result.know = await step("sentenceKnow", { kind, key: result.tapped.key });
        console.log(`e2e: ${kind} 这句我懂 ${JSON.stringify(result.know)}`);
        await shot("windows-sentence-text-known");
      } else {
        result.closed = await step("closeSentenceCard");
      }
      if (!result.checks?.pass) throw new Error(`lines: ${JSON.stringify(result.checks)}`);
      if (!result.card.checks.pass) throw new Error(`card: ${JSON.stringify(result.card.checks)}`);
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.error = error.message.slice(0, 500);
      result.page = await step("probe").catch(() => null);
      await shot(`windows-sentence-${kind}-failed`).catch(() => {});
      console.error(`e2e: ${name} FAILED: ${result.error}`);
    }
  };

  for (const kind of ["epub", "text"]) {
    let came;
    try {
      report[`${kind}Open`] = await step("open", kind);
      console.log(`e2e: ${kind} open ${JSON.stringify(report[`${kind}Open`])}`);
      // Lines first: a line placed over a sentence takes that sentence's
      // word glosses away, which must not happen under a gloss being tapped.
      came = await step("waitForSentences", { kind });
    } catch (error) {
      report[kind] = { kind, status: "fail", error: `could not open: ${error.message.slice(0, 500)}` };
      await shot(`windows-${kind}-failed`).catch(() => {});
      console.error(`e2e: ${kind} FAILED: ${report[kind].error}`);
      continue;
    }
    await pregloss(kind);
    await sentences(kind, came);
  }

  // English interface: a pregloss card's footer buttons on one line.
  const english = { };
  report.english = english;
  try {
    report.useEnglish = await step("useEnglish");
    await evaluate("setTimeout(() => location.reload(), 100), true");
    await sleep(2500);
    await inject();
    english.open = await step("open", "epub");
    const glosses = await step("waitForGlosses", { kind: "epub" });
    if (!glosses) throw new Error("no pregloss glosses after switching to English");
    english.tapped = await step("target", { kind: "epub" });
    if (!english.tapped) throw new Error("no gloss on screen to tap");
    await click(english.tapped.point);
    english.card = await step("waitForCard", english.tapped);
    english.footer = await step("cardFooter");
    console.log(`e2e: English card footer ${JSON.stringify(english.footer)}`);
    await shot("windows-pregloss-card-en");
    const { left, top, width, height } = english.footer.rect;
    await shot("windows-pregloss-card-en-zoom", { x: Math.max(0, left - 20), y: Math.max(0, top - 20), width: width + 40, height: height + 40, scale: 2 });
    if (!english.card.checks.pass) throw new Error(`card: ${JSON.stringify(english.card.checks)}`);
    if (!english.footer.checks.pass) throw new Error(`footer: ${JSON.stringify(english.footer)}`);
    await step("closeCard");
    english.status = "pass";
  } catch (error) {
    english.status = "fail";
    english.error = error.message.slice(0, 500);
    english.page = await step("probe").catch(() => null);
    await shot("windows-english-failed").catch(() => {});
    console.error(`e2e: english FAILED: ${english.error}`);
  }
} catch (error) {
  console.error(`e2e: FAILED: ${error.message}`);
  report.failures.push(error.message.slice(0, 500));
} finally {
  devtools?.close();
  endApp();
  ai.kill();
}

for (const name of ["epub", "text", "epubSentence", "textSentence", "english"]) {
  const result = report[name];
  if (result?.status !== "pass") report.failures.push(`${name}: ${result?.status ?? "not run"} ${result?.error ?? ""}`.trim());
}
if (report.failures.length) printLogs(join(process.env.LOCALAPPDATA, IDENTIFIER));
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
if (report.failures.length) {
  console.log(`e2e: failed: ${report.failures.join("; ")}`);
  process.exit(1);
}
console.log("e2e: PASS");
