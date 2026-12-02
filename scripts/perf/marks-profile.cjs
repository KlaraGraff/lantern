// CPU profile of one "lookup saved" refresh with word-mark rules on the largest section.
// usage: node marks-profile.cjs <dist-dir> <book.epub> <scenario>   (Chromium only)
const { chromium, ENGINE, serve, sleep, READING_BOOK, openReadingBook, gotoLargestSection } = require("./lib.cjs");
const { MARK_SCENARIOS, applyMarkScenario } = require("./fixtures.cjs");
const path = require("path");

const [dist, epub, scenarioName] = process.argv.slice(2);
const SCENARIO = MARK_SCENARIOS[scenarioName];
if (!SCENARIO) throw new Error(`unknown scenario ${scenarioName}; expected one of ${Object.keys(MARK_SCENARIOS).join(", ")}`);

(async () => {
  if (ENGINE !== "chromium") { console.log("skipped: the CPU profile uses the Chromium DevTools protocol"); process.exit(0); }
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(() => { globalThis.__PERF_OVERRIDES__ = {}; });
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1200);
  await openReadingBook(page);
  await gotoLargestSection(page);
  const info = await page.evaluate(applyMarkScenario, { ...SCENARIO, bookId: READING_BOOK });
  await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    const { doc } = v.renderer.getContents()[0];
    // counters
    globalThis.__COUNT__ = { segmenters: 0, getCFI: 0, treeWalkers: 0, normalize: 0, resolveCFI: 0, addAnnotation: 0 };
    const frameWin = doc.defaultView;
    for (const w of [window, frameWin]) {
      const Orig = w.Intl.Segmenter;
      w.Intl.Segmenter = function (...a) { globalThis.__COUNT__.segmenters++; return new Orig(...a); };
    }
    const g = v.getCFI.bind(v); v.getCFI = (...a) => { globalThis.__COUNT__.getCFI++; return g(...a); };
    const rc = v.resolveCFI.bind(v); v.resolveCFI = (...a) => { globalThis.__COUNT__.resolveCFI++; return rc(...a); };
    const aa = v.addAnnotation.bind(v); v.addAnnotation = (...a) => { globalThis.__COUNT__.addAnnotation++; return aa(...a); };
    const tw = doc.createTreeWalker.bind(doc); doc.createTreeWalker = (...a) => { globalThis.__COUNT__.treeWalkers++; return tw(...a); };
    const nz = frameWin.Node.prototype.normalize; frameWin.Node.prototype.normalize = function () { globalThis.__COUNT__.normalize++; return nz.call(this); };
  });
  console.log("setup", JSON.stringify(info));
  const fire = async (name, profile) => {
    const client = await page.context().newCDPSession(page);
    if (profile) { await client.send("Profiler.enable"); await client.send("Profiler.setSamplingInterval", { interval: 500 }); await client.send("Profiler.start"); }
    const r = await page.evaluate(async ({ name, bookId }) => {
      for (const k of Object.keys(globalThis.__COUNT__)) globalThis.__COUNT__[k] = 0;
      const t0 = performance.now();
      window.dispatchEvent(name === "focus" ? new Event("focus") : new CustomEvent(name, { detail: { bookId } }));
      // wait until the main thread has been quiet for 600ms
      let last = performance.now(), quietSince = performance.now(), worst = 0;
      await new Promise((resolve) => { const tick = () => { const now = performance.now(); const gap = now - last; last = now; if (gap > 60) { quietSince = now; worst = Math.max(worst, gap); } if (now - quietSince > 600) resolve(); else setTimeout(tick, 10); }; setTimeout(tick, 10); });
      return { totalMs: Math.round(quietSince - t0), worstBlockMs: Math.round(worst), counts: { ...globalThis.__COUNT__ } };
    }, { name, bookId: READING_BOOK });
    let top = null;
    if (profile) {
      const { profile: p } = await client.send("Profiler.stop");
      const self = new Map(); const dt = p.timeDeltas; const byId = new Map(p.nodes.map((n) => [n.id, n]));
      for (let i = 0; i < p.samples.length; i++) { const n = byId.get(p.samples[i]); const key = `${n.callFrame.functionName || "(anonymous)"} @${path.basename(n.callFrame.url || "native")}:${n.callFrame.lineNumber}`; self.set(key, (self.get(key) || 0) + (dt[i] || 0)); }
      top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 22).map(([k, v]) => `${String(Math.round(v / 1000)).padStart(6)}ms  ${k}`);
    }
    await client.detach();
    return { r, top };
  };
  await fire("word-forms-changed", false); await sleep(500);
  await fire("vocab-changed", false); await sleep(500);
  for (const name of ["lookup-record-changed", "lookup-record-changed", "focus"]) {
    const { r, top } = await fire(name, true);
    console.log(`\n== ${name}: total=${r.totalMs}ms worstBlock=${r.worstBlockMs}ms counts=${JSON.stringify(r.counts)}`);
    console.log(top.join("\n"));
    await sleep(500);
  }
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
