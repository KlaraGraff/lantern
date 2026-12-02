// Click a word -> learning card appears. usage: node card.cjs <dist-dir> <book.epub>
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
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(blockRecorderInit);
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1200);
  await page.click('[data-book-cover="book-epub-reading"]'); await sleep(5000);
  await page.evaluate(async () => { const v = document.querySelector("foliate-view"); const sizes = v.book.sections.map((s) => s.size || 0); await v.goTo(sizes.indexOf(Math.max(...sizes))); });
  await sleep(3000);
  for (let round = 0; round < 5; round++) {
    const target = await page.evaluate((round) => {
      const v = document.querySelector("foliate-view");
      const { doc } = v.renderer.getContents()[0];
      const frame = doc.defaultView.frameElement.getBoundingClientRect();
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let found = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const re = /[A-Za-z]{7,}/g; let m;
        while ((m = re.exec(node.data))) {
          const r = doc.createRange(); r.setStart(node, m.index); r.setEnd(node, m.index + m[0].length);
          const b = r.getBoundingClientRect(); const x = frame.left + b.left + b.width / 2, y = frame.top + b.top + b.height / 2;
          if (x > 200 && x < 1200 && y > 200 && y < 700 && b.width > 0) { if (found++ === round * 3) return { x, y, word: m[0] }; }
        }
      }
      return null;
    }, round);
    if (!target) { console.log("no target"); break; }
    await page.evaluate(() => {
      globalThis.__CARD__ = { down: 0, shown: 0, text: 0, long: [] };
      const seen = () => globalThis.__CARD__.el;
      const obs = new MutationObserver((records) => { if (globalThis.__CARD__.down && !globalThis.__CARD__.el) { for (const rec of records) for (const n of rec.addedNodes) { if (n.nodeType === 1 && !n.closest("foliate-view") && (n.textContent || "").trim().length >= 0 && n.getBoundingClientRect().width > 120) { globalThis.__CARD__.el = n; globalThis.__CARD__.desc = n.tagName + " " + [...n.attributes].map((a) => a.name + "=" + a.value.slice(0, 40)).join(" ").slice(0, 200); break; } } } const el = seen(); if (el && !globalThis.__CARD__.shown) { globalThis.__CARD__.shown = performance.now(); } if (el && !globalThis.__CARD__.text && el.textContent.trim().length > 20) { globalThis.__CARD__.text = performance.now(); } });
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      globalThis.__CARD_OBS__ = obs;
      const v = document.querySelector("foliate-view"); const { doc } = v.renderer.getContents()[0];
      doc.addEventListener("pointerdown", () => { globalThis.__CARD__.down = performance.timeOrigin + performance.now(); }, { capture: true, once: true });
      globalThis.__LONG__.length = 0;
    });
    const c0 = await page.evaluate(() => window.__HARNESS__.calls.length);
    await page.mouse.click(target.x, target.y);
    await sleep(2500);
    const r = await page.evaluate((c0) => { globalThis.__CARD_OBS__.disconnect(); const c = globalThis.__CARD__; const down = c.down - performance.timeOrigin; return { cardShellMs: c.shown ? Math.round(c.shown - down) : null, cardTextMs: c.text ? Math.round(c.text - down) : null, desc: c.desc, textLen: c.el ? c.el.textContent.length : 0, long: globalThis.__LONG__.map((l) => Math.round(l.dur)), calls: window.__HARNESS__.calls.slice(c0).map((x) => x.command) }; }, c0);
    console.log(JSON.stringify({ word: target.word, ...r }));
    await page.keyboard.press("Escape"); await sleep(800);
  }
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
