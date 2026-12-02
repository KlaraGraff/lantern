// CPU profile of one "lookup saved" refresh with word-mark rules on the largest section.
// usage: node marks-profile.cjs <dist-dir> <book.epub> <vocabInSection> <vocabElsewhere> <rules>
const { chromium, ENGINE, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const http = require("http"); const fs = require("fs"); const path = require("path");
const [dist, epub, vIn, vOut, rulesN] = process.argv.slice(2);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mjs": "text/javascript" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/__harness/book.epub") { res.setHeader("Content-Type", "application/epub+zip"); return fs.createReadStream(epub).pipe(res); }
  let file = path.join(dist, url);
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, "index.html");
  res.setHeader("Content-Type", MIME[path.extname(file)] || "application/octet-stream"); fs.createReadStream(file).pipe(res);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  if (ENGINE !== "chromium") { console.log("skipped: the CPU profile uses the Chromium DevTools protocol"); process.exit(0); }
  await new Promise((r) => server.listen(0, r));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(() => { globalThis.__PERF_OVERRIDES__ = {}; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1200);
  await page.click('[data-book-cover="book-epub-reading"]'); await sleep(5000);
  await page.evaluate(async () => { const v = document.querySelector("foliate-view"); const sizes = v.book.sections.map((s) => s.size || 0); await v.goTo(sizes.indexOf(Math.max(...sizes))); });
  await sleep(3000);
  const info = await page.evaluate(({ V_IN, V_OUT, RULES }) => {
    const v = document.querySelector("foliate-view");
    const { doc, index } = v.renderer.getContents()[0];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const picks = [], seen = new Set(), distinct = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) { const re = /[A-Za-z]{6,}/g; let m; while ((m = re.exec(node.data))) { const w = m[0].toLowerCase(); if (!seen.has(w)) { seen.add(w); distinct.push(w); picks.push({ node, at: m.index, word: m[0] }); } } }
    const now = Date.now();
    const mk = (id, word, cfi, mastery) => ({ id, book_id: "book-epub-reading", book_title: "Book", word, normalized_word: word.toLowerCase(), lemma: word.toLowerCase(), language: "en", definition: "n. 测量用释义", translation: "测量用释义", phonetic: "/x/", context_sentence: "A sentence.", context_explanation: null, cfi, mastery, review_count: 0, next_review_at: now + 86400000, created_at: now, updated_at: now, list_status: "confirmed", mastery_source: "manual" });
    const vocab = []; const step = Math.max(1, Math.floor(picks.length / Math.max(1, V_IN)));
    for (let i = 0; i < picks.length && vocab.length < V_IN; i += step) { const p = picks[i]; const r = doc.createRange(); r.setStart(p.node, p.at); r.setEnd(p.node, p.at + p.word.length); vocab.push(mk(`in-${vocab.length}`, p.word, v.getCFI(index, r), "new")); }
    const sections = v.book.sections.length;
    for (let i = 0; i < V_OUT; i++) { const s = (index + 1 + (i % Math.max(1, sections - 1))) % sections; vocab.push(mk(`out-${i}`, `elsewhere${i}`, `epubcfi(/6/${(s + 1) * 2}!/4/2/${2 + (i % 40) * 2}/1,:0,:8)`, "new")); }
    const rules = distinct.filter((w) => w.length >= 7).slice(0, RULES).map((w) => ({ normalized_word: w, enabled: true }));
    globalThis.__PERF_OVERRIDES__.list_vocab_words = () => vocab.slice();
    globalThis.__PERF_OVERRIDES__.list_word_marks = () => rules.slice();
    globalThis.__PERF_OVERRIDES__.list_word_mark_exceptions = () => [];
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
    return { chars: doc.body.textContent.length, vocab: vocab.length, rules: rules.length };
  }, { V_IN: Number(vIn), V_OUT: Number(vOut), RULES: Number(rulesN) });
  console.log("setup", JSON.stringify(info));
  const fire = async (name, profile) => {
    const client = await page.context().newCDPSession(page);
    if (profile) { await client.send("Profiler.enable"); await client.send("Profiler.setSamplingInterval", { interval: 500 }); await client.send("Profiler.start"); }
    const r = await page.evaluate(async (name) => {
      for (const k of Object.keys(globalThis.__COUNT__)) globalThis.__COUNT__[k] = 0;
      const t0 = performance.now();
      window.dispatchEvent(name === "focus" ? new Event("focus") : new CustomEvent(name, { detail: { bookId: "book-epub-reading" } }));
      // wait until the main thread has been quiet for 600ms
      let last = performance.now(), quietSince = performance.now(), worst = 0;
      await new Promise((resolve) => { const tick = () => { const now = performance.now(); const gap = now - last; last = now; if (gap > 60) { quietSince = now; worst = Math.max(worst, gap); } if (now - quietSince > 600) resolve(); else setTimeout(tick, 10); }; setTimeout(tick, 10); });
      return { totalMs: Math.round(quietSince - t0), worstBlockMs: Math.round(worst), counts: { ...globalThis.__COUNT__ } };
    }, name);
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
