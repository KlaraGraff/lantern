// Decoration stress probe: what one lookup / one focus / one page turn / one
// chapter load costs once a book has accumulated vocab and word-mark rules.
// usage: node marks.cjs <dist-dir> <book.epub> <scenario> [lookups]
// <scenario> is a key of MARK_SCENARIOS in fixtures.cjs. The probe works on the
// book's largest section.
//
// Besides time, every measured step counts things that do not jitter: backend
// commands, `Range` objects created, and layouts. Layouts come from Chromium's
// LayoutCount over CDP; on WebKit (PERF_BROWSER=webkit) they are forced layouts,
// counted as a geometry read that happens while DOM changes are still pending,
// and the first few call sites of the new-word lookup are printed.
// budgets.mjs holds the limits on the counts.
// PROFILE=1 (Chromium) prints a CPU profile of the new-word lookup and the chapter load.
const { chromium, ENGINE, serve, sleep, READING_BOOK, openReadingBook, gotoLargestSection, blockRecorderInit } = require("./lib.cjs");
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
  // Forced-layout counter for engines without CDP; runs in every frame, so the
  // section documents count too.
  if (ENGINE !== "chromium") await page.addInitScript(forcedLayoutInit);
  await page.addInitScript(() => {
    globalThis.__PERF_OVERRIDES__ = {};
    // Run `fn`, then watch the main thread for `ms`: long tasks, worst frame gap, IPC.
    globalThis.__measure__ = async (fn, ms) => {
      const calls0 = window.__HARNESS__.calls.length;
      // Ranges created during the operation, in the page and every section document.
      let ranges = 0;
      const views = [window, ...(document.querySelector("foliate-view")?.renderer?.getContents?.() ?? []).map((c) => c.doc?.defaultView).filter(Boolean)];
      const restore = views.map((w) => {
        const orig = w.Document.prototype.createRange;
        w.Document.prototype.createRange = function () { ranges++; return orig.call(this); };
        return () => { w.Document.prototype.createRange = orig; };
      });
      globalThis.__LONG__.length = 0;
      let worstGap = 0, last = performance.now(), running = true;
      const tick = () => { const now = performance.now(); worstGap = Math.max(worstGap, now - last); last = now; if (running) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      const t0 = performance.now();
      await fn();
      await new Promise((r) => setTimeout(r, ms));
      running = false;
      restore.forEach((undo) => undo());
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
        ranges,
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

  const BOOK = READING_BOOK;
  const fire = (name) => page.evaluate(({ name, bookId }) => globalThis.__measure__(async () => {
    window.dispatchEvent(name === "focus" ? new Event("focus") : new CustomEvent(name, { detail: { bookId } }));
  }, 2500), { name, bookId: READING_BOOK });
  // A real lookup with "mark matching words" on sends two notifications, each
  // naming the word: the record (and any vocabulary row it filed), then the rule.
  // A: a word that is already a rule, so nothing changes.
  const lookupA = () => page.evaluate((bookId) => globalThis.__measure__(async () => {
    const { sameWord, sameCfi } = globalThis.__PROBE__;
    window.dispatchEvent(new CustomEvent("lookup-record-changed", { detail: { bookId, cfi: sameCfi, word: sameWord } }));
    await new Promise((r) => setTimeout(r, 5));
    window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: sameWord } }));
  }, 2500), BOOK);
  // B: a word on the first screen that was not saved becomes a watchlist word.
  const lookupB = () => page.evaluate((bookId) => globalThis.__measure__(async () => {
    const probe = globalThis.__PROBE__;
    if (!probe.fresh) return;
    probe.vocab.push({ ...probe.mk(`fresh-${probe.vocab.length}`, probe.fresh.word, probe.fresh.cfi, "new"), list_status: "watchlist" });
    window.dispatchEvent(new CustomEvent("lookup-record-changed", { detail: { bookId, cfi: probe.fresh.cfi, word: probe.fresh.word } }));
  }, 2500), BOOK);

  const cdp = ENGINE === "chromium" ? await page.context().newCDPSession(page) : null;
  if (cdp) await cdp.send("Performance.enable");
  const layouts = async () => (cdp
    ? (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount").value
    : (await Promise.all(page.frames().map((f) => f.evaluate(() => window.__fl || 0).catch(() => 0)))).reduce((a, b) => a + b, 0));
  const counted = async (run) => { const l0 = await layouts(); const r = await run(); r.layouts = (await layouts()) - l0; return r; };
  const show = (label, r) => console.log(`${label}: blocked=${r.blockedMs}ms long=[${r.longTasks}] settled@${r.settledAfterMs}ms worstFrameGap=${r.worstFrameGapMs}ms ranges=${r.ranges} layouts=${r.layouts ?? "?"} :: ${r.ipc}`);
  const profiled = async (label, run) => {
    if (!process.env.PROFILE || !cdp) return run();
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
    await cdp.send("Profiler.start");
    const r = await run();
    const { profile } = await cdp.send("Profiler.stop");
    console.log(profileSummary(label, profile));
    return r;
  };

  show("first apply (word-forms-changed: load rules + mark)", await fire("word-forms-changed"));
  show("first apply (vocab-changed: load vocab + glosses)", await fire("vocab-changed"));
  for (let i = 0; i < LOOKUPS; i++) show(`one lookup saved (lookup-record-changed) #${i + 1}`, await fire("lookup-record-changed"));
  for (let i = 0; i < LOOKUPS; i++) show(`lookup A, word unchanged #${i + 1}`, await counted(lookupA));
  for (const f of page.frames()) await f.evaluate(() => { window.__flS = []; }).catch(() => {});
  show("lookup B, new word on screen", await counted(() => profiled("lookup B", lookupB)));
  if (!cdp) {
    for (const f of page.frames()) {
      const sites = await f.evaluate(() => window.__flS || []).catch(() => []);
      sites.slice(0, 6).forEach((x, i) => console.log(`  forced layout ${i + 1} of ${sites.length}: ${x}`));
    }
  }
  for (let i = 0; i < 2; i++) show(`window focus #${i + 1}`, await counted(() => fire("focus")));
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
  for (let i = 0; i < 4; i++) show(`page turn #${i + 1}`, await counted(turn));
  // jump to the next section = a chapter load with every decoration pass
  const cross = await profiled("chapter load", () => page.evaluate((next) => globalThis.__measure__(async () => {
    const v = document.querySelector("foliate-view");
    await v.goTo(next);
  }, 3000), info.sectionIndex + 1));
  show("chapter load (goTo next section)", cross);
  await browser.close();
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });

