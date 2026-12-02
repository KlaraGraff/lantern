// Decoration stress probe: what one lookup / one focus / one chapter load costs
// once a book has accumulated vocab and word-mark rules.
// usage: node marks.cjs <dist-dir> <book.epub> <scenario> [lookups]
// <scenario> is a key of MARK_SCENARIOS in fixtures.cjs. The probe works on the
// book's largest section.
const { chromium, serve, sleep, READING_BOOK, openReadingBook, gotoLargestSection, blockRecorderInit } = require("./lib.cjs");
const { MARK_SCENARIOS, applyMarkScenario } = require("./fixtures.cjs");

const [dist, epub, scenarioName, lookupsArg] = process.argv.slice(2);
const SCENARIO = MARK_SCENARIOS[scenarioName];
if (!SCENARIO) throw new Error(`unknown scenario ${scenarioName}; expected one of ${Object.keys(MARK_SCENARIOS).join(", ")}`);
const LOOKUPS = Number(lookupsArg || 3);
(async () => {
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(blockRecorderInit);
  await page.addInitScript(() => {
    globalThis.__PERF_OVERRIDES__ = {};
    // Run `fn`, then watch the main thread for `ms`: long tasks, worst frame gap, IPC.
    globalThis.__measure__ = async (fn, ms) => {
      const calls0 = window.__HARNESS__.calls.length;
      globalThis.__LONG__.length = 0;
      let worstGap = 0, last = performance.now(), running = true;
      const tick = () => { const now = performance.now(); worstGap = Math.max(worstGap, now - last); last = now; if (running) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      const t0 = performance.now();
      await fn();
      await new Promise((r) => setTimeout(r, ms));
      running = false;
      // A stall is stamped with the last moment the timer ran, which is just before t0
      // when the work starts in the same task as `fn`. Keep every stall that ends after t0.
      const long = globalThis.__LONG__.filter((l) => l.start + l.dur > t0);
      const tally = {};
      for (const c of window.__HARNESS__.calls.slice(calls0)) if (c.command !== "log_webview_warning") tally[c.command] = (tally[c.command] || 0) + 1;
      return {
        blockedMs: Math.round(long.reduce((s, l) => s + l.dur, 0)),
        longTasks: long.map((l) => Math.round(l.dur)),
        settledAfterMs: long.length ? Math.round(Math.max(...long.map((l) => l.start + l.dur)) - t0) : 0,
        worstFrameGapMs: Math.round(worstGap),
        ipc: Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(", "),
      };
    };
  });

  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]", { timeout: 20000 });
  await sleep(1500);
  await openReadingBook(page);
  await gotoLargestSection(page, 2500);

  const info = await page.evaluate(applyMarkScenario, { ...SCENARIO, bookId: READING_BOOK });
  console.log("setup:", JSON.stringify({ scenario: scenarioName, ...info }));

  const fire = (name) => page.evaluate(({ name, bookId }) => globalThis.__measure__(async () => {
    window.dispatchEvent(name === "focus" ? new Event("focus") : new CustomEvent(name, { detail: { bookId } }));
  }, 2500), { name, bookId: READING_BOOK });
  const show = (label, r) => console.log(`${label}: blocked=${r.blockedMs}ms long=[${r.longTasks}] settled@${r.settledAfterMs}ms worstFrameGap=${r.worstFrameGapMs}ms :: ${r.ipc}`);

  show("first apply (word-forms-changed: load rules + mark)", await fire("word-forms-changed"));
  show("first apply (vocab-changed: load vocab + glosses)", await fire("vocab-changed"));
  for (let i = 0; i < LOOKUPS; i++) show(`one lookup saved (lookup-record-changed) #${i + 1}`, await fire("lookup-record-changed"));
  for (let i = 0; i < 2; i++) show(`window focus #${i + 1}`, await fire("focus"));
  const marks = await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    const { doc } = v.renderer.getContents()[0];
    return { wordMarks: doc.querySelectorAll("[data-lantern-mark]").length, glossRoots: doc.querySelectorAll("[data-passive-vocab-root]").length, pages: v.renderer.pages };
  });
  console.log("decorations in section:", JSON.stringify(marks));

  // page turns with decorations on
  const turn = () => page.evaluate(() => globalThis.__measure__(async () => {
    const v = document.querySelector("foliate-view");
    await new Promise((resolve) => { v.addEventListener("relocate", resolve, { once: true }); v.next(); });
  }, 900));
  for (let i = 0; i < 4; i++) show(`page turn #${i + 1}`, await turn());
  // jump to the next section = a chapter load with every decoration pass
  const cross = await page.evaluate((next) => globalThis.__measure__(async () => {
    const v = document.querySelector("foliate-view");
    await v.goTo(next);
  }, 3000), info.sectionIndex + 1);
  show("chapter load (goTo next section)", cross);
  await browser.close();
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
