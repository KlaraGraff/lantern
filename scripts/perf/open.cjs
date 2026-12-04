// Perf probe: real frontend (production build of the harness) + mocked backend.
// usage: node open.cjs <dist-dir> <book.epub> [cfi|-] [turns] [aids]
//
// aids (which reading aids are on, scripts/perf/budgets.mjs counts each one's
// commands apart from the base):
//   default  the product defaults, nothing overridden (the harness's caches are
//            empty, as on a first read)
//   off      every reading aid switched off (OPEN_FEATURES' settings = "false")
//   cached   the defaults, with the AI aids' caches already full: the cache read
//            and the fill both answer with the same made-up glosses taken from
//            the chapter's own text. Reports how often the chapter's gloss layers
//            were installed; not a budget.
const { chromium, serve, sleep, READING_BOOK, blockRecorderInit } = require("./lib.cjs");
const { startAtInit } = require("./fixtures.cjs");

const [dist, epub, cfiArg, turnsArg, aidsArg] = process.argv.slice(2);
const CFI = cfiArg && cfiArg !== "-" ? cfiArg : null;
const TURNS = Number(turnsArg || 30);
const AIDS = aidsArg || "default";
// The never-opened book the first-open card shows for (harness fixture).
const UNREAD_BOOK = "book-pdf-unread";
// Settings that switch each reading aid off; keep in step with OPEN_FEATURES
// in budgets.mjs.
const AID_SETTINGS = ["auto_analysis_enabled_pregloss", "auto_analysis_enabled_sentence_gloss", "auto_analysis_enabled_weave", "book_open_card_enabled", "passive_vocab_enabled"];

// Init script: switch the aids off by answering "false" for their settings.
function aidsOffInit(keys) {
  const off = (values) => ({ ...values, ...Object.fromEntries(keys.map((k) => [k, "false"])) });
  globalThis.__PERF_OVERRIDES__ = Object.assign(globalThis.__PERF_OVERRIDES__ || {}, {
    get_all_settings: (a, standard) => off(standard()),
    get_setting: (a, standard) => (keys.includes(a.key) ? "false" : standard()),
  });
}

// Init script: full caches for pregloss and sentence translations, made from the
// loaded section's own text (so they can be placed), the same content on every
// call; and a counter of gloss-layer installs in every section document.
function cachedAidsInit() {
  const made = new Map();
  const docOf = (index) => {
    const view = document.querySelector("foliate-view");
    const content = (view?.renderer?.getContents?.() ?? []).find((c) => c.index === index);
    return content?.doc ?? null;
  };
  const make = (index) => {
    if (made.has(index)) return made.get(index);
    const doc = docOf(index);
    if (!doc) return { pregloss: [], sentences: [] };
    const text = doc.body?.textContent ?? "";
    const words = [...new Set(text.match(/\b[a-z]{9,}\b/g) ?? [])].slice(0, 8);
    const pregloss = words.map((w) => ({ quote: w, lemma: w, kind: "new_word", level: "C1", gloss: "测试", key: false }));
    const sentences = (text.match(/[A-Z][^.!?]{40,160}[.!?]/g) ?? []).slice(0, 3)
      .map((sentence, i) => ({ key: `perf-${index}-${i}`, sentence, translation: "测试译文", level: "B2", reason: "syntax" }));
    const value = { pregloss, sentences };
    made.set(index, value);
    return value;
  };
  globalThis.__PERF_OVERRIDES__ = Object.assign(globalThis.__PERF_OVERRIDES__ || {}, {
    pregloss_visible: (a) => make(a.sectionIndex).pregloss.map((x) => ({ ...x })),
    pregloss_section: (a) => make(a.sectionIndex).pregloss.map((x) => ({ ...x })),
    sentence_gloss_visible: (a) => make(a.sectionIndex).sentences.map((x) => ({ ...x })),
    sentence_gloss_section: (a) => make(a.sectionIndex).sentences.map((x) => ({ ...x })),
  });
  globalThis.__GLOSS_INSTALLS__ = { installs: 0, reinstalls: 0 };
  const gloss = (n) => n.nodeType === 1 && ((n.className && String(n.className).startsWith("lantern-passive-vocab")) || n.hasAttribute?.("data-sentence-gloss"));
  const watch = (doc) => new MutationObserver((records) => {
    const added = records.some((r) => [...r.addedNodes].some(gloss));
    const removed = records.some((r) => [...r.removedNodes].some(gloss));
    if (added) globalThis.__GLOSS_INSTALLS__.installs += 1;
    if (added && removed) globalThis.__GLOSS_INSTALLS__.reinstalls += 1;
  }).observe(doc, { childList: true, subtree: true });
  new MutationObserver(() => {
    const view = document.querySelector("foliate-view");
    if (!view || view.__perfWatched) return;
    view.__perfWatched = true;
    view.addEventListener("load", (e) => watch(e.detail.doc));
  }).observe(document, { childList: true, subtree: true });
}


