// Does DOM mutation slow down with the number of live Range objects? Wraps and unwraps
// 2,844 marks on the largest section while 0 / 3k / 10k / 30k Ranges are held alive.
const { chromium, serve, sleep, openReadingBook, gotoLargestSection } = require("./lib.cjs");

const [dist, epub] = process.argv.slice(2);

(async () => {
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1200);
  await openReadingBook(page);
  await gotoLargestSection(page);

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
