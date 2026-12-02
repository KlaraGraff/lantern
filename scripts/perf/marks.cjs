// Decoration stress probe: what one lookup / one focus / one chapter load costs
// once a book has accumulated vocab and word-mark rules.
// usage: node marks.cjs <dist-dir> <book.epub> <vocabInSection> <vocabElsewhere> <wordMarkRules> [gotoSection]
const { chromium, ENGINE, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const http = require("http");
const fs = require("fs");
const path = require("path");

const [dist, epub, vInArg, vOutArg, rulesArg, gotoArg] = process.argv.slice(2);
const V_IN = Number(vInArg || 0), V_OUT = Number(vOutArg || 0), RULES = Number(rulesArg || 0);
const GOTO = gotoArg === undefined ? null : gotoArg;
const LOOKUPS = Number(process.argv[8] || 3);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".wasm": "application/wasm", ".mjs": "text/javascript", ".ttf": "font/ttf", ".otf": "font/otf" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/__harness/book.epub") { res.setHeader("Content-Type", "application/epub+zip"); return fs.createReadStream(epub).pipe(res); }
  let file = path.join(dist, url);
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, "index.html");
  res.setHeader("Content-Type", MIME[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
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
  await page.click('[data-book-cover="book-epub-reading"]');
  for (let i = 0; i < 600; i++) {
    await sleep(50);
    const ready = await page.evaluate(() => window.__HARNESS__.calls.some((c) => c.command === "log_webview_warning" && String(c.args.message).startsWith("reader.open.ready")));
    if (ready) break;
  }
  await sleep(2500);
  if (GOTO !== null) {
    await page.evaluate(async (target) => {
      const v = document.querySelector("foliate-view");
      let index = Number(target);
      if (target === "big") { const sizes = v.book.sections.map((s) => s.size || 0); index = sizes.indexOf(Math.max(...sizes)); }
      await v.goTo(index);
    }, GOTO);
    await sleep(2500);
  }

  const info = await page.evaluate(async ({ V_IN, V_OUT, RULES }) => {
    const v = document.querySelector("foliate-view");
    const contents = v.renderer.getContents();
    const { doc, index } = contents[0];
    const text = doc.body.textContent || "";
    // harvest words + real CFIs from the loaded section
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const picks = [];
    const seen = new Set();
    const distinct = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const re = /[A-Za-z]{6,}/g; let m;
      while ((m = re.exec(node.data))) {
        const w = m[0].toLowerCase();
        if (!seen.has(w)) { seen.add(w); distinct.push(w); picks.push({ node, at: m.index, word: m[0] }); }
      }
    }
    const step = Math.max(1, Math.floor(picks.length / Math.max(1, V_IN)));
    const now = Date.now();
    const mk = (id, word, cfi, mastery) => ({
      id, book_id: "book-epub-reading", book_title: "Book", word, normalized_word: word.toLowerCase(), lemma: word.toLowerCase(), language: "en",
      definition: "n. 测量用释义", translation: "测量用释义", phonetic: "/x/", context_sentence: "A sentence.", context_explanation: null,
      cfi, mastery, review_count: 0, next_review_at: now + 86400000, created_at: now, updated_at: now, list_status: "confirmed", mastery_source: "manual",
    });
    const vocab = [];
    for (let i = 0; i < picks.length && vocab.length < V_IN; i += step) {
      const p = picks[i];
      const range = doc.createRange(); range.setStart(p.node, p.at); range.setEnd(p.node, p.at + p.word.length);
      vocab.push(mk(`in-${vocab.length}`, p.word, v.getCFI(index, range), vocab.length % 3 === 0 ? "learning" : "new"));
    }
    const sections = v.book.sections.length;
    for (let i = 0; i < V_OUT; i++) {
      let s = (index + 1 + (i % Math.max(1, sections - 1))) % sections;
      vocab.push(mk(`out-${i}`, `elsewhere${i}`, `epubcfi(/6/${(s + 1) * 2}!/4/2/${2 + (i % 40) * 2}/1,:0,:8)`, "new"));
    }
    const rules = distinct.filter((w) => w.length >= 7).slice(0, RULES).map((w) => ({ normalized_word: w, enabled: true }));
    globalThis.__PERF_OVERRIDES__.list_vocab_words = () => vocab.slice();
    globalThis.__PERF_OVERRIDES__.list_word_marks = () => rules.slice();
    globalThis.__PERF_OVERRIDES__.list_word_mark_exceptions = () => [];
    return { sectionIndex: index, sectionChars: text.length, distinctWords: distinct.length, vocab: vocab.length, rules: rules.length, sections, pages: v.renderer.pages };
  }, { V_IN, V_OUT, RULES });
  console.log("setup:", JSON.stringify(info));

  const fire = (name) => page.evaluate((name) => globalThis.__measure__(async () => {
    window.dispatchEvent(name === "focus" ? new Event("focus") : new CustomEvent(name, { detail: { bookId: "book-epub-reading" } }));
  }, 2500), name);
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
