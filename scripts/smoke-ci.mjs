#!/usr/bin/env node
/**
 * CI driver for the browser smoke harness.
 *
 * `npm run smoke` boots the frontend in Chrome against a mocked Tauri backend
 * and, with `?smoke=1`, sweeps every route clicking every safe control. That
 * sweep only ever ran by hand. This drives it headlessly once per layout, gates
 * on both results, and writes each full report to `dist/smoke-report-*.json`.
 *
 *   node scripts/smoke-ci.mjs
 *   node scripts/smoke-ci.mjs --keep      # leave the harness up afterwards
 *
 * Chrome is driven over the DevTools protocol with no dependencies: node's
 * global WebSocket is all it takes, and `scripts/shoot-readme.mjs` already
 * establishes that this repo spawns Chrome itself rather than carrying a
 * browser-automation library.
 *
 * The polling contract is the harness's, not ours (see `harness/README.md`):
 * poll `window.__SMOKE_DONE__` rather than awaiting anything, because a fatal
 * render makes the sweep reload the page and resume in a fresh JS realm where
 * any promise we were holding no longer exists.
 */
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gate, startupGate, STARTUP_WINDOW_MS } from "../harness/smoke-gate.mjs";
import { decodePng, measureButton, offCentre } from "../harness/centering-pixels.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 1440;
const ORIGIN = `http://localhost:${PORT}`;
const reportPath = (layout, mode = "sweep") => join(root, "dist", `smoke-report-${layout.name}${mode === "sweep" ? "" : `-${mode}`}.json`);

/**
 * Both layouts, because they are different applications.
 *
 * `useIsNarrow` flips at Tailwind's `md:` (48rem / 768px), and the narrow side
 * is not a reflow — settings become their own screens, panels become sheets.
 * It is the *larger* surface: ~435 actions against desktop's ~194.
 *
 * The window size is pinned rather than left to Chrome because the default is
 * platform-dependent and lands on either side of that line: headless Chrome
 * gives 756px wide on macOS and 800px on the Linux runner. Unpinned, the same
 * commit swept the mobile layout locally and the desktop layout in CI, and
 * nothing in the output said so.
 */
const LAYOUTS = [
  { name: "desktop", window: "1280,800", wantsNarrow: false },
  // 500 rather than a phone's 390: macOS clamps a Chrome window below ~500 wide
  // and silently hands back 500 anyway, so asking for less only makes the log
  // disagree with the viewport. Still well clear of the 768px breakpoint.
  { name: "narrow", window: "500,900", wantsNarrow: true },
];

/**
 * Every built-in reading theme (`READER_THEMES` in src/components/reader-settings.ts,
 * less "custom", whose tones come from the same rule as eye-care green's).
 */
const CONTRAST_THEMES = ["original", "paper", "eye-care-green", "quiet", "dark"];
/** The fixture EPUB the reader proof opens too (harness/fixture-data.ts). */
const CONTRAST_BOOK = "book-epub-reading";
/** The rest of the app first (every workspace, settings pane and page), then the reader per theme. */
const CONTRAST_RUNS = ["contrast:app", ...CONTRAST_THEMES.map((theme) => `contrast:${theme}`)];

/** Whole-run ceiling. The sweep allows itself 12 restarts, each a full replay. */
const RUN_TIMEOUT_MS = 8 * 60_000;
/**
 * How long `window.__SMOKE_STEP__` may sit unchanged before we call it wedged.
 * The step stamp advances per action, so this is far above any single click —
 * it is here to fail fast instead of burning the whole run ceiling.
 */
const STUCK_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
/** Ceiling on one DevTools round trip. Chrome not answering is itself a result. */
const CDP_CALL_TIMEOUT_MS = 15_000;
/** Chrome's own cap on a single `Runtime.evaluate`, well under the round trip. */
const EVALUATE_TIMEOUT_MS = 5_000;
/** How often to print where the sweep is, so a slow run is legible while it runs. */
const HEARTBEAT_MS = 15_000;
/** How long to let a SIGKILLed Chrome actually die before touching its profile. */
const EXIT_GRACE_MS = 5_000;

