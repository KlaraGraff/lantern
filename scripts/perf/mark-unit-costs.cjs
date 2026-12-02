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
  const out = await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    const { doc, index } = v.renderer.getContents()[0];
    const res = { chars: doc.body.textContent.length, paragraphs: doc.querySelectorAll("p").length, bodyChildren: doc.body.children.length };
    const texts = []; const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) texts.push(n);
    res.textNodes = texts.length;
    let t = performance.now();
    const seg = new Intl.Segmenter("en", { granularity: "word" }); let words = 0;
    const matches = [];
    for (const node of texts) for (const s of seg.segment(node.data)) { if (s.isWordLike) { words++; if (s.segment.length >= 9 && matches.length < 6000) matches.push({ node, at: s.index, len: s.segment.length }); } }
    res.segmentAllMs = Math.round(performance.now() - t); res.words = words; res.candidateMatches = matches.length;
    const sample = matches.filter((_, i) => i % Math.ceil(matches.length / 600) === 0).slice(0, 600);
    const ranges = sample.map((m) => { const r = doc.createRange(); r.setStart(m.node, m.at); r.setEnd(m.node, m.at + m.len); return r; });
    t = performance.now(); for (const r of ranges) v.getCFI(index, r);
    res.getCFI_ms_per_call = +((performance.now() - t) / ranges.length).toFixed(3); res.getCFI_calls = ranges.length;
    t = performance.now(); doc.body.getBoundingClientRect(); const layout0 = performance.now() - t;
    // wrap right-to-left per node, like applyWordMarks
    const wrapped = [];
    t = performance.now();
    for (let i = ranges.length - 1; i >= 0; i--) { const el = doc.createElement("lantern-probe"); try { ranges[i].surroundContents(el); wrapped.push(el); } catch {} }
    res.wrap_ms_per_mark = +((performance.now() - t) / Math.max(1, wrapped.length)).toFixed(3);
    t = performance.now(); doc.body.getBoundingClientRect(); res.relayoutAfterWrapMs = Math.round(performance.now() - t);
    // forced layout per measurement (what a getBoundingClientRect after each mutation costs)
    t = performance.now();
    for (let i = 0; i < 20; i++) { wrapped[i].style.paddingRight = (i % 2) + "px"; wrapped[i].getBoundingClientRect(); }
    res.forcedLayoutMs_each = +((performance.now() - t) / 20).toFixed(1);
    t = performance.now();
    for (const el of wrapped) { const parent = el.parentNode; while (el.firstChild) parent.insertBefore(el.firstChild, el); parent.removeChild(el); }
    res.unwrap_ms_per_mark = +((performance.now() - t) / Math.max(1, wrapped.length)).toFixed(3);
    const after = []; const w2 = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT); for (let n = w2.nextNode(); n; n = w2.nextNode()) after.push(n);
    res.textNodesAfterUnwrap = after.length;
    return res;
  });
  console.log(JSON.stringify(out, null, 1));
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
