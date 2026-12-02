// Micro-benchmark of the pieces of word-mark application on the largest section.
const { chromium, ENGINE, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const http = require("http"); const fs = require("fs"); const path = require("path");
const [dist, epub] = process.argv.slice(2);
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
  await new Promise((r) => server.listen(0, r));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1200);
  await page.click('[data-book-cover="book-epub-reading"]'); await sleep(5000);
  await page.evaluate(async () => { const v = document.querySelector("foliate-view"); const sizes = v.book.sections.map((s) => s.size || 0); await v.goTo(sizes.indexOf(Math.max(...sizes))); });
  await sleep(3000);

  for (const K of [0, 3000, 10000, 30000]) {
  const out = await page.evaluate((K) => {
    const v = document.querySelector("foliate-view");
    const { doc } = v.renderer.getContents()[0];
    const texts = []; const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) texts.push(n);
    const seg = new Intl.Segmenter("en", { granularity: "word" });
    const matches = [];
    for (const node of texts) for (const s of seg.segment(node.data)) { if (s.isWordLike && s.segment.length >= 9) matches.push({ node, at: s.index, len: s.segment.length }); }
    const step = matches.length / 2844; const picks = [];
    for (let i = 0; i < 2844; i++) picks.push(matches[Math.floor(i * step)]);
    // K live ranges held alive (what un-collected Range garbage looks like to the engine)
    const live = [];
    for (let i = 0; i < K; i++) { const m = matches[i % matches.length]; const r = doc.createRange(); r.setStart(m.node, 0); r.setEnd(m.node, 1); live.push(r); }
    globalThis.__LIVE__ = live;
    const res = { K, marks: picks.length, textNodes: texts.length };
    const one = doc.createRange();
    const wrapped = [];
    let t = performance.now();
    for (let i = picks.length - 1; i >= 0; i--) { const m = picks[i]; const el = doc.createElement("lantern-probe"); try { one.setStart(m.node, m.at); one.setEnd(m.node, m.at + m.len); one.surroundContents(el); wrapped.push(el); } catch {} }
    res.wrapMs = Math.round(performance.now() - t); res.wrapped = wrapped.length;
    t = performance.now(); doc.body.getBoundingClientRect(); res.layoutMs = Math.round(performance.now() - t);
    // unwrap the way clearWordMarks does: normalize() the parent after each mark
    t = performance.now();
    for (const el of wrapped) { const parent = el.parentNode; while (el.firstChild) parent.insertBefore(el.firstChild, el); parent.removeChild(el); parent.normalize(); }
    res.unwrapWithNormalizeMs = Math.round(performance.now() - t);
    t = performance.now(); doc.body.getBoundingClientRect(); res.layout2Ms = Math.round(performance.now() - t);
    globalThis.__LIVE__ = null; live.length = 0;
    return res;
  }, K);
  console.log(JSON.stringify(out));
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  }
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
