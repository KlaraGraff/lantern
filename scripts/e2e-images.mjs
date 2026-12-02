#!/usr/bin/env node
// Real-app image check on Windows, driven over the DevTools protocol of the
// app's own WebView2, so the pages are drawn by the real WebView2.
//
//   node scripts/e2e-images.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>
//
// <lantern.exe> is a debug build whose window asks WebView2 for a DevTools
// port (see e2e-images.yml): Tauri passes its own browser arguments to
// WebView2, so the usual environment variable, and with it msedgedriver,
// never reaches it.
// <lib-test.exe> is the lib's test binary, which runs the ignored test
// `e2e_image_phase` between launches to seed the library and pick a reader
// background through the real cover and background code. On Windows it uses
// the runner's own data folder, emptied first, so only run it on a runner.
//
// Checks, each with a screenshot in <out-dir>:
//   1. the library shows the HEIC, TIFF, transparent PNG and BMP covers, each
//      loaded from its thumbnail file;
//   2. the reader draws the HEIC, TIFF and transparent PNG backgrounds;
//   3. a corrupt lantern.db opens the startup failure page.
// <out-dir>/report.json holds what each page reported about its pictures.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [appBin, testBin, epub, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: e2e-images.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const IDENTIFIER = "com.klaragraff.lantern-dev";
const PORT = 9222;
const report = { failures: [] };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Where one launch of the app keeps its library. The app asks the shell for
 * the Roaming folder, which ignores APPDATA, so the runner's own folder is
 * used and emptied first: the runner is thrown away after the job.
 */
function appEnv() {
  const dataDir = join(process.env.APPDATA, IDENTIFIER);
  rmSync(dataDir, { recursive: true, force: true });
  return { root: join(process.env.LOCALAPPDATA, IDENTIFIER), dataDir };
}

/** End whatever a launch left running, WebView2 included. */
function endApp() {
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) {
    spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
  }
}

/** Print the app's own log files under `root`, to see why a launch failed. */
function printLogs(root) {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { recursive: true })) {
    if (!String(entry).endsWith(".log")) continue;
    const text = readFileSync(join(root, String(entry)), "utf8");
    console.log(`--- ${entry} (last 40 lines)\n${text.split("\n").slice(-40).join("\n")}`);
  }
}

function phase(name, dataDir, extra = {}) {
  const result = spawnSync(
    testBin,
    ["--ignored", "--exact", "--nocapture", "commands::books::mutate::cover_tests::e2e_image_phase"],
    {
      env: { ...process.env, LANTERN_E2E_PHASE: name, LANTERN_E2E_DIR: dataDir, LANTERN_E2E_OUT: out, LANTERN_E2E_EPUB: epub, ...extra },
      stdio: "inherit",
    },
  );
  if (result.status !== 0) throw new Error(`phase ${name} failed (${result.status})`);
}

/** The app's page target, once WebView2 has opened its DevTools port. */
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

/** A DevTools connection: `send(method, params)` answers with the result. */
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

/** One launch of the app, closed again when `body` returns. */
async function scenario(name, { root }, body) {
  console.log(`e2e: ${name}`);
  const app = spawn(appBin, [], { stdio: "inherit" });
  let devtools;
  try {
    devtools = await connect((await pageTarget(app)).webSocketDebuggerUrl);
    // `script` is a function body, as in WebDriver: it reads `arguments`
    // and returns a value. In `runAsync` its last argument is the callback.
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const run = (script, args = []) => evaluate(`(function () { ${script} }).apply(null, ${JSON.stringify(args)})`);
    const runAsync = (script, args = []) =>
      evaluate(`new Promise((done) => (function () { ${script} }).apply(null, [...${JSON.stringify(args)}, done]))`);
    const waitFor = async (script, what, seconds = 90) => {
      for (let i = 0; i < seconds * 2; i += 1) {
        if (await run(script).catch(() => false)) return;
        await sleep(500);
      }
      throw new Error(`${name}: timed out waiting for ${what}`);
    };
    const shot = async (file) => {
      const { data } = await devtools.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(out, `${file}.png`), Buffer.from(data, "base64"));
      desktopShot(join(out, `${file}-desktop.png`));
    };
    await body({ run, runAsync, waitFor, shot });
  } catch (error) {
    console.error(`e2e: ${name} FAILED: ${error.message}`);
    report.failures.push({ check: name, error: error.message.slice(0, 300) });
    printLogs(root);
  } finally {
    devtools?.close();
    endApp();
    await sleep(3000);
  }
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

