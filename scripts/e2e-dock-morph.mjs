#!/usr/bin/env node
// Real-app check of the 「停靠」 move (PR #86) on Windows: an answer card
// turning into the right card when Ask AI is pressed. Driven over the
// DevTools port of the app's own WebView2, as in scripts/e2e-images.mjs.
//
//   node scripts/e2e-dock-morph.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>
//
// The answer comes from scripts/e2e-fake-ai.mjs, a stand-in AI service the
// seeded LM Studio profile points at, so no real model or key is used.
// The ignored test `e2e_dock_morph_phase` seeds the book and that profile in
// the runner's own data folder, emptied first, so only run this on a runner.
//
// Three docks, each from a real double-click on a word and a real click on
// Ask AI, measured frame by frame by scripts/e2e-dock-morph-driver.js:
//   1. closed-realtime: the right card was closed; the move plays as is,
//      and the screencast keeps every frame WebView2 drew;
//   2. open-realtime: the right card was already open, so the box lands on it;
//   3. closed-scrub: the move held at its start, each quarter and its end
//      (`--motion-travel`) and photographed at each.
// <out-dir>/report.json holds every sample and the checks; the run fails when
// a check does. Smoothness is not judged: the runner has no GPU.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [appBin, testBin, epub, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: e2e-dock-morph.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const here = dirname(fileURLToPath(import.meta.url));
const DRIVER = readFileSync(join(here, "e2e-dock-morph-driver.js"), "utf8");
const IDENTIFIER = "com.klaragraff.lantern-dev";
const PORT = 9222;
const AI_PORT = 4891;
const report = { runs: [], failures: [] };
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
    const text = readFileSync(join(root, String(entry)), "utf8");
    console.log(`--- ${entry} (last 60 lines)\n${text.split("\n").slice(-60).join("\n")}`);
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

/** A DevTools connection; `on(method, handler)` hears its events. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((open, fail) => {
    socket.onopen = open;
    socket.onerror = () => fail(new Error("DevTools connection failed"));
  });
  let next = 0;
  const waiting = new Map();
  const listeners = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method) {
      for (const handler of listeners.get(message.method) ?? []) handler(message.params);
      return;
    }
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
  const on = (method, handler) => listeners.set(method, [...(listeners.get(method) ?? []), handler]);
  return { send, on, close: () => socket.close() };
}

function desktopShot(file) {
  const script = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`;
  spawnSync("powershell", ["-NoProfile", "-Command", script], { stdio: "inherit" });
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
  ["--ignored", "--exact", "--nocapture", "commands::ai::learning_card::tests::e2e_dock_morph_phase"],
  {
    env: { ...process.env, LANTERN_E2E_DIR: dataDir, LANTERN_E2E_OUT: out, LANTERN_E2E_EPUB: epub, LANTERN_E2E_AI_URL: `http://127.0.0.1:${AI_PORT}` },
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
  const step = (name, arg) => evaluate(`window.__lanternDockE2E.${name}(${arg === undefined ? "" : JSON.stringify(arg)})`);
  const shot = async (file) => {
    const { data } = await devtools.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, `${file}.png`), Buffer.from(data, "base64"));
  };
  const mouse = async (type, point, clickCount = 1) =>
    devtools.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount });
  const doubleClick = async (point) => {
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    for (const count of [1, 2]) {
      await mouse("mousePressed", point, count);
      await mouse("mouseReleased", point, count);
    }
  };
  const click = async (point) => {
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await mouse("mousePressed", point);
    await mouse("mouseReleased", point);
  };

  // The screencast hands over each frame WebView2 paints, with its time.
  let frames = null;
  devtools.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    devtools.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    frames?.push({ data, timestamp: metadata.timestamp });
  });

  await devtools.send("Page.enable");
  // The page can still reload once while the app starts, which ends any
  // evaluation in flight; wait it out and inject the driver again.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await evaluate(`new Promise((done) => { const wait = () => window.__TAURI_INTERNALS__ && document.readyState === "complete" ? done() : setTimeout(wait, 200); wait(); })`);
      await sleep(3000);
      await evaluate(DRIVER);
      if (await evaluate("Boolean(window.__lanternDockE2E)")) break;
      if (attempt >= 5) throw new Error("the driver did not stay in the page");
    } catch (error) {
      if (attempt >= 5 || !/context/i.test(error.message)) throw error;
      console.log(`e2e: the page reloaded (${error.message}); waiting again`);
      await sleep(2000);
    }
  }
  // A runner's desktop often has Windows animations turned off, which the
  // WebView reports as reduced motion; the app then (by design) swaps the
  // card without a move. Note what the runner says, then ask for the
  // ordinary setting so the move itself can be checked.
  report.systemReducedMotion = await evaluate(`matchMedia("(prefers-reduced-motion: reduce)").matches`);
  await devtools.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  console.log(`e2e: runner reduced motion ${report.systemReducedMotion}, checked with it off`);
  report.open = await step("openReader");
  console.log(`e2e: reader open ${JSON.stringify(report.open)}`);
  await shot("windows-dock-reader");

  const dock = async (name, { scrub = false } = {}) => {
    console.log(`e2e: ${name}`);
    const word = await step("wordPoint");
    await doubleClick(word);
    const answer = await step("waitForAnswer");
    await shot(`windows-dock-${name}-answer`);
    await step("arm", { scrub });
    if (!scrub) {
      frames = [];
      await devtools.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
      await sleep(600);
    }
    const clickedAt = Date.now() / 1000;
    await click(answer.ask);
    await step("waitForMove");
    if (scrub) {
      for (const ms of await step("seekPoints")) {
        const sample = await step("seek", ms);
        console.log(`e2e: held at ${ms} ms ${JSON.stringify(sample)}`);
        await shot(`windows-dock-${name}-at-${ms}ms`);
      }
      await step("release");
    }
    const result = await step("finish");
    if (frames) {
      await devtools.send("Page.stopScreencast");
      const kept = frames.filter((item) => item.timestamp >= clickedAt - 0.3 && item.timestamp <= clickedAt + 1.5);
      kept.forEach((item, index) => {
        const ms = Math.round((item.timestamp - clickedAt) * 1000);
        writeFileSync(join(out, `windows-dock-${name}-frame-${String(index).padStart(2, "0")}-${ms}ms.png`), Buffer.from(item.data, "base64"));
      });
      result.screencastFrames = kept.length;
      frames = null;
    }
    await shot(`windows-dock-${name}-docked`);
    desktopShot(join(out, `windows-dock-${name}-docked-desktop.png`));
    console.log(`e2e: ${name} checks ${JSON.stringify(result.checks)}`);
    report.runs.push({ name, answer, ...result });
    if (!result.checks.pass) report.failures.push(name);
  };

  await dock("closed-realtime");
  await dock("open-realtime");
  await step("closeRight");
  await dock("closed-scrub", { scrub: true });
} catch (error) {
  console.error(`e2e: FAILED: ${error.message}`);
  report.failures.push(error.message.slice(0, 500));
  printLogs(join(process.env.LOCALAPPDATA, IDENTIFIER));
} finally {
  devtools?.close();
  endApp();
  ai.kill();
}

writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
for (const run of report.runs) console.log(`e2e: ${run.name} ${JSON.stringify(run.checks)}`);
if (report.failures.length) {
  console.log(`e2e: failed: ${report.failures.join("; ")}`);
  process.exit(1);
}
console.log("e2e: PASS");