/* ------------------------------------------------------------------ *
 * Chrome
 * ------------------------------------------------------------------ */

/**
 * `CHROME_BIN` wins; otherwise the macOS install, then whatever the GitHub
 * runner images ship (`google-chrome` is preinstalled on ubuntu-latest).
 */
function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error(
      `No Chrome found. Tried:\n  ${candidates.join("\n  ")}\n` +
        `Set CHROME_BIN to your Chrome executable.`,
    );
  }
  return found;
}

/* ------------------------------------------------------------------ *
 * harness process
 * ------------------------------------------------------------------ */

async function isUp() {
  try {
    const res = await fetch(ORIGIN, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitUntilUp(deadlineMs = 90_000) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (await isUp()) return true;
    await sleep(400);
  }
  return false;
}

/** Reuse a harness that is already running (the local case), else own one. */
async function ensureHarness() {
  if (await isUp()) {
    console.log(`· reusing harness already on ${ORIGIN}`);
    return null;
  }
  console.log("· starting harness …");
  // `detached` puts npm and the vite it spawns in their own process group, so
  // `stopHarness` can take the whole tree down. Signalling the npm process
  // alone leaves vite orphaned still holding :1440 — and the next run then
  // silently "reuses" a dev server from a previous checkout.
  const child = spawn("npm", ["run", "smoke"], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
  });
  if (!(await waitUntilUp())) {
    stopHarness(child);
    throw new Error(`harness did not come up within 90s (${ORIGIN})`);
  }
  return child;
}

function stopHarness(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // Group already gone, or the platform refused a negative pid.
    child.kill("SIGTERM");
  }
}

/* ------------------------------------------------------------------ *
 * Minimal CDP client
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #handlers = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.method) {
        this.#handlers.get(msg.method)?.(msg.params);
        return;
      }
      const waiter = this.#pending.get(msg.id);
      if (!waiter) return;
      this.#pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
      else waiter.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.#pending.values()) {
        waiter.reject(new Error("CDP socket closed"));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error(`cannot connect to ${wsUrl}`)), {
        once: true,
      });
    });
    return new Cdp(ws);
  }

  /** Subscribe to a CDP event. One handler per method is all this needs. */
  on(method, handler) {
    this.#handlers.set(method, handler);
  }

  /**
   * Every call is bounded. Chrome can simply stop answering — a blocked main
   * thread, a modal dialog, a crashed renderer — and an unbounded `await` here
   * parks the poll loop forever, past its own deadline, which is exactly how
   * the first version of this script hung.
   */
  send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    const id = this.#nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rej(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const settle = (fn) => (arg) => {
        clearTimeout(timer);
        fn(arg);
      };
      this.#pending.set(id, { resolve: settle(res), reject: settle(rej) });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate in the page's default context. Deliberately no `contextId`: the
   * sweep reloads on a fatal render, and pinning a context would leave us
   * talking to a realm that no longer exists.
   *
   * The inner `timeout` is Chrome's own execution cap, so a script that spins
   * gets aborted at the source rather than leaving us to guess from out here.
   */
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: false,
      timeout: EVALUATE_TIMEOUT_MS,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? "evaluate threw");
    }
    return result.result?.value;
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      /* already gone */
    }
  }
}

/**
 * Chrome writes the port it actually bound to into `DevToolsActivePort`, which
 * is why we launch with `--remote-debugging-port=0`: a fixed port collides with
 * whatever else the runner (or the developer's machine) has open.
 */
async function readDevToolsPort(profileDir, deadlineMs = 30_000) {
  const file = join(profileDir, "DevToolsActivePort");
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    if (existsSync(file)) {
      const [port] = readFileSync(file, "utf8").split("\n");
      if (port?.trim()) return Number(port.trim());
    }
    await sleep(200);
  }
  throw new Error("Chrome never reported a DevTools port");
}

