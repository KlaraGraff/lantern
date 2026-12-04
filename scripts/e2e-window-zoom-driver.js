// In-page half of the real-window zoom check (e2e-window-zoom.yml).
//
// It steps the window zoom with the app's own shortcut handler and, after each
// step and after each thing a person does to a window (resize, double-click
// the title bar, full screen, switch away and back), reads where AppKit really
// put the traffic lights (`read_traffic_lights`) and compares it with the
// page's top row. Numbers, not screenshots: a check passes when the lights'
// middle is within 2 pt of the row's middle and every top-row button sits
// inside the row. Screenshots are still taken for a person to look at, but
// nothing depends on them.
//
// macOS has no DevTools port for WKWebView, so the CI-only build carries this
// file with `window.__LANTERN_ZOOM_E2E_AUTO` set
// (scripts/e2e-window-zoom-inject.mjs) and it reports through the app log
// (`log_webview_warning`, scope `e2e-zoom`), which
// scripts/e2e-window-zoom-macos.sh follows:
//   STEP <name>    take a screenshot now
//   RESULT <json>  one line of the report
//   DONE PASS|FAIL
(() => {
  if (window.__lanternZoomE2E) return;
  window.__lanternZoomE2E = true;
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-zoom", message }).catch(() => {});
  const r1 = (value) => Math.round(value * 10) / 10;

  /** Lights' middle may sit this far off the row's middle, in points. */
  const TOLERANCE = 2;
  /** The close button's left edge, from window-chrome.ts. */
  const LIGHTS_X = 16;
  /** The gaps between the three buttons at the first reading. */
  let firstGaps = null;

  async function waitFor(check, what, ms = 90_000) {
    const end = Date.now() + ms;
    for (;;) {
      try {
        if (check()) return;
      } catch {
        // not there yet
      }
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(250);
    }
  }

  function pressZoom(key) {
    // The same keydown a person's ⌘= makes; `useAppZoom` hears it on window.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }),
    );
  }

  function currentZoom() {
    const value = Number(getComputedStyle(document.documentElement).getPropertyValue("--app-zoom"));
    return Number.isFinite(value) && value > 0 ? value : 1;
  }

  /** The top row's height in CSS px, resolved the way the page resolves it. */
  function rowCssPx() {
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;top:0;left:0;width:1px;visibility:hidden;height:var(--spacing-titlebar)";
    document.body.appendChild(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return height;
  }

  /** Visible controls in the top row (TitlebarActions and the reader header). */
  function topRowControls(rowCss) {
    return [...document.querySelectorAll("button, a, input")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        if (getComputedStyle(element).visibility === "hidden") return false;
        // Anything whose box starts inside the row belongs to it.
        return rect.top < rowCss && rect.bottom > 0 && rect.top > -rect.height;
      })
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return { label: (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 24), top: r1(rect.top), bottom: r1(rect.bottom) };
      })
      // The log takes 4 KB a line; a top row has far fewer controls than this.
      .slice(0, 12);
  }

  let layoutLogged = false;

  /** Where the page's frame starts, and the chain above the first top-row control. */
  function layoutDiagnostics() {
    const top = (element) => (element ? r1(element.getBoundingClientRect().top) : null);
    const first = [...document.querySelectorAll("button, a, input")].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.height > 0 && rect.top < rowCssPx();
    });
    const chain = [];
    for (let element = first; element && chain.length < 8; element = element.parentElement) {
      const style = getComputedStyle(element);
      chain.push(`${element.tagName.toLowerCase()} top=${top(element)} h=${r1(element.getBoundingClientRect().height)} pos=${style.position} pt=${style.paddingTop} mt=${style.marginTop} tf=${style.transform === "none" ? "-" : style.transform} cls=${String(element.className).slice(0, 50)}`);
    }
    return {
      html: top(document.documentElement),
      body: top(document.body),
      bodyMargin: getComputedStyle(document.body).marginTop,
      innerHeight: window.innerHeight,
      outerHeight: window.outerHeight,
      viewportOffsetTop: window.visualViewport ? r1(window.visualViewport.offsetTop) : null,
      viewportHeight: window.visualViewport ? r1(window.visualViewport.height) : null,
      scrollY: window.scrollY,
      chain,
    };
  }

  async function measure(name) {
    await sleep(900);
    const zoom = currentZoom();
    const rowCss = rowCssPx();
    const rowScreen = rowCss * zoom;
    const lights = await invoke("read_traffic_lights");
    const result = { name, zoom, rowScreen: r1(rowScreen), lights, checks: {} };
    if (!lights) {
      result.checks.probe = "no lights (not macOS)";
      return result;
    }
    const middles = lights.buttons.map((button) => button.top + button.height / 2);
    // Every button on its own, not their average: one button left behind (or
    // two off in opposite directions) has to fail.
    const worst = middles.reduce((max, value) => Math.max(max, Math.abs(value - rowScreen / 2)), 0);
    result.lightsMiddles = middles.map(r1);
    result.lightsWorstOff = r1(worst);
    result.rowMiddle = r1(rowScreen / 2);
    result.closeLeft = lights.buttons[0] ? r1(lights.buttons[0].left) : null;
    // Gaps between the buttons, held against the first reading.
    const gaps = lights.buttons.slice(1).map((button, index) => r1(button.left - lights.buttons[index].left));
    if (!firstGaps) firstGaps = gaps;
    result.gaps = gaps;
    result.controls = topRowControls(rowCss);
    if (lights.fullScreen) {
      // AppKit owns the buttons in full screen; only check the page.
      result.checks.fullScreen = true;
    } else {
      result.checks.level = lights.buttons.length === 3 && worst <= TOLERANCE;
      result.checks.left = result.closeLeft !== null && Math.abs(result.closeLeft - LIGHTS_X) <= 1;
      result.checks.spacing = gaps.length === 2 && gaps.every((gap, index) => Math.abs(gap - firstGaps[index]) <= 1);
    }
    result.checks.controlsInRow = result.controls.every((c) => c.top >= -0.5 && c.bottom <= rowCss + 0.5);
    // Level with the lights, not just inside the row: each control's middle on
    // the row's middle, the same 2 pt the lights get (in CSS px here).
    result.checks.controlsLevel = result.controls.every((c) => Math.abs((c.top + c.bottom) / 2 - rowCss / 2) <= TOLERANCE / zoom);
    if (!layoutLogged) {
      layoutLogged = true;
      await log(`RESULT ${JSON.stringify({ layout: layoutDiagnostics() })}`);
    }
    result.checks.noFight = !lights.frameWatchOff;
    result.pass = Object.values(result.checks).every((value) => value !== false);
    await log(`STEP ${name}`);
    await sleep(600);
    return result;
  }

  async function act(action) {
    await invoke("e2e_window_action", { action });
  }

  /** From 100%, one press per stop of `APP_ZOOM_STEPS` (services/app-zoom.ts). */
  async function zoomTo(percent) {
    pressZoom("0");
    await sleep(200);
    const up = [110, 125, 150, 175, 200].filter((step) => step <= percent).length;
    const down = [90, 80].filter((step) => step >= percent).length;
    for (let i = 0; i < up; i += 1) {
      pressZoom("=");
      await sleep(150);
    }
    for (let i = 0; i < down; i += 1) {
      pressZoom("-");
      await sleep(150);
    }
  }

  async function run() {
    await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
    await sleep(3000);
    await log("START");
    const results = [];
    const step = async (name) => {
      const result = await measure(name);
      results.push(result);
      await log(`RESULT ${JSON.stringify(result)}`);
    };

    for (const percent of [100, 110, 125, 150, 175, 200, 80]) {
      await zoomTo(percent);
      await step(`zoom-${percent}`);
    }

    await zoomTo(150);
    await act("resize:1100:760");
    await step("150-after-resize");
    await zoomTo(100);
    await step("100-after-resize");
    await zoomTo(200);
    await step("200-after-resize");

    await zoomTo(150);
    await act("zoom");
    await step("150-titlebar-double-click");
    await act("zoom");
    await step("150-titlebar-double-click-back");

    await act("fullscreen");
    await sleep(2500);
    await step("150-full-screen");
    await act("fullscreen");
    await sleep(2500);
    await step("150-after-full-screen");

    await act("hide");
    await sleep(1200);
    await act("show");
    await sleep(1200);
    await step("150-after-switching-apps");

    await act("resize:1440:960");
    await zoomTo(100);
    await step("back-to-100");

    const failures = results.filter((result) => result.pass === false).map((result) => result.name);
    await log(`RESULT ${JSON.stringify({ summary: true, failures })}`);
    await log(failures.length ? "DONE FAIL" : "DONE PASS");
  }

  if (window.__LANTERN_ZOOM_E2E_AUTO) {
    run().catch(async (error) => {
      await log(`RESULT ${JSON.stringify({ error: String(error && error.stack ? error.stack : error) })}`);
      await log("DONE FAIL");
    });
  }
})();
