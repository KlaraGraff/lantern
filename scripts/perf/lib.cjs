// Shared by the perf probes: which engine to launch, an engine-neutral record of
// main-thread stalls, the renderer's memory, and a watchdog.
//
// PERF_BROWSER=chromium (default) | webkit
// Chromium is what Windows ships (WebView2). WebKit is the engine family of the
// macOS and iOS app; it has no Long Tasks API, so stalls are measured the same
// way on both: a 4 ms timer that notices when it was kept from running.
const pw = require("playwright");
const { execSync } = require("child_process");

const ENGINE = process.env.PERF_BROWSER || "chromium";
if (!pw[ENGINE]) throw new Error(`unknown PERF_BROWSER: ${ENGINE}`);

const chromium = { launch: (options) => pw[ENGINE].launch(options) };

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

module.exports = { chromium, ENGINE, blockRecorderInit, rendererRssMb };