async function openPageTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("Chrome exposed no page target");
  return page.webSocketDebuggerUrl;
}

/**
 * Push the sweep tab into the background by opening a throwaway tab in front
 * of it.
 *
 * This is not a trick, it is the harness's designed operating mode: it assumes
 * "an automation driver usually leaves the page hidden" and schedules its own
 * waits through `MessageChannel` because of it. `--headless=new` breaks that
 * assumption — a lone headless tab reports `document.hidden === false`.
 *
 * The cost of getting this wrong is not subtle. A visible tab means
 * `collectors.ts` stops discarding "ResizeObserver loop completed with
 * undelivered notifications", which the dev server produces in bursts whenever
 * a module load stretches a frame: the first green-in-substance run of this
 * script collected 1991 of them and nothing else. Suppressing that message in
 * the driver would have been the wrong fix — in a genuinely visible window it
 * means a real layout loop, and the harness is right to keep reporting it
 * there. So we make the tab honestly hidden and let the harness decide.
 */
async function backgroundTheSweepTab(port) {
  await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
}

/* ------------------------------------------------------------------ *
 * The sweep
 * ------------------------------------------------------------------ */

/**
 * Launch headless Chrome at the layout's window size and connect to its page.
 * `close()` kills it and removes its profile; call it from a `finally`.
 */
