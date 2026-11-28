#!/usr/bin/env node
// Real-app image check on Windows, driven over WebDriver (tauri-driver +
// msedgedriver, so the pages are drawn by the real WebView2).
//
//   node scripts/e2e-images.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>
//
// <lantern.exe> is a debug build (`npx tauri build --debug --no-bundle`).
// <lib-test.exe> is the lib's test binary, which runs the ignored test
// `e2e_image_phase` between launches to seed the library and pick a reader
// background through the real cover and background code. On Windows it uses
// the runner's own data folder, emptied first, so only run it on a runner.
//
// Checks, each with a screenshot in <out-dir>:
//   1. the library shows the HEIC, TIFF, transparent PNG and BMP covers;
//   2. the reader draws the HEIC, TIFF and transparent PNG backgrounds;
//   3. a corrupt lantern.db opens the startup failure page.
// <out-dir>/report.json holds what each page reported about its pictures.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [appBin, testBin, epub, outArg] = process.argv.slice(2).map((arg) => arg && resolve(arg));
if (!outArg) {
  console.error("usage: e2e-images.mjs <lantern.exe> <lib-test.exe> <book.epub> <out-dir>");
  process.exit(2);
}
const out = outArg;
mkdirSync(out, { recursive: true });
const IDENTIFIER = "com.klaragraff.lantern-dev";
const work = mkdtempSync(join(tmpdir(), "lantern-images-"));
const report = { failures: [] };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const WINDOWS = process.platform === "win32";

/**
 * Where one launch of the app keeps its library. On Linux XDG_DATA_HOME moves
 * it into a throwaway folder. On Windows the app asks the shell for the
 * Roaming folder, which ignores APPDATA, so the runner's own folder is used
 * and emptied first: the runner is thrown away after the job.
 */
function appEnv(name) {
  if (WINDOWS) {
    const dataDir = join(process.env.APPDATA, IDENTIFIER);
    rmSync(dataDir, { recursive: true, force: true });
    return { env: process.env, root: join(process.env.LOCALAPPDATA, IDENTIFIER), dataDir };
  }
  const root = join(work, name);
  const roaming = join(root, "roaming");
  mkdirSync(roaming, { recursive: true });
  const env = { ...process.env, XDG_DATA_HOME: roaming };
  return { env, root, dataDir: join(roaming, IDENTIFIER) };
}

/** On Windows, end whatever a launch left running, WebView2 included. */
function endApp() {
  if (!WINDOWS) return;
  for (const image of ["lantern.exe", "msedgedriver.exe", "msedgewebview2.exe"]) {
    spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
  }
}

/** Show how WebView2 was started, to see whether the DevTools port was asked for. */
function printWebViews() {
  if (!WINDOWS) return;
  spawnSync(
    "powershell",
    ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe' or Name='lantern.exe'\" | ForEach-Object { $_.Name + ': ' + $_.CommandLine } | Select-Object -First 8"],
    { stdio: "inherit" },
  );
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

async function wd(method, path, body) {
  const response = await fetch(`http://127.0.0.1:4444${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.value ?? json)}`);
  return json.value;
}

async function startDriver(env) {
  const driver = spawn("tauri-driver", ["--port", "4444"], { env, stdio: "inherit" });
  for (let i = 0; i < 60; i += 1) {
    try {
      await wd("GET", "/status");
      return driver;
    } catch {
      await sleep(500);
    }
  }
  driver.kill();
  throw new Error("tauri-driver did not start");
}

/** One launch of the app with `env`, closed again when `body` returns. */
async function scenario(name, { env, root }, body) {
  console.log(`e2e: ${name}`);
  const driver = await startDriver(env);
  let session;
  try {
    const created = await wd("POST", "/session", {
      capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: appBin } } },
    });
    session = created.sessionId;
    const run = (script, args = []) => wd("POST", `/session/${session}/execute/sync`, { script, args });
    const runAsync = (script, args = []) => wd("POST", `/session/${session}/execute/async`, { script, args });
    const waitFor = async (script, what, seconds = 90) => {
      for (let i = 0; i < seconds * 2; i += 1) {
        if (await run(script).catch(() => false)) return;
        await sleep(500);
      }
      throw new Error(`${name}: timed out waiting for ${what}`);
    };
    const shot = async (file) => {
      const png = await wd("GET", `/session/${session}/screenshot`);
      writeFileSync(join(out, `${file}.png`), Buffer.from(png, "base64"));
      desktopShot(join(out, `${file}-desktop.png`));
    };
    await body({ run, runAsync, waitFor, shot });
  } catch (error) {
    console.error(`e2e: ${name} FAILED: ${error.message}`);
    report.failures.push({ check: name, error: error.message.slice(0, 300) });
    printLogs(root);
    printWebViews();
  } finally {
    if (session) await wd("DELETE", `/session/${session}`).catch(() => {});
    driver.kill();
    endApp();
    await sleep(2000);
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
const IMAGES = `return [...document.images].map((i) => ({ alt: i.alt, src: i.currentSrc.slice(0, 100),
  width: i.naturalWidth, height: i.naturalHeight, loaded: i.complete && i.naturalWidth > 0 }));`;
const BACKGROUND = `const done = arguments[arguments.length - 1];
const element = [...document.querySelectorAll("[style]")].find((e) => e.style.backgroundImage.includes("reader-backgrounds"));
if (!element) return done({ found: false });
const url = element.style.backgroundImage.replace(/^url\\(["']?/, "").replace(/["']?\\)$/, "");
const picture = new Image();
picture.onload = () => done({ found: true, url, width: picture.naturalWidth, height: picture.naturalHeight, opacity: getComputedStyle(element).opacity });
picture.onerror = () => done({ found: true, url, error: "did not load" });
picture.src = url;`;

const library = appEnv("library");
phase("seed", library.dataDir);
const books = JSON.parse(readFileSync(join(out, "books.json"), "utf8"));

await scenario("covers", library, async ({ run, waitFor, shot }) => {
  await waitFor(bodyHas("Transparent PNG"), "the seeded books on the shelf");
  await sleep(4000);
  report.covers = await run(IMAGES);
  await shot("windows-library-covers");
  const shown = report.covers.filter((image) => image.loaded).length;
  if (shown < books.length) throw new Error(`only ${shown} of ${books.length} pictures drew`);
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

const broken = appEnv("broken");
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
