// In-page half of the iOS Simulator smoke check (scripts/e2e-ios-smoke.sh).
// A CI-only debug build carries this file (scripts/e2e-ios-smoke-inject.mjs);
// WKWebView on iOS has no DevTools port, so the steps run by themselves and
// report through the app log (`log_webview_warning`, scope `e2e-ios`):
//   STEP <name>   the shell takes a Simulator screenshot, ios-<name>.png
//   RESULT i/n    a piece of the JSON report
//   DONE PASS|FAIL
//
// What it checks is what a reader does first on a phone: the shelf shows the
// seeded books, a book opens and paginates, a page turn moves the location,
// a tapped word opens its menu, and the shelf comes back.
// Uncaught page errors are collected throughout and fail the run.
(() => {
  if (window.__lanternIosSmoke || !window.__LANTERN_IOS_SMOKE_AUTO) return;
  window.__lanternIosSmoke = true;
  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-ios", message }).catch(() => {});
  const hold = async (name, ms = 2500) => {
    await log(`STEP ${name}`);
    await sleep(ms);
  };
  const report = { checks: {}, notes: {}, pageErrors: [], failures: [] };
  addEventListener("error", (event) => report.pageErrors.push(String(event.message ?? event.error).slice(0, 300)));
  addEventListener("unhandledrejection", (event) => report.pageErrors.push(`unhandled: ${String(event.reason?.message ?? event.reason).slice(0, 300)}`));

  async function waitFor(check, what, ms = 60_000) {
    const end = Date.now() + ms;
    for (;;) {
      let value = null;
      try {
        value = check();
      } catch {
        // not there yet
      }
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(250);
    }
  }
  const check = (name, ok, detail) => {
    report.checks[name] = { ok: Boolean(ok), detail };
    if (!ok) report.failures.push(name);
  };

  const view = () => document.querySelector("foliate-view");
  const frames = () => {
    const out = [];
    for (const v of document.querySelectorAll("foliate-view")) {
      for (const { doc } of v.renderer?.getContents?.() ?? []) if (doc?.body) out.push(doc);
    }
    return out;
  };
  const pageText = () => frames().map((doc) => doc.body.textContent).join(" ").replace(/\s+/g, " ").trim();
  const where = () => {
    const last = view()?.lastLocation;
    return last ? { fraction: last.fraction ?? null, section: last.section?.current ?? null, cfi: String(last.cfi ?? "").slice(0, 120) } : null;
  };
  const navigate = async (path) => {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
    await sleep(500);
  };

  const main = async () => {
    try {
      if (window.location.pathname.startsWith("/reader")) return;
      // The Android probe (scripts/e2e-android-probe.js) runs its part first.
      if (window.__lanternBeforeSmoke) await window.__lanternBeforeSmoke.catch(() => {});
      await log("START");
      report.notes.viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
      report.notes.userAgent = navigator.userAgent;

      // 1. The shelf.
      await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
      const list = await invoke("list_books", { limit: 20 });
      const titles = list.books.map((book) => book.title);
      report.notes.books = titles;
      const pride = list.books.find((book) => /pride/i.test(book.title));
      check("library has the seeded book", Boolean(pride), titles);
      await waitFor(() => /pride/i.test(document.body.innerText), "the shelf showing the book", 30_000).catch(() => null);
      check("shelf shows the book title", /pride/i.test(document.body.innerText), document.body.innerText.slice(0, 200));
      check("no horizontal overflow on the shelf", document.documentElement.scrollWidth <= innerWidth + 1, {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
      });
      await hold("shelf");

      // 1b. The floating tab bar: five workspaces on glass, a search button
      // beside it, and a shelf whose last row scrolls clear of it.
      const tabBar = document.querySelector("nav.glass-bar");
      const tabs = tabBar ? [...tabBar.querySelectorAll("button")] : [];
      const glassStyle = tabBar ? getComputedStyle(tabBar) : null;
      const blur = glassStyle ? glassStyle.webkitBackdropFilter || glassStyle.backdropFilter || "" : "";
      check("tab bar shows the five workspaces on glass", tabs.length === 5 && /blur/.test(blur), {
        tabs: tabs.map((tab) => tab.textContent),
        blur,
        background: glassStyle?.backgroundColor ?? null,
      });
      const scroller = document.querySelector("main .overflow-auto");
      if (scroller && tabBar) {
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(800);
        const lastBook = [...scroller.querySelectorAll("[data-book-cover]")].pop()?.closest("button");
        const footer = [...scroller.querySelectorAll("button")].pop();
        const barTop = tabBar.getBoundingClientRect().top;
        check("the shelf's last row scrolls clear of the tab bar", footer && footer.getBoundingClientRect().bottom <= barTop, {
          lastBook: lastBook?.getBoundingClientRect().toJSON() ?? null,
          footer: footer?.getBoundingClientRect().toJSON() ?? null,
          barTop,
        });
        await hold("shelf-end");
        scroller.scrollTop = 0;
      }
      if (tabs[1]) {
        tabs[1].click();
        await sleep(1500);
        check("the 生词本 tab switches the page", tabs[1].getAttribute("aria-current") === "page" && tabs[0].getAttribute("aria-current") !== "page", document.querySelector("h1")?.textContent ?? null);
        await hold("tab-learn");
        tabs[0].click();
        await sleep(1500);
      }

      // 2. Open the book.
      await navigate(`/reader/${pride.id}`);
      await waitFor(() => pageText().length > 200, "the chapter text", 90_000);
      await sleep(2500);
      const before = { location: where(), text: pageText().slice(0, 160) };
      report.notes.opened = before;
      check("book opens and shows text", before.text.length > 0, before.text);
      check("no horizontal overflow in the reader", document.documentElement.scrollWidth <= innerWidth + 1, {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
      });
      // The one-time tap-zone guide covers the first open on a phone.
      const guide = await waitFor(
        () => [...document.querySelectorAll('body > [role="button"]')].find((el) => el.className.includes("fixed")),
        "the tap-zone guide",
        8_000,
      ).catch(() => null);
      report.notes.zoneGuide = Boolean(guide);
      if (guide) {
        await hold("reader-guide");
        guide.click();
        await sleep(800);
        check("the tap-zone guide goes away when tapped", !guide.isConnected, null);
      }
      await hold("reader");

      // 3. Turn pages.
      for (let i = 0; i < 3; i += 1) {
        await view().next();
        await sleep(900);
      }
      const after = { location: where(), text: pageText().slice(0, 160) };
      report.notes.afterTurn = after;
      check(
        "page turn moves the location",
        JSON.stringify(before.location) !== JSON.stringify(after.location) || before.text !== after.text,
        { before: before.location, after: after.location },
      );
      await hold("reader-turned");

      // 4. Tap a word: on a phone the tap opens the word menu (role="menu", with
      // a dictionary glance); a sheet or card counts too.
      const doc = frames().find((d) => d.body.textContent.trim().length > 0);
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const frameRect = doc.defaultView.frameElement.getBoundingClientRect();
      let picked = null;
      for (let node = walker.nextNode(); node && !picked; node = walker.nextNode()) {
        const re = /\b[a-z]{7,}\b/g;
        for (let match = re.exec(node.data); match && !picked; match = re.exec(node.data)) {
          const range = doc.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const rect = range.getClientRects()[0];
          if (!rect || rect.width === 0) continue;
          const hostX = frameRect.left + rect.left + rect.width / 2;
          if (hostX < innerWidth * 0.1 || hostX > innerWidth * 0.9) continue; // on this page, not the next
          picked = { word: match[0], x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, element: node.parentElement };
        }
      }
      report.notes.tappedWord = picked?.word ?? null;
      const before4 = document.querySelectorAll('[role="menu"], [role="dialog"], [role="region"]').length;
      if (picked) {
        const view = doc.defaultView;
        const at = { bubbles: true, cancelable: true, composed: true, view, clientX: picked.x, clientY: picked.y, button: 0, detail: 1 };
        picked.element.dispatchEvent(new view.MouseEvent("click", at));
      }
      const cards = () => [...document.querySelectorAll('[role="menu"], [role="dialog"], [role="region"]')];
      const card = await waitFor(() => cards().length > before4 && cards().at(-1), "the word's card", 20_000).catch(() => null);
      await sleep(1500);
      report.notes.afterTap = { before: before4, after: cards().length, card: card ? (card.textContent || "").replace(/\s+/g, " ").slice(0, 300) : null };
      check("tapping a word opens its card", Boolean(card), report.notes.afterTap);
      check("the card fits the screen", card ? (() => {
        const r = card.getBoundingClientRect();
        return r.left >= -1 && r.right <= innerWidth + 1;
      })() : false, card ? card.getBoundingClientRect().toJSON() : null);
      await hold("reader-word-card", 4000);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(1000);

      // 4b. The raised chrome floats as capsules and a tray; the assistant
      // rises in a bottom sheet, and dragging its grabber down puts it away.
      // Afterwards the page must still turn — neither may keep the touches.
      const labelled = (...labels) => [...document.querySelectorAll("button")].filter((el) => labels.includes(el.getAttribute("aria-label")));
      labelled("调出控件", "Show controls")[0]?.click();
      await sleep(900);
      const aiCapsule = labelled("问 AI", "Ask AI").find((el) => el.classList.contains("glass-bar"));
      check("the raised chrome shows the floating capsules", Boolean(aiCapsule && getComputedStyle(aiCapsule).visibility !== "hidden" && !aiCapsule.closest("[inert]")), null);
      await hold("reader-chrome");
      aiCapsule?.click();
      const sheet = await waitFor(() => document.querySelector('[data-sheet-detent][role="dialog"]'), "the assistant sheet", 8_000).catch(() => null);
      await sleep(900);
      check("the assistant opens as a half-height sheet", sheet?.getAttribute("data-sheet-detent") === "half"
        && sheet.getBoundingClientRect().top > innerHeight * 0.3, sheet ? sheet.getBoundingClientRect().toJSON() : null);
      await hold("reader-ai-sheet");
      const handle = sheet?.querySelector("[data-sheet-handle]");
      if (handle) {
        const r = handle.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const fire = (type, y) => handle.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", isPrimary: true, clientX: x, clientY: y }));
        fire("pointerdown", r.top + 8);
        for (let step = 1; step <= 6; step += 1) {
          fire("pointermove", r.top + 8 + step * 50);
          await sleep(30);
        }
        fire("pointerup", r.top + 308);
      }
      await sleep(1200);
      check("dragging the sheet down closes it", !document.querySelector('[data-sheet-detent][role="dialog"]'), null);
      const beforeTurn = where();
      await view().next();
      await sleep(900);
      check("the page still turns after the sheet closes", JSON.stringify(beforeTurn) !== JSON.stringify(where()), { before: beforeTurn, after: where() });
      const centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      check("nothing hidden sits over the page", Boolean(centre?.closest(".reader-page-viewport")), centre ? centre.outerHTML.slice(0, 160) : null);
      await hold("reader-after-sheet");

      // 5. Back to the shelf; the position should be kept.
      const saved = where();
      await navigate("/");
      await waitFor(() => !document.querySelector("foliate-view") && /pride/i.test(document.body.innerText), "the shelf again", 20_000);
      check("back to the shelf", true, null);
      await hold("shelf-again");
      await navigate(`/reader/${pride.id}`);
      await waitFor(() => pageText().length > 200 && where(), "the chapter text again", 60_000);
      await sleep(2500);
      const reopened = where();
      report.notes.reopened = { saved, reopened };
      check(
        "reopening keeps the reading position",
        saved && reopened && Math.abs((saved.fraction ?? 0) - (reopened.fraction ?? 0)) < 0.02,
        { saved, reopened },
      );
      await hold("reader-reopened");
      await navigate("/");
      await sleep(1500);

      // 6. Settings: the root list with its icon tiles, the haptics switch in
      //    通用, and a −/+ stepper in 阅读偏好 that moves the number and back.
      const openSettingsAt = (detail) => window.dispatchEvent(new CustomEvent("open-settings", { detail }));
      openSettingsAt("root");
      await waitFor(() => document.querySelector('[role="dialog"] button[data-haptic]'), "the settings list", 15_000);
      await hold("settings-root");
      openSettingsAt("general");
      const hapticsSwitch = await waitFor(
        () => [...document.querySelectorAll('[role="dialog"] [role="switch"]')]
          .find((el) => /haptic|触感/i.test(el.getAttribute("aria-label") ?? "")),
        "the haptics switch",
        15_000,
      ).catch(() => null);
      check("settings has the haptics switch", Boolean(hapticsSwitch), null);
      await hold("settings-general");
      openSettingsAt("reading");
      const plus = await waitFor(() => document.querySelector('[role="dialog"] button[aria-label$=" +"]'), "a stepper", 15_000);
      const field = plus.parentElement.querySelector("input");
      const startValue = Number(field.value);
      plus.click();
      await sleep(600);
      const raised = Number(field.value);
      plus.parentElement.querySelector('button[aria-label$=" −"]').click();
      await sleep(600);
      check("a settings stepper steps up and back", raised > startValue && Number(field.value) === startValue, {
        startValue, raised, back: field.value,
      });
      await hold("settings-reading");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(400);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(800);
    } catch (error) {
      report.failures.push(`${error?.message ?? error} | ${String(error?.stack ?? "").slice(0, 300)}`);
      report.notes.page = { path: window.location.pathname, text: document.body?.innerText.slice(0, 300) };
      await hold("failed", 2000);
    }
    check("no uncaught page errors", report.pageErrors.length === 0, report.pageErrors);
    const text = JSON.stringify(report);
    const size = 3500;
    const count = Math.ceil(text.length / size);
    for (let index = 0; index < count; index += 1) {
      await log(`RESULT ${index + 1}/${count} ${text.slice(index * size, (index + 1) * size)}`);
    }
    if (window.__lanternAfterSmoke) {
      const books = await invoke("list_books", { limit: 20 }).catch(() => null);
      const pride = books?.books.find((book) => /pride/i.test(book.title));
      await window.__lanternAfterSmoke(pride?.id ?? null);
    }
    await log(report.failures.length ? "DONE FAIL" : "DONE PASS");
  };
  if (document.readyState === "complete") realSetTimeout(main, 3000);
  else addEventListener("load", () => realSetTimeout(main, 3000));
})();
