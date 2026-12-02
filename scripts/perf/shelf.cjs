// Shelf with N books: covers delivered as data URIs inside list_books pages (what the app does today)
// versus thumbnail-size covers. usage: node shelf.cjs <dist-dir> <cover.jpg> <N> <label>
const { chromium, ENGINE, serve, sleep, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const { shelfInit } = require("./fixtures.cjs");
const fs = require("fs");

const [dist, coverPath, nArg, label] = process.argv.slice(2);
const N = Number(nArg);

(async () => {
  const { server, base } = await serve(dist, null);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  const coverB64 = fs.readFileSync(coverPath).toString("base64");
  await page.addInitScript(blockRecorderInit);
  await page.addInitScript(shelfInit, { coverB64, n: N });
  const t0 = Date.now();
  await page.goto(base + "/", { waitUntil: "load" });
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