const bodyHas = (text) => `return !!document.body && document.body.innerText.includes(${JSON.stringify(text)});`;
const IMAGES = `return [...document.images].map((i) => ({ alt: i.alt, src: decodeURIComponent(i.currentSrc).slice(0, 300),
  width: i.naturalWidth, height: i.naturalHeight, loaded: i.complete && i.naturalWidth > 0 }));`;
const BACKGROUND = `const done = arguments[arguments.length - 1];
const element = [...document.querySelectorAll("[style]")].find((e) => e.style.backgroundImage.includes("reader-backgrounds"));
if (!element) return done({ found: false });
const url = element.style.backgroundImage.replace(/^url\\(["']?/, "").replace(/["']?\\)$/, "");
const picture = new Image();
picture.onload = () => done({ found: true, url, width: picture.naturalWidth, height: picture.naturalHeight, opacity: getComputedStyle(element).opacity });
picture.onerror = () => done({ found: true, url, error: "did not load" });
picture.src = url;`;

endApp();
const library = appEnv();
phase("seed", library.dataDir);
const books = JSON.parse(readFileSync(join(out, "books.json"), "utf8"));

await scenario("covers", library, async ({ run, waitFor, shot }) => {
  await waitFor(bodyHas("Transparent PNG"), "the seeded books on the shelf");
  await sleep(4000);
  report.covers = await run(IMAGES);
  await shot("windows-library-covers");
  const shown = report.covers.filter((image) => image.loaded).length;
  if (shown < books.length) throw new Error(`only ${shown} of ${books.length} pictures drew`);
  // The shelf loads each cover as its local thumbnail file through the asset
  // protocol, not as an inline data URI.
  const thumbs = report.covers.filter((image) => image.loaded && /cover-thumbs[\\/]/.test(image.src) && !image.src.startsWith("data:")).length;
  if (thumbs < books.length) throw new Error(`only ${thumbs} of ${books.length} covers came from thumbnail files`);
});

const backgrounds = books.filter((book) => /HEIC|TIFF|Transparent/.test(book.title));
report.backgrounds = {};
for (const book of backgrounds) {
  phase("background", library.dataDir, { LANTERN_E2E_PICTURE: book.input });
  const slug = book.title.split(" ")[0].toLowerCase();
  await scenario(`background ${book.title}`, library, async ({ run, runAsync, waitFor, shot }) => {
    await waitFor(bodyHas("Transparent PNG"), "the shelf");
    await run(`history.pushState({}, "", "/reader/" + arguments[0]); dispatchEvent(new PopStateEvent("popstate"));`, [books[0].id]);
    await waitFor(`return !!document.querySelector("[style*='reader-backgrounds']");`, "the reader background");
    await sleep(5000);
    const result = await runAsync(BACKGROUND);
    report.backgrounds[book.title] = result;
    await shot(`windows-reader-background-${slug}`);
    if (!result.found || result.error) throw new Error(`background: ${JSON.stringify(result)}`);
  });
}

const broken = appEnv();
mkdirSync(broken.dataDir, { recursive: true });
writeFileSync(join(broken.dataDir, "lantern.db"), "this is not a SQLite database\n".repeat(512));
await scenario("startup failure", broken, async ({ run, waitFor, shot }) => {
  await waitFor(`return !!document.body && document.body.innerText.trim().length > 20;`, "a page");
  await sleep(3000);
  report.startupFailure = await run(`return document.body.innerText;`);
  await shot("windows-startup-failure");
  const titles = ["Lantern can't open your library", "Lantern 打不开你的书库"];
  if (!titles.some((title) => report.startupFailure.includes(title))) throw new Error("not the startup failure page");
});

writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.failures.length) process.exit(1);
console.log("e2e: PASS");
