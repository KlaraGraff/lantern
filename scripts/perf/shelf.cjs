// Shelf with N books. usage: node shelf.cjs <dist-dir> <cover.jpg> <N> <mode>
//   full | thumb  the cover rides inside each list_books row as a data URI (the app
//                 before #205); pass the full-size or the thumbnail image
//   file          each row carries only a cover_thumb path; the app turns it into an
//                 address (convertFileSrc → /__harness/file?path=…) and this server
//                 answers with <cover.jpg> — the thumbnail path the app takes since #205
const { chromium, ENGINE, serve, sleep, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const { shelfInit } = require("./fixtures.cjs");
const fs = require("fs");

const [dist, coverPath, nArg, label] = process.argv.slice(2);
const N = Number(nArg);
const FILE_MODE = label === "file";
const coverBytes = fs.readFileSync(coverPath);
let fileRequests = 0;
// Distinct trailing bytes per book, so the engine cannot share one decoded image.
function serveThumb(req, res) {
  if (!FILE_MODE || !(req.url || "").startsWith("/__harness/file")) return false;
  const p = new URL(req.url, "http://x").searchParams.get("path") || "";
  const i = Number((p.match(/perf-(\d+)/) || [])[1] || 0);
  fileRequests++;
  res.setHeader("Content-Type", "image/jpeg");
  res.end(Buffer.concat([coverBytes, Buffer.from([i & 255, (i >> 8) & 255, 7])]));
  return true;
}

(async () => {
  const { server, base } = await serve(dist, null, serveThumb);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  const coverB64 = coverBytes.toString("base64");
  await page.addInitScript(blockRecorderInit);
  await page.addInitScript(shelfInit, { coverB64, n: N, mode: FILE_MODE ? "file" : "inline" });
  const t0 = Date.now();
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]");
  const firstCoversMs = await page.evaluate(async () => { const t = performance.now(); const imgs = [...document.querySelectorAll("[data-book-cover] img")]; await Promise.all(imgs.map((img) => img.decode().catch(() => {}))); return { decodeWaitMs: Math.round(performance.now() - t), imgs: imgs.length, sinceNav: Math.round(performance.now()) }; });
  await sleep(1500);
  const rss0 = rendererRssMb();
  const tScroll = Date.now(); let count = 0, rounds = 0;
  await page.mouse.move(800, 500);
  while (count < N && rounds < Math.max(400, N / 2)) { await page.mouse.wheel(0, 2400); await sleep(120); count = await page.evaluate(() => document.querySelectorAll("[data-book-cover]").length); rounds++; }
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
  console.log(JSON.stringify({ label, N, coverKB: Math.round(fs.statSync(coverPath).size / 1024), firstCovers: firstCoversMs, booksLoaded: count, scrollRounds: rounds, scrollMs, listCalls: shelf.calls, pageJsonMB: +(shelf.bytes[0] / 1048576).toFixed(2), totalJsonMB: +(sum(shelf.bytes) / 1048576).toFixed(1), parseMsPerPage: +(sum(shelf.parseMs) / shelf.parseMs.length).toFixed(1), longTasks: shelf.long.length, longTaskTotalMs: sum(shelf.long), longTaskMaxMs: Math.max(0, ...shelf.long), rendererRssBeforeScrollMB: rss0, rendererRssAfterAllMB: rss1, jsHeapMB: heap === null ? null : Math.round(heap), engine: ENGINE, fileRequests, brokenImgs: await page.evaluate(() => [...document.querySelectorAll("[data-book-cover] img")].filter((img) => img.complete && img.naturalWidth === 0).length) }));
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