// Page init script (every frame): count geometry reads made while DOM changes are
// still unobserved, i.e. reads that force a layout; keep their call sites.
function forcedLayoutInit() {
  if (window.__flInstalled) return;
  window.__flInstalled = true;
  window.__fl = 0;
  const mo = new MutationObserver(() => {});
  let on = false;
  const start = () => {
    if (on || !document.documentElement) return;
    on = true;
    mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  };
  start();
  document.addEventListener("readystatechange", start);
  new MutationObserver(start).observe(document, { childList: true });
  const wrap = (proto, name) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function (...args) {
      start();
      if (mo.takeRecords().length) {
        window.__fl++;
        (window.__flS = window.__flS || []).push(`${name} <- ${String(new Error().stack).split("\n").slice(1, 5).map((l) => l.trim().slice(0, 90)).join(" | ")}`);
      }
      return orig.apply(this, args);
    };
  };
  for (const n of ["getBoundingClientRect", "getClientRects"]) { wrap(Element.prototype, n); wrap(Range.prototype, n); }
}

// Self and total time per function from a CDP CPU profile, top 30 each.
function profileSummary(label, profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const self = new Map();
  const total = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = profile.timeDeltas[i] || 0;
    const seen = new Set();
    let first = true;
    for (let id = profile.samples[i]; id; id = parent.get(id)) {
      const f = byId.get(id).callFrame;
      const key = `${f.functionName || "(anon)"} @${require("path").basename(f.url || "native")}:${f.lineNumber}:${f.columnNumber}`;
      if (first) { self.set(key, (self.get(key) || 0) + dt); first = false; }
      if (!seen.has(key)) { seen.add(key); total.set(key, (total.get(key) || 0) + dt); }
    }
  }
  const fmt = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => `  ${String(Math.round(v / 1000)).padStart(5)}ms ${k}`).join("\n");
  return `--- profile ${label} self:\n${fmt(self)}\n--- total:\n${fmt(total)}`;
}
