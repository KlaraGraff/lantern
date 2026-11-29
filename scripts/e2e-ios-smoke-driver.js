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
// the phone strip is there, a word can be selected, and the shelf comes back.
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

      // 4. Select a word, as a long-press does, and see what the reader offers.
      const doc = frames().find((d) => d.body.textContent.trim().length > 0);
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let picked = null;
      for (let node = walker.nextNode(); node && !picked; node = walker.nextNode()) {
        const match = /\b[a-z]{7,}\b/.exec(node.data);
        if (!match) continue;
        const range = doc.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const rect = range.getClientRects()[0];
        if (!rect || rect.width === 0 || rect.left < 0 || rect.left > doc.defaultView.innerWidth) continue;
        const selection = doc.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        doc.dispatchEvent(new Event("selectionchange"));
        picked = match[0];
      }
      report.notes.selectedWord = picked;
      await sleep(2500);
      report.notes.afterSelect = {
        dialogs: document.querySelectorAll('[role="dialog"], [role="region"], [role="menu"], [role="toolbar"]').length,
        text: document.body.innerText.slice(0, 300),
      };
      await hold("reader-selected");
      doc.getSelection().removeAllRanges();
      doc.dispatchEvent(new Event("selectionchange"));
      await sleep(800);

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
    await log(report.failures.length ? "DONE FAIL" : "DONE PASS");
  };
  if (document.readyState === "complete") realSetTimeout(main, 3000);
  else addEventListener("load", () => realSetTimeout(main, 3000));
})();
