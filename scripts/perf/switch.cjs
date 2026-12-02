// Settings open + section switches, home view switches, reader side panel toggles.
// usage: node switch.cjs <dist-dir> <book.epub>
const { chromium, serve, sleep, blockRecorderInit } = require("./lib.cjs");

const [dist, epub] = process.argv.slice(2);

(async () => {
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  await page.addInitScript(blockRecorderInit);
  await page.addInitScript(() => {
    globalThis.__PERF_OVERRIDES__ = {};
  });
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]"); await sleep(1500);
  const calls = async () => page.evaluate(() => (globalThis.__LANTERN_HARNESS__?.calls ?? globalThis.__HARNESS__?.calls ?? []).length);
  // measure: do an action, wait until `ready` selector appears, then one more frame
  const act = async (name, fn, readySel) => {
    const c0 = await calls();
    await page.evaluate(() => { globalThis.__LONG__.length = 0; });
    const t0 = Date.now();
    await fn();
    if (readySel) await page.waitForSelector(readySel, { timeout: 8000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const ms = Date.now() - t0;
    await sleep(700);
    const long = await page.evaluate(() => globalThis.__LONG__.map((l) => Math.round(l.dur)));
    console.log(JSON.stringify({ name, ms, ipcCalls: (await calls()) - c0, longTasks: long }));
  };
  await act("settings.open(first, loads the chunk)", () => page.evaluate(() => window.dispatchEvent(new CustomEvent("open-settings", { detail: "root" }))), '[role="dialog"]');
  const navs = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] nav button, [role="dialog"] [role="tab"], [role="dialog"] aside button')].map((b) => b.textContent.trim()).filter(Boolean));
  console.log("settings nav:", JSON.stringify(navs));
  for (let i = 0; i < Math.min(navs.length, 9); i++) {
    await act(`settings.section[${navs[i]}]`, () => page.evaluate((i) => { [...document.querySelectorAll('[role="dialog"] nav button, [role="dialog"] [role="tab"], [role="dialog"] aside button')].filter((b) => b.textContent.trim())[i].click(); }, i), null);
  }
  await page.keyboard.press("Escape"); await sleep(600);
  await act("settings.open(second)", () => page.evaluate(() => window.dispatchEvent(new CustomEvent("open-settings", { detail: "root" }))), '[role="dialog"]');
  await page.keyboard.press("Escape"); await sleep(600);
  // home views
  const homeNav = await page.evaluate(() => [...document.querySelectorAll("aside button, nav button, aside a, nav a")].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 14));
  console.log("home nav:", JSON.stringify(homeNav));
  for (let i = 0; i < Math.min(homeNav.length, 8); i++) {
    await act(`home.nav[${homeNav[i]}]`, () => page.evaluate((i) => { [...document.querySelectorAll("aside button, nav button, aside a, nav a")].filter((b) => b.textContent.trim())[i].click(); }, i), null);
  }
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
