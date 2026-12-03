// Shared by the perf probes: which engine to launch, a static server for the harness
// build, opening the reading book, an engine-neutral record of main-thread stalls,
// the renderer's memory, and a watchdog.
//
// PERF_BROWSER=chromium (default) | webkit
// PERF_CHROME   a Chrome/Chromium executable to drive instead of Playwright's own
//               (CI uses the runner's preinstalled Google Chrome, so nothing is downloaded)
//
// Chromium is what Windows ships (WebView2). WebKit is the engine family of the
// macOS and iOS app; it has no Long Tasks API, so stalls are measured the same
// way on both: a 4 ms timer that notices when it was kept from running.
// `playwright` locally; CI installs only `playwright-core` and drives the runner's Chrome.
const pw = (() => {
  try {
    return require("playwright");
  } catch {
    return require("playwright-core");
  }
})();
const { execSync } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const ENGINE = process.env.PERF_BROWSER || "chromium";
if (!pw[ENGINE]) throw new Error(`unknown PERF_BROWSER: ${ENGINE}`);

function launch(options = {}) {
  const executablePath = ENGINE === "chromium" ? process.env.PERF_CHROME || undefined : undefined;
  return pw[ENGINE].launch({ ...options, ...(executablePath ? { executablePath } : {}) });
}
// The probes were written against `chromium.launch()`; keep that spelling working.
const chromium = { launch };

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".wasm": "application/wasm",
};

// Serve the production harness build, with `epub` standing in for the harness's
// reading book (`/__harness/book.epub`). Unknown paths fall back to index.html so
// client-side routes load. `handle(req, res)` may answer a request first (return
// true). Resolves to the base URL; `server.close()` when done.
async function serve(dist, epub, handle) {
  const root = path.resolve(dist);
  const server = http.createServer((req, res) => {
    if (handle && handle(req, res)) return;
    const url = decodeURIComponent((req.url || "/").split("?")[0]);
    if (epub && url === "/__harness/book.epub") {
      res.setHeader("Content-Type", "application/epub+zip");
      return fs.createReadStream(epub).pipe(res);
    }
    let file = path.join(root, url);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, "index.html");
    res.setHeader("Content-Type", MIME[path.extname(file)] || "application/octet-stream");
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The harness book every reader probe opens (fixture id in harness/fixture-data.ts).
const READING_BOOK = "book-epub-reading";

// Click the reading book on the shelf and wait for the reader's own "ready" diagnostic.
async function openReadingBook(page, settleMs = 2500) {
  await page.click(`[data-book-cover="${READING_BOOK}"]`);
  for (let i = 0; i < 600; i++) {
    await sleep(50);
    const ready = await page.evaluate(() => window.__HARNESS__.calls.some((c) => c.command === "log_webview_warning" && /(^|\n)reader\.open\.ready/.test(String(c.args.message))));
    if (ready) break;
  }
  await sleep(settleMs);
}

// Jump to the largest section of the open book (the stress case for decorations).
async function gotoLargestSection(page, settleMs = 3000) {
  await page.evaluate(async () => {
    const view = document.querySelector("foliate-view");
    const sizes = view.book.sections.map((s) => s.size || 0);
    await view.goTo(sizes.indexOf(Math.max(...sizes)));
  });
  await sleep(settleMs);
}

// Runs inside the page, top frame only. Every stretch longer than 50 ms in which
// the timer could not fire is pushed to globalThis.__LONG__ as { start, dur }.
function blockRecorderInit() {
  if (window.top !== window) return;
  const list = (globalThis.__LONG__ = []);
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    if (now - last > 50) list.push({ start: last, dur: now - last });
    last = now;
    setTimeout(tick, 4);
  };
  setTimeout(tick, 4);
}

// Largest resident set among the page-rendering processes, in MB.
function rendererRssMb() {
  try {
    const out = execSync("ps -axo rss=,command=", { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const sizes = out.split("\n")
      .filter((line) => /--type=renderer|WebKitWebProcess|WPEWebProcess|WebKit\.WebContent|WebContent/.test(line))
      .map((line) => parseInt(line.trim().split(/\s+/)[0], 10))
      .filter((n) => Number.isFinite(n));
    return sizes.length ? Math.round(Math.max(...sizes) / 1024) : -1;
  } catch {
    return -1;
  }
}

const watchdog = setTimeout(() => {
  console.error("watchdog: probe exceeded its time limit");
  process.exit(3);
}, Number(process.env.PERF_TIMEOUT_MS || 600000));
watchdog.unref();

module.exports = {
  chromium, launch, ENGINE, serve, sleep, READING_BOOK, openReadingBook, gotoLargestSection,
  blockRecorderInit, rendererRssMb,
};
