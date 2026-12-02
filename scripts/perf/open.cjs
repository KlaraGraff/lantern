// Perf probe: real frontend (production build of the harness) + mocked backend.
// usage: node open.cjs <dist-dir> <book.epub> [cfi|-] [turns]
const { chromium, ENGINE, blockRecorderInit, rendererRssMb } = require("./lib.cjs");
const http = require("http");
const fs = require("fs");
const path = require("path");

const [dist, epub, cfiArg, turnsArg] = process.argv.slice(2);
const CFI = cfiArg && cfiArg !== "-" ? cfiArg : null;
const TURNS = Number(turnsArg || 30);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".wasm": "application/wasm", ".mjs": "text/javascript", ".ttf": "font/ttf", ".otf": "font/otf" };

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url === "/__harness/book.epub") {
    res.setHeader("Content-Type", "application/epub+zip");
    return fs.createReadStream(epub).pipe(res);
  }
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
  await page.addInitScript((cfi) => {
    globalThis.__PERF_CFI__ = cfi;
  }, CFI);
  await page.addInitScript(blockRecorderInit);

  const calls = async (from) => page.evaluate((from) => {
    const all = window.__HARNESS__.calls;
    return all.slice(from).map((c) => ({ c: c.command, at: c.at, m: c.command === "log_webview_warning" ? String(c.args.message).slice(0, 80) : undefined }));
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
  const home = await calls(0);
  console.log(`\n== HOME: shelf visible ${shelfMs}ms after navigation; ${home.length} IPC calls in first ~3s`);
  console.log(tally(home));
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType("navigation")[0];
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    return { domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), fcp: fcp ? Math.round(fcp.startTime) : null, long: globalThis.__LONG__.map((l) => ({ start: Math.round(l.start), dur: Math.round(l.dur) })) };
  });
  console.log("nav timing:", JSON.stringify(nav));

  // ---- B. open the book from the shelf
  let n0 = await callCount();
  await page.evaluate(() => { globalThis.__LONG__.length = 0; globalThis.__T_CLICK__ = performance.now(); });
  const clickAt = Date.now();
  await page.click('[data-book-cover="book-epub-reading"]');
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
  console.log(`\n== OPEN BOOK: ${open.length} IPC calls until 3s after ready`);
  const diag = open.filter((c) => c.m && c.m.startsWith("reader.open"));
  for (const d of diag) console.log(`  +${String(d.at - clickAt).padStart(5)}ms ${d.m}`);
  console.log("non-diag calls:", tally(open.filter((c) => c.c !== "log_webview_warning")));
  console.log("diag calls:", open.filter((c) => c.c === "log_webview_warning").length);
  const openLong = await page.evaluate(() => globalThis.__LONG__.map((l) => ({ at: Math.round(l.start - globalThis.__T_CLICK__), dur: Math.round(l.dur) })));
  console.log("long tasks (>50ms) since click:", JSON.stringify(openLong));
  const info = await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    return { sections: v?.book?.sections?.length, toc: v?.book?.toc?.length, pages: v?.renderer?.pages, page: v?.renderer?.page };
  });
  console.log("book:", JSON.stringify(info));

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