async function launchChrome(layout) {
  const chromeBin = findChrome();
  const profile = await mkdtemp(join(tmpdir(), "lantern-smoke-"));
  const args = [
    "--headless=new",
    `--window-size=${layout.window}`,
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    // Shared memory in a container defaults to 64MB, which Chrome outgrows and
    // then dies mid-sweep with a tab crash that looks like an app fault.
    "--disable-dev-shm-usage",
    ...(process.env.CI ? ["--no-sandbox"] : []),
    "about:blank",
  ];

  console.log(`· launching ${chromeBin}`);
  const chrome = spawn(chromeBin, args, { stdio: ["ignore", "ignore", "pipe"] });
  let chromeStderr = "";
  chrome.stderr.on("data", (d) => (chromeStderr += d));

  let cdp = null;
  const close = async () => {
    cdp?.close();
    chrome.kill("SIGKILL");
    // SIGKILL is not synchronous. Deleting the profile while Chrome is still
    // flushing it races the writes and `rmSync` fails with ENOTEMPTY even under
    // `recursive`/`force` — which, thrown from a `finally`, replaces whatever
    // the sweep was actually reporting. That is exactly how the first CI run
    // failed: a finished sweep, reported as a driver crash, no report written.
    await once(chrome, "exit", EXIT_GRACE_MS);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch (error) {
      // A leftover temp directory is not worth failing a build over.
      console.warn(`! could not remove ${profile}: ${error.message}`);
    }
  };
  try {
    const port = await readDevToolsPort(profile);
    cdp = await Cdp.connect(await openPageTarget(port));
    return { cdp, port, chrome, chromeStderr: () => chromeStderr, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * `mode`: "sweep" clicks through every route (hidden tab); "reader" proves the
 * foreground EPUB layout; "settings" measures every settings hint in every
 * interface language (harness/settings-hints.ts); "contrast" measures the
 * reader's text against what it is drawn on, one reading theme per run
 * (harness/contrast.ts). All but the sweep run foreground.
 */
async function runSweep(layout, mode = "sweep", { path = "/", query = "" } = {}) {
  const readerOnly = mode === "reader";
  const foreground = mode !== "sweep";
  const { cdp, port, chrome, chromeStderr, close } = await launchChrome(layout);
  try {
    // A `window.confirm` anywhere in the app blocks Runtime.evaluate until it
    // is answered, which from out here is indistinguishable from a hang.
    await cdp.send("Page.enable");
    cdp.on("Page.javascriptDialogOpening", () => {
      cdp.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    });

    // Before navigating, so the collectors are installed in an already-hidden
    // document rather than seeing the boot frames as visible.
    if (!foreground) await backgroundTheSweepTab(port);
    else await cdp.send("Page.bringToFront");
    // The centring check reads strokes off the screenshot; at 2x a 1.5px
    // tolerance is three device pixels rather than one and a half.
    if (mode === "centering") {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: 2, mobile: false });
    }
    const centring = mode === "centering" ? { findings: [], buttons: 0, screens: [], selfTestCaught: false } : null;

    await cdp.send("Page.navigate", { url: `${ORIGIN}${path}?smoke=${mode === "sweep" ? "1" : mode}${query}` });

    // Assert it rather than assume it. If a future Chrome stops honouring tab
    // visibility in headless, the symptom is thousands of ResizeObserver
    // faults and a red build with no obvious cause — so say it here instead.
    const hidden = await cdp.evaluate("document.hidden === true");
    if (readerOnly && hidden) throw new Error("Reader proof requires a visible foreground document");
    if (!foreground && !hidden) {
      console.warn(
        "! the sweep tab is visible; expect ResizeObserver noise.\n" +
          "  See backgroundTheSweepTab() — the throwaway foreground tab did not take.",
      );
    }
    // Which layout rendered is not cosmetic — it decides which half of the app
    // gets swept at all. Ask the page the same question `useIsNarrow` asks, and
    // refuse to sweep the wrong one: a silently mismatched viewport is exactly
    // how this gate spent its first day covering desktop in CI and mobile
    // locally while reporting "PASSED" for both.
    const { width, height, narrow } = await cdp.evaluate(
      "({ width: innerWidth, height: innerHeight," +
        " narrow: !matchMedia('(min-width: 48rem)').matches })",
    );
    if (narrow !== layout.wantsNarrow) {
      throw new Error(
        `${layout.name}: asked for ${layout.window} but the page rendered the ` +
          `${narrow ? "narrow" : "desktop"} layout at ${width}x${height}`,
      );
    }
    console.log(
      `· ${{ sweep: "sweeping", reader: "reader proof", settings: "settings hints", contrast: `contrast${query}`, centering: "centring" }[mode]} ${layout.name} (${width}x${height}, tab hidden: ${hidden}) …`,
    );

    const startedAt = Date.now();
    let lastStep = null;
    let lastStepChangeAt = Date.now();
    let lastHeartbeatAt = Date.now();

    for (;;) {
      await sleep(POLL_INTERVAL_MS);

      if (chrome.exitCode !== null) {
        throw new Error(
          `Chrome exited (code ${chrome.exitCode}) before the sweep finished\n` +
            chromeStderr().slice(-2000),
        );
      }
      if (Date.now() - startedAt > RUN_TIMEOUT_MS) {
        throw new Error(`sweep did not finish within ${RUN_TIMEOUT_MS / 60_000} minutes`);
      }

      // A reload between poll and evaluate makes this throw; that is normal
      // mid-sweep, so a failed probe just means "ask again".
      let done = false;
      let step = null;
      try {
        done = await cdp.evaluate("window.__SMOKE_DONE__ === true");
        step = await cdp.evaluate("JSON.stringify(window.__SMOKE_STEP__ ?? null)");
      } catch {
        continue;
      }

      if (Date.now() - lastHeartbeatAt > HEARTBEAT_MS) {
        lastHeartbeatAt = Date.now();
        const what = step ? (JSON.parse(step)?.what ?? "?") : "(no step yet)";
        console.log(`  … ${((Date.now() - startedAt) / 1000).toFixed(0)}s  ${what}`);
      }

      if (centring) {
        const shot = await cdp.evaluate("JSON.stringify(window.__CENTERING_SHOT__ ?? null)").catch(() => null);
        if (shot && shot !== "null") await takeCentringShot(cdp, JSON.parse(shot), centring);
      }

      if (step !== lastStep) {
        lastStep = step;
        lastStepChangeAt = Date.now();
      } else if (!done && Date.now() - lastStepChangeAt > STUCK_TIMEOUT_MS) {
        const what = step ? JSON.parse(step)?.what : "(never started)";
        throw new Error(
          `sweep wedged for ${STUCK_TIMEOUT_MS / 1000}s at: ${what}\n` +
            `The liveness stamp window.__SMOKE_STEP__ stopped advancing.`,
        );
      }

      if (done) break;
    }

    const raw = await cdp.evaluate("JSON.stringify(window.__SMOKE__ ?? null)");
    if (!raw) throw new Error("sweep reported done but left no window.__SMOKE__");
    const report = JSON.parse(raw);
    if (centring) finishCentring(report, centring);
    return report;
  } finally {
    await close();
  }
}

/* ------------------------------------------------------------------ *
 * Centring (harness/centering.ts lists the buttons, we take the picture)
 * ------------------------------------------------------------------ */

async function takeCentringShot(cdp, shot, centring) {
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  const image = decodePng(Buffer.from(data, "base64"));
  const scale = image.width / (await cdp.evaluate("innerWidth"));
  centring.screens.push(`${shot.where}: ${shot.buttons.map((b) => b.label).join(" · ") || "(none)"}`);
  for (const button of shot.buttons) {
    const off = offCentre(measureButton(image, button, scale), button.axes);
    centring.buttons += 1;
    if (button.label === "centring self-test") {
      if (off) centring.selfTestCaught = true;
      continue;
    }
    if (off) centring.findings.push({ where: shot.where, label: button.label, off });
  }
  await cdp.evaluate(`window.__CENTERING_ACK__ = ${Number(shot.id)}`);
}

function finishCentring(report, centring) {
  const seen = new Set();
  for (const finding of centring.findings) {
    const key = `${finding.label}|${finding.off}`;
    if (seen.has(key)) continue;
    seen.add(key);
    report.errors.push({
      route: finding.where,
      element: finding.label,
      kind: "off-center",
      message: `strokes sit ${finding.off} from the button's centre (tolerance 1.5px)`,
      stack: null,
      stubsInFlight: [],
      fatal: false,
    });
  }
  if (!centring.selfTestCaught) {
    report.errors.push({ route: "self-test", element: null, kind: "centering-setup", message: "a button drawn 4px off was not caught: the check is looking at nothing", stack: null, stubsInFlight: [], fatal: false });
  }
  report.notes.push(`${centring.buttons} buttons measured`, ...centring.screens.map((line) => `  ${line}`));
  report.ok = report.errors.length === 0;
}

/* ------------------------------------------------------------------ *
 * Startup budget
 * ------------------------------------------------------------------ */

/**
 * How many backend commands the app issues in its first seconds, gated by
 * `startupGate` (harness/smoke-gate.mjs). Counted on the production build, not
 * the dev server: React's StrictMode runs every mount effect twice in dev, which
 * would count 52 where the shipped app issues 29. The build takes seconds.
 *
 * The window starts at navigation and ends STARTUP_WINDOW_MS after the shelf is
 * on screen, so a slow runner gets the same count as a fast one.
 */
async function runStartupBudget() {
  const dist = join(root, "dist", "harness-startup");
  console.log("· building the harness (production) for the startup budget …");
  const build = spawnSync("npx", ["vite", "build", "--config", "vite.config.harness.ts", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], {
    cwd: root, stdio: ["ignore", "inherit", "inherit"],
  });
  if (build.status !== 0) throw new Error("harness production build failed");

  const server = createServer((req, res) => {
    let file = join(dist, decodeURIComponent((req.url ?? "/").split("?")[0]));
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, "index.html");
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
    res.setHeader("Content-Type", type[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream");
    createReadStream(file).pipe(res);
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { cdp, close } = await launchChrome(LAYOUTS[0]);
  try {
    // Foreground: a hidden tab clamps timers, which would delay deferred startup work.
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
    const until = Date.now() + 30_000;
    let shelf = false;
    while (!shelf && Date.now() < until) {
      await sleep(100);
      shelf = await cdp.evaluate("!!document.querySelector('[data-book-cover]')").catch(() => false);
    }
    if (!shelf) throw new Error("startup budget: the shelf never appeared");
    await sleep(STARTUP_WINDOW_MS);
    const calls = JSON.parse(await cdp.evaluate("JSON.stringify(window.__HARNESS__.calls.map((c) => ({ command: c.command, at: c.at })))"));
    const result = startupGate(calls);
    const tally = Object.entries(result.tally).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(", ");
    console.log(`  startup commands ${result.count} (budget ${result.budget}): ${tally}`);
    return result;
  } finally {
    await close();
    server.close();
  }
}

/** Resolve on the named event, or after `timeoutMs` regardless. Never rejects. */
function once(emitter, event, timeoutMs) {
  return new Promise((res) => {
    const timer = setTimeout(res, timeoutMs);
    emitter.once(event, () => {
      clearTimeout(timer);
      res();
    });
  });
}

/* ------------------------------------------------------------------ *
 * Reporting
 * ------------------------------------------------------------------ */

function summarize(report) {
  console.log("");
  console.log(
    `  routes visited   ${report.visited.length}` +
      (report.visited.length ? `  (${report.visited.join(", ")})` : ""),
  );
  console.log(`  actions          ${report.actions}`);
  console.log(`  skipped          ${report.skipped.length}  (destructive controls)`);
  console.log(`  unstubbed cmds   ${report.unstubbedAll.length}  (harness gap, not app bugs)`);
  console.log(`  restarts         ${report.restarts}`);
  console.log(`  reader painted   ${report.readerRendered}`);
  if (report.readerEvidence) console.log(`  reader evidence  ${JSON.stringify(report.readerEvidence)}`);
  const gaps = report.coverageGaps ?? [];
  if (gaps.length) {
    console.log("  backend behavior NOT COVERED for these default-stubbed route/command pairs:");
    const pairs = new Set(gaps.map((gap) => `${gap.route} :: ${gap.command}`));
    for (const pair of pairs) console.log(`    - ${pair}`);
  }
  console.log(`  duration         ${(report.durationMs / 1000).toFixed(1)}s`);
  console.log(`  errors           ${report.errors.length}`);

  for (const note of report.notes) console.log(`  note: ${note}`);

  for (const error of report.errors) {
    console.log("");
    console.log(`  ✗ [${error.kind}]${error.fatal ? " FATAL" : ""} ${error.message}`);
    console.log(`      route: ${error.route ?? "?"}   element: ${error.element ?? "?"}`);
    if (error.stubsInFlight?.length) {
      // The harness's own advice: a `{}` where the real backend returns a
      // populated struct is a harness gap, and it looks exactly like an app bug.
      console.log(`      stubs in flight: ${error.stubsInFlight.join(", ")}`);
      console.log(`      ^ suspect the harness first — add a fixture, see harness/README.md`);
    }
    if (error.stack) {
      console.log(
        error.stack
          .split("\n")
          .slice(0, 6)
          .map((l) => `      ${l}`)
          .join("\n"),
      );
    }
  }
  console.log("");
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

const keep = process.argv.includes("--keep");
// `--layout=narrow` while debugging one surface: a full pass is three minutes,
// and half of it is spent re-proving the layout that already works. CI passes
// no flag and still runs both.
const only = process.argv.find((arg) => arg.startsWith("--layout="))?.slice("--layout=".length);
const layouts = only ? LAYOUTS.filter((l) => l.name === only) : LAYOUTS;
if (!layouts.length) {
  console.error(`unknown layout "${only}" — expected one of ${LAYOUTS.map((l) => l.name).join(", ")}`);
  process.exit(2);
}
let harness = null;
let exitCode = 0;

try {
  mkdirSync(dirname(reportPath(LAYOUTS[0])), { recursive: true });
  if (!process.argv.includes("--reader-only") && !process.argv.includes("--settings-only") && !process.argv.includes("--contrast-only") && !process.argv.includes("--centering-only") && !only) {
    const startup = await runStartupBudget();
    if (startup.ok) {
      console.log("✓ startup budget PASSED\n");
    } else {
      console.error(
        `\n✗ startup budget FAILED — ${startup.count} backend commands in the first seconds, budget ${startup.budget}.\n` +
          "  Startup may only get cheaper. If the new call is needed, remove another; see STARTUP_CALL_BUDGET in harness/smoke-gate.mjs.\n",
      );
      exitCode = 1;
    }
  }
  harness = await ensureHarness();

  // Sequential, not parallel: two Chromes sweeping one dev server would race
  // for it, and the sweep's own timing budgets are tuned for an idle machine.
  for (const layout of layouts) {
    // The hint check is the desktop dialog's: on a phone a hint may wrap.
    // Contrast is the desktop reader's: one run per reading theme, both app sheets in each.
    const modes = process.argv.includes("--reader-only")
      ? ["reader"]
      : process.argv.includes("--settings-only")
        ? ["settings"]
        : process.argv.includes("--contrast-only")
          ? (layout.wantsNarrow ? [] : CONTRAST_RUNS)
          : process.argv.includes("--centering-only")
            ? ["centering"]
            : layout.wantsNarrow
              ? ["sweep", "reader", "centering"]
              : ["sweep", "reader", "settings", "centering", ...CONTRAST_RUNS];
    for (const run of modes) {
      const [mode, theme] = run.split(":");
      const report = await runSweep(layout, mode, theme === "app"
        ? { path: "/", query: "&surface=app" }
        : theme
          ? { path: `/reader/${CONTRAST_BOOK}`, query: `&readertheme=${theme}` }
          : undefined);
      summarize(report);

      const path = reportPath(layout, theme ? `${mode}-${theme}` : mode);
      writeFileSync(path, JSON.stringify(report, null, 2));
      console.log(`· full ${layout.name} report written to ${path.replace(`${root}/`, "")}`);

      const { failures, warnings } = gate(report);
      if (warnings.length) {
        console.log(`· ${warnings.length} non-failing console diagnostic(s) recorded`);
      }
      if (failures.length) {
        console.error(`\n✗ ${layout.name} FAILED — ${failures.length} error(s) that must not merge`);
        exitCode = 1;
      } else if (!report.visited.length) {
        // A sweep that reached nothing is green for the wrong reason.
        console.error(`\n✗ ${layout.name} FAILED — the sweep visited no routes at all`);
        exitCode = 1;
      } else {
        console.log(`✓ ${layout.name} ${{ sweep: "browser exception check", reader: "foreground reader layout", settings: "settings hints fit (zh + en)", contrast: theme === "app" ? "text contrast, whole app (light + dark)" : `text contrast, ${theme} reading theme (light + dark app)`, centering: "buttons visually centred" }[mode]} PASSED`);
        if (report.coverageGaps?.length) console.log("  Coverage remains INCOMPLETE; unmodeled backend operations above are not accepted as tested.");
      }
      console.log("");
    }
  }

  // Both layouts ran, so say so once — a single "PASSED" above could otherwise
  // be read as the whole gate having passed.
  if (!exitCode) console.log(`✓ browser exception and foreground reader checks PASSED (${layouts.map((l) => l.name).join(" + ")}); see reports for untested backend/native behavior`);
} catch (error) {
  console.error(`\n✗ smoke driver failed: ${error instanceof Error ? error.message : error}`);
  exitCode = 1;
} finally {
  if (harness && !keep) stopHarness(harness);
  else if (harness) console.log(`· harness left running on ${ORIGIN} (--keep)`);
}

process.exit(exitCode);
