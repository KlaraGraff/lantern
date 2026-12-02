// Shelf with N books: covers delivered as data URIs inside list_books pages (what the app does today)
// versus thumbnail-size covers. usage: node shelf.cjs <dist-dir> <cover.jpg> <N> <label>
const { chromium, ENGINE, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const http = require("http"); const fs = require("fs"); const path = require("path");
const [dist, coverPath, nArg, label] = process.argv.slice(2);
const N = Number(nArg);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mjs": "text/javascript" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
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
  const coverB64 = fs.readFileSync(coverPath).toString("base64");
  await page.addInitScript(blockRecorderInit);
  await page.addInitScript(({ coverB64, N }) => {
    // every book gets a distinct data URI (distinct trailing bytes) so nothing is deduplicated
    const base = atob(coverB64);
    const uri = (i) => "data:image/jpeg;base64," + btoa(base + String.fromCharCode(i & 255, (i >> 8) & 255, 7));
    const now = Date.now();
    const mk = (i) => ({ id: `perf-${i}`, title: `Book number ${i}`, author: "Author", description: null, cover_path: null, file_path: `/x/${i}.epub`, format: "epub", source_format: "epub", source_sha256: "a".repeat(64), render_format: "epub", preparation_state: "ready", preparation_error: null, genre: "Fiction", pages: 300, status: "unread", progress: 0, current_cfi: null, created_at: now - i * 1000, updated_at: now - i * 1000, available: true, cover_data: uri(i) });
    const pages = new Map(); const PAGE = 20;
    for (let start = 0; start < N; start += PAGE) { const books = []; for (let i = start; i < Math.min(N, start + PAGE); i++) books.push(mk(i)); pages.set(String(start), JSON.stringify({ books, next_cursor: start + PAGE < N ? String(start + PAGE) : null, total: N })); }
    globalThis.__SHELF__ = { parseMs: [], bytes: [], calls: 0, long: [] };
    globalThis.__PERF_OVERRIDES__ = {
      list_books: (a) => { const s = pages.get(a.cursor == null ? "0" : String(a.cursor)); const t = performance.now(); const v = JSON.parse(s); globalThis.__SHELF__.parseMs.push(performance.now() - t); globalThis.__SHELF__.bytes.push(s.length); globalThis.__SHELF__.calls++; return v; },
      get_book_counts: () => ({ all: N, reading: 0, finished: 0, unread: N }),
    };
  }, { coverB64, N });
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]");
  const firstCoversMs = await page.evaluate(async () => { const t = performance.now(); const imgs = [...document.querySelectorAll("[data-book-cover] img")]; await Promise.all(imgs.map((img) => img.decode().catch(() => {}))); return { decodeWaitMs: Math.round(performance.now() - t), imgs: imgs.length, sinceNav: Math.round(performance.now()) }; });
  await sleep(1500);
  const rss0 = rendererRssMb();
  const tScroll = Date.now(); let count = 0, rounds = 0;
  await page.mouse.move(800, 500);
  while (count < N && rounds < 400) { await page.mouse.wheel(0, 2400); await sleep(120); count = await page.evaluate(() => document.querySelectorAll("[data-book-cover]").length); rounds++; }
  const scrollMs = Date.now() - tScroll;
  await page.evaluate(async () => { const imgs = [...document.querySelectorAll("[data-book-cover] img")]; await Promise.all(imgs.map((img) => img.decode().catch(() => {}))); });
  await sleep(1500);
  const rss1 = rendererRssMb();
  let heap = null;
  if (ENGINE === "chromium") {
    const cdp = await page.context().newCDPSession(page); await cdp.send("Performance.enable");
    const metrics = (await cdp.send("Performance.getMetrics")).metrics; heap = metrics.find((m) => m.name === "JSHeapUsedSize").value / 1048576;
  }
  // a refresh of the shelf (the app re-fetches page 1 on focus / sync / import events)
  const shelf = await page.evaluate(() => ({ ...globalThis.__SHELF__, long: globalThis.__LONG__.map((l) => Math.round(l.dur)) }));
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  console.log(JSON.stringify({ label, N, coverKB: Math.round(fs.statSync(coverPath).size / 1024), firstCovers: firstCoversMs, booksLoaded: count, scrollRounds: rounds, scrollMs, listCalls: shelf.calls, pageJsonMB: +(shelf.bytes[0] / 1048576).toFixed(2), totalJsonMB: +(sum(shelf.bytes) / 1048576).toFixed(1), parseMsPerPage: +(sum(shelf.parseMs) / shelf.parseMs.length).toFixed(1), longTasks: shelf.long.length, longTaskTotalMs: sum(shelf.long), longTaskMaxMs: Math.max(0, ...shelf.long), rendererRssBeforeScrollMB: rss0, rendererRssAfterAllMB: rss1, jsHeapMB: heap === null ? null : Math.round(heap), engine: ENGINE }));
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