(async () => {
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(startAtInit, { bookId: READING_BOOK, cfi: CFI });
  await page.addInitScript(blockRecorderInit);
  if (AIDS === "off") await page.addInitScript(aidsOffInit, AID_SETTINGS);
  if (AIDS === "cached") await page.addInitScript(cachedAidsInit);
  console.log(`aids: ${AIDS}`);

  const calls = async (from) => page.evaluate((from) => {
    const all = window.__HARNESS__.calls;
    // A diagnostic call can carry a batch of lines; give each line its own entry (same time).
    return all.slice(from).flatMap((c) => c.command !== "log_webview_warning" ? [{ c: c.command, at: c.at }]
      : String(c.args.message).split("\n").filter((m) => /^[a-z][\w.-]*( \||$| @\d+ms$)/i.test(m)).map((m, i) => ({ c: c.command, at: c.at, m: m.slice(0, 80), first: i === 0 })));
  }, from);
  const callCount = () => page.evaluate(() => window.__HARNESS__.calls.length);
  const tally = (list) => {
    const m = {};
    for (const c of list) m[c.c] = (m[c.c] || 0) + 1;
    return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(", ");
  };

  // ---- A. cold start to shelf
  const t0 = Date.now();
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]", { timeout: 20000 });
  const shelfMs = Date.now() - t0;
  await sleep(2500);
  const home = (await calls(0)).filter((c) => c.m === undefined || c.first);
  console.log(`\n== HOME: shelf visible ${shelfMs}ms after navigation; ${home.length} IPC calls in first ~3s`);
  console.log(tally(home));
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType("navigation")[0];
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    return { domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), fcp: fcp ? Math.round(fcp.startTime) : null, long: globalThis.__LONG__.map((l) => ({ start: Math.round(l.start), dur: Math.round(l.dur) })) };
  });
  console.log("nav timing:", JSON.stringify(nav));

  // ---- A2. the first-open card: a click on a never-opened book shows it instead
  // of the reader (BookOpenGateProvider). Its commands are counted on their own;
  // with the card off the click would open the reader, so it is not clicked.
  let n0 = await callCount();
  if (AIDS !== "off") {
    await page.click(`[data-book-cover="${UNREAD_BOOK}"]`);
    await sleep(3000);
    const card = (await calls(n0)).filter((c) => c.c !== "log_webview_warning");
    const shown = await page.evaluate(() => !document.querySelector("foliate-view") && !location.pathname.includes("reader"));
    console.log(`\n== FIRST-OPEN CARD: ${shown ? "shown" : "not shown"}, ${card.length} IPC calls until 3s after the click`);
    console.log("card calls:", tally(card));
    await page.goto(base + "/", { waitUntil: "load" });
    await page.waitForSelector("[data-book-cover]", { timeout: 20000 });
    await sleep(2500);
  }

  // ---- B. open the book from the shelf
  n0 = await callCount();
  await page.evaluate(() => { globalThis.__LONG__.length = 0; globalThis.__T_CLICK__ = performance.now(); });
  const clickAt = Date.now();
  await page.click(`[data-book-cover="${READING_BOOK}"]`);
  // ready = diag "reader.open.ready"
  let ready = null;
  for (let i = 0; i < 600 && !ready; i++) {
    await sleep(50);
    const cs = await calls(n0);
    ready = cs.find((c) => c.m && c.m.startsWith("reader.open.ready"));
    const failed = cs.find((c) => c.m && c.m.startsWith("reader.open.failed"));
    if (failed) { console.log("OPEN FAILED", failed); break; }
  }
  await sleep(3000);
  const open = await calls(n0);
  console.log(`\n== OPEN BOOK: ${open.filter((c) => c.m === undefined || c.first).length} IPC calls until 3s after ready`);
  const diag = open.filter((c) => c.m && c.m.startsWith("reader.open"));
  for (const d of diag) console.log(`  +${String(d.at - clickAt).padStart(5)}ms ${d.m}`);
  console.log("non-diag calls:", tally(open.filter((c) => c.c !== "log_webview_warning")));
  console.log("diag calls:", open.filter((c) => c.c === "log_webview_warning" && c.first).length);
  const openLong = await page.evaluate(() => globalThis.__LONG__.map((l) => ({ at: Math.round(l.start - globalThis.__T_CLICK__), dur: Math.round(l.dur) })));
  console.log("long tasks (>50ms) since click:", JSON.stringify(openLong));
  const info = await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    return { sections: v?.book?.sections?.length, toc: v?.book?.toc?.length, pages: v?.renderer?.pages, page: v?.renderer?.page };
  });
  console.log("book:", JSON.stringify(info));
  if (AIDS === "cached") {
    const g = await page.evaluate(() => ({ ...globalThis.__GLOSS_INSTALLS__,
      placed: [...document.querySelector("foliate-view").renderer.getContents()].map((c) => `${c.doc.querySelectorAll("[class^=lantern-passive-vocab]").length} words + ${c.doc.querySelectorAll("[data-sentence-gloss]").length} sentences`) }));
    console.log(`gloss layers: ${g.installs} installs, ${g.reinstalls} of them reinstalls (glosses on the page: ${g.placed})`);
  }
  if (TURNS === 0) {
    await browser.close();
    server.close();
    return;
  }

  // ---- C. page turns: time from keydown to the next painted frame after relocate
  await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    globalThis.__REL__ = [];
    v.addEventListener("relocate", (e) => globalThis.__REL__.push({ t: performance.now(), section: e.detail.section?.current, frac: e.detail.fraction }));
    v.addEventListener("load", (e) => globalThis.__REL__.push({ t: performance.now(), load: e.detail.index }));
  });
  const turns = [];
  for (let i = 0; i < TURNS; i++) {
    n0 = await callCount();
    const r = await page.evaluate(async () => {
      globalThis.__LONG__.length = 0;
      const rel0 = globalThis.__REL__.length;
      const v = document.querySelector("foliate-view");
      const t = performance.now();
      const p = v.next ? v.next() : v.renderer.next();
      // wait for relocate
      let guard = 0;
      while (globalThis.__REL__.filter((x, i) => i >= rel0 && x.section !== undefined).length === 0 && guard++ < 400) await new Promise((r) => setTimeout(r, 5));
      const relT = (globalThis.__REL__.slice(rel0).find((x) => x.section !== undefined) || {}).t;
      // two rAFs = the frame containing React's commit has been produced
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const painted = performance.now();
      await Promise.resolve(p).catch(() => {});
      const loaded = globalThis.__REL__.slice(rel0).filter((x) => x.load !== undefined).map((x) => x.load);
      return { toRelocate: Math.round(relT - t), toPaint: Math.round(painted - t), loaded, section: (globalThis.__REL__[globalThis.__REL__.length - 1] || {}).section };
    });
    await sleep(700);
    const cs = await calls(n0);
    const long = await page.evaluate(() => globalThis.__LONG__.map((l) => Math.round(l.dur)));
    turns.push({ ...r, ipc: cs.length, cmds: tally(cs), long });
  }
  console.log(`\n== PAGE TURNS (${TURNS})`);
  for (const [i, t] of turns.entries()) console.log(`  #${String(i + 1).padStart(2)} sec=${t.section} relocate=${t.toRelocate}ms paint=${t.toPaint}ms ipc=${t.ipc} long=[${t.long}] ${t.loaded.length ? "LOAD " + t.loaded : ""} :: ${t.cmds}`);
  const same = turns.filter((t) => !t.loaded.length), cross = turns.filter((t) => t.loaded.length);
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  console.log(`same-chapter turns: n=${same.length} median paint=${med(same.map((t) => t.toPaint))}ms max=${Math.max(...same.map((t) => t.toPaint))}ms median ipc=${med(same.map((t) => t.ipc))}`);
  console.log(`chapter-crossing turns: n=${cross.length} median paint=${med(cross.map((t) => t.toPaint))}ms max=${Math.max(0, ...cross.map((t) => t.toPaint))}ms median ipc=${med(cross.map((t) => t.ipc))}`);

  await browser.close();
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
