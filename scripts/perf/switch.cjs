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
  // Measure inside the page, from the action to the frame after `readySel` first
  // appears (a MutationObserver stamps the moment it is added). Timing from the
  // driver side would add Playwright's own polling and round trips.
  const NAV = '[role="dialog"] nav button, [role="dialog"] [role="tab"], [role="dialog"] aside button';
  const act = async (name, action, readySel) => {
    const c0 = await calls();
    const r = await page.evaluate(async ({ action, readySel }) => {
      globalThis.__LONG__.length = 0;
      let appeared = null;
      const seen = () => { if (appeared === null && readySel && document.querySelector(readySel)) appeared = performance.now(); };
      const obs = new MutationObserver(seen);
      obs.observe(document.body, { childList: true, subtree: true });
      const t0 = performance.now();
      if (action.event) window.dispatchEvent(new CustomEvent(action.event, { detail: action.detail }));
      else [...document.querySelectorAll(action.click)].filter((b) => b.textContent.trim())[action.index].click();
      const until = t0 + 8000;
      while (readySel && appeared === null && performance.now() < until) await new Promise((res) => requestAnimationFrame(res));
      obs.disconnect();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      return { ms: Math.round(performance.now() - t0), appearedMs: appeared === null ? null : Math.round(appeared - t0) };
    }, { action, readySel });
    await sleep(700);
    const long = await page.evaluate(() => globalThis.__LONG__.map((l) => Math.round(l.dur)));
    console.log(JSON.stringify({ name, ...r, ipcCalls: (await calls()) - c0, longTasks: long }));
  };
  const openSettings = { event: "open-settings", detail: "root" };
  await act("settings.open(first, loads the chunk)", openSettings, '[role="dialog"]');
  const navs = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((b) => b.textContent.trim()).filter(Boolean), NAV);
  console.log("settings nav:", JSON.stringify(navs));
  for (let i = 0; i < Math.min(navs.length, 9); i++) {
    await act(`settings.section[${navs[i]}]`, { click: NAV, index: i }, null);
  }
  await page.keyboard.press("Escape"); await sleep(600);
  await act("settings.open(second)", openSettings, '[role="dialog"]');
  await page.keyboard.press("Escape"); await sleep(600);
  // home views
  const homeNav = await page.evaluate(() => [...document.querySelectorAll("aside button, nav button, aside a, nav a")].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 14));
  console.log("home nav:", JSON.stringify(homeNav));
  for (let i = 0; i < Math.min(homeNav.length, 8); i++) {
    await act(`home.nav[${homeNav[i]}]`, { click: "aside button, nav button, aside a, nav a", index: i }, null);
  }
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
