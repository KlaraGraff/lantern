#!/usr/bin/env node
// Real-window page check on Windows, the counterpart of e2e-pages-macos.sh,
// driven over the DevTools protocol of the app's own WebView2.
//
//   node scripts/e2e-pages.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>
//
// <lantern.exe> is a debug build whose window asks WebView2 for a DevTools
// port (see e2e-pages.yml). <lib-test.exe> is the lib's test binary, which
// runs the ignored test `e2e_image_phase` to seed the library. It uses the
// runner's own data folder, emptied first, so only run it on a runner.
//
// Each page is reached through the command palette, as a person would reach
// it (Ctrl+K, the command's name, Enter), and photographed twice: the page as
// WebView2 draws it, and the whole screen with the system title bar.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [appBin, testBin, epub, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: e2e-pages.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const IDENTIFIER = "com.klaragraff.lantern-dev";
const PORT = 9222;
const failures = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

for (const image of ["lantern.exe", "msedgewebview2.exe"]) spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
const dataDir = join(process.env.APPDATA, IDENTIFIER);
rmSync(dataDir, { recursive: true, force: true });
const seed = spawnSync(testBin, ["--ignored", "--exact", "--nocapture", "commands::books::mutate::cover_tests::e2e_image_phase"], {
  env: { ...process.env, LANTERN_E2E_PHASE: "seed", LANTERN_E2E_DIR: dataDir, LANTERN_E2E_OUT: out, LANTERN_E2E_EPUB: epub },
  stdio: "inherit",
});
if (seed.status !== 0) throw new Error(`seeding failed (${seed.status})`);
const books = JSON.parse(readFileSync(join(out, "books.json"), "utf8"));

const app = spawn(appBin, [], { stdio: "inherit" });

async function pageTarget() {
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

/** The whole screen as the runner shows it, window frame and all. */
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

let devtools;
try {
  devtools = await connect((await pageTarget()).webSocketDebuggerUrl);
  const run = async (expression) => {
    const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const key = async (keyName, code, keyCode, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      await devtools.send("Input.dispatchKeyEvent", { type, key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers });
    }
  };
  // Ctrl+K, type, Enter: whatever the palette's first match does.
  const palette = async (text) => {
    await key("k", "KeyK", 75, 2);
    await sleep(1200);
    await devtools.send("Input.insertText", { text });
    await sleep(1200);
    await key("Enter", "Enter", 13);
    await sleep(3000);
  };
  const shot = async (file) => {
    const { data } = await devtools.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, `${file}.png`), Buffer.from(data, "base64"));
    desktopShot(join(out, `${file}-desktop.png`));
    console.log(`e2e: screenshot ${file}`);
  };
  const lang = await run(`document.documentElement.lang || navigator.language`);
  console.log(`e2e: page language ${lang}`);
  for (let i = 0; i < 120 && !(await run(`!!document.body && document.body.innerText.includes(${JSON.stringify(books[3].title)})`)); i += 1) await sleep(500);
  await sleep(3000);
  const pages = async (suffix) => {
    for (const [file, command] of [
      ["01-library", "Go to Home"],
      ["02-vocab", "Go to Vocabulary"],
      ["03-notes", "Go to Notes"],
      ["04-qa", "Go to Ask AI"],
      ["05-stats", "Go to Reading history"],
    ]) {
      try {
        await palette(command);
        await shot(`windows-${file}${suffix}`);
      } catch (error) {
        failures.push(`${file}${suffix}: ${error.message}`);
      }
    }
  };
  await pages("");
  await palette("Switch to dark appearance");
  await pages("-dark");
  await palette("Switch to light appearance");
  await palette(books[3].title);
  await sleep(5000);
  await shot("windows-11-reader");
  // The top row at other window zooms: Ctrl+= twice is 125%, Ctrl+- from 100% twice is 80%.
  const zoom = async (keyName, code, keyCode) => key(keyName, code, keyCode, 2);
  await zoom("=", "Equal", 187);
  await zoom("=", "Equal", 187);
  await sleep(1500);
  await shot("windows-11-reader-zoom125");
  await zoom("0", "Digit0", 48);
  await zoom("-", "Minus", 189);
  await zoom("-", "Minus", 189);
  await sleep(1500);
  await shot("windows-11-reader-zoom80");
  await zoom("0", "Digit0", 48);
  const go = (path) => run(`history.pushState({}, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate"));`);
  await go(`/book/${books[3].id}`);
  await sleep(3000);
  await shot("windows-09-details");
  await go("/flashcards");
  await sleep(3000);
  await shot("windows-10-review");
} catch (error) {
  failures.push(error.message);
} finally {
  devtools?.close();
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
}

if (failures.length) {
  console.error(`e2e: FAILED\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("e2e: PASS");
