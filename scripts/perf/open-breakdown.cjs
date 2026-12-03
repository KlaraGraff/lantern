// Perf probe: where the time from "click a book" to "readable" goes.
// usage: node open-breakdown.cjs <dist-dir> <book.epub> [runs]
// Prints, per run, the click-relative time of every backend command the open
// issues, every script fetched after the click, and the reader's own
// `reader.open.*` milestones; then the median of each milestone across runs.
const { chromium, serve, sleep, READING_BOOK, blockRecorderInit } = require("./lib.cjs");
const { startAtInit } = require("./fixtures.cjs");

const [dist, epub, runsArg] = process.argv.slice(2);
const RUNS = Number(runsArg || 1);

const diagLines = (c) => (c.command === "log_webview_warning" && c.args.scope === "reader.diag"
  ? String(c.args.message).split("\n").filter((l) => /^[a-z][\w.-]*( \||$| @\d+ms$)/i.test(l)) : []);

async function once(base) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(startAtInit, { bookId: READING_BOOK, cfi: null });
  await page.addInitScript(blockRecorderInit);
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]", { timeout: 20000 });
  await sleep(3500);
  const n0 = await page.evaluate(() => window.__HARNESS__.calls.length);
  const tClick = await page.evaluate(() => performance.now());
  const wall = Date.now();
  await page.click(`[data-book-cover="${READING_BOOK}"]`);
  for (let i = 0; i < 600; i++) {
    await sleep(25);
    const done = await page.evaluate(() => window.__HARNESS__.calls.some((c) => c.command === "log_webview_warning" && /(^|\n)reader\.open\.(ready|failed)/.test(String(c.args.message))));
    if (done) break;
  }
  await sleep(3000);
  const out = await page.evaluate(({ n0, tClick }) => ({
    calls: window.__HARNESS__.calls.slice(n0).map((c) => ({ command: c.command, at: c.at, args: c.command === "log_webview_warning" ? c.args : undefined })),
    scripts: performance.getEntriesByType("resource").filter((r) => r.startTime >= tClick && /\.(m?js|css)$/.test(r.name))
      .map((r) => ({ name: r.name.split("/").pop(), start: Math.round(r.startTime - tClick), end: Math.round(r.responseEnd - tClick) })),
    tClick,
  }), { n0, tClick });
  await browser.close();
  const rows = [];
  const milestones = {};
  let diagCalls = 0, other = 0;
  for (const c of out.calls) {
    const at = c.at - wall;
    if (c.command === "log_webview_warning") {
      diagCalls++;
      for (const l of diagLines(c)) {
        // A line that waited in a batch carries its own page time (`@<ms>ms`).
        const own = /@(\d+)ms$/.exec(l);
        const at = own ? Number(own[1]) - out.tClick : c.at - wall;
        rows.push([Math.round(at), "diag", l.slice(0, 70)]);
        const key = l.split(/ \|| @\d+ms$/)[0];
        if (key.startsWith("reader.open.") && !(key in milestones)) milestones[key] = Math.round(at);
      }
    } else {
      other++;
      rows.push([at, "call", c.command]);
      if (!(`call:${c.command}` in milestones)) milestones[`call:${c.command}`] = at;
    }
  }
  return { rows, milestones, scripts: out.scripts, diagCalls, other };
}

(async () => {
  const { server, base } = await serve(dist, epub);
  const all = [];
  for (let r = 0; r < RUNS; r++) {
    const res = await once(base);
    all.push(res);
    console.log(`\n== run ${r + 1}: ${res.other} commands + ${res.diagCalls} diagnostic calls until 3s after ready`);
    for (const s of res.scripts) console.log(`  script ${String(s.start).padStart(5)}–${String(s.end).padStart(5)}ms ${s.name}`);
    for (const [at, kind, what] of res.rows.sort((a, b) => a[0] - b[0])) if (at < 2000) console.log(`  +${String(at).padStart(5)}ms ${kind} ${what}`);
  }
  const keys = [...new Set(all.flatMap((r) => Object.keys(r.milestones)))];
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  console.log(`\n== medians over ${RUNS} run(s), ms after click`);
  const rows = keys.map((k) => [k, med(all.map((r) => r.milestones[k]).filter((v) => v !== undefined))]).sort((a, b) => a[1] - b[1]);
  for (const [k, v] of rows) console.log(`  ${String(v).padStart(5)}  ${k}`);
  console.log(`commands: ${med(all.map((r) => r.other))}, diagnostic calls: ${med(all.map((r) => r.diagCalls))}`);
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
