// In-page half of the macOS check of opening books from Finder
// (e2e-open-with.yml, job macos).
//
// On macOS 打开方式 and a drop on the Dock icon send the running app an open
// event (`RunEvent::Opened`), never a second process; `open -a` sends the same
// one. WKWebView has no DevTools port, so the CI-only build carries this file
// (scripts/e2e-open-with-inject.mjs) and it runs the steps inside the page,
// reporting through the app log (`log_webview_warning`, scope
// `e2e-open-with`), which scripts/e2e-open-with-macos.sh follows:
//   OPEN same|other  open the same book under another name, or another book
//   STEP <name>      take a screenshot now
//   RESULT <json>    one check
//   DONE PASS|FAIL
// It does nothing unless the library's setting `e2e_open_with` is `run`, so
// the launch that makes the library is left alone.
//  1. Lantern started by opening a book: the book is imported and open.
//  2. Read half-way, back on the shelf, the same book again under another
//     name: not imported a second time, open where it was left.
//  3. Another book while it runs: imported and open.
(() => {
  if (window.__lanternOpenWithE2E) return;
  window.__lanternOpenWithE2E = true;
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-open-with", message }).catch(() => {});
  const books = async () => (await invoke("list_books", { limit: 100 })).books;
  /** Where the reader is in its book (0–1), or null while it has no place yet. */
  const fraction = () => document.querySelector("foliate-view")?.lastLocation?.fraction ?? null;
  /** Moves the page to `path`, as a link inside it does. */
  const goTo = (path) => {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  };
  let failed = false;
  const result = (name, pass, detail) => {
    if (!pass) failed = true;
    return log(`RESULT ${JSON.stringify({ name, pass, detail })}`);
  };

  /** Polls `check` until it gives something, or gives null after `ms`. */
  async function waitFor(check, ms = 90_000) {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check().catch(() => null);
      if (value) return value;
      if (Date.now() > end) return null;
      await sleep(500);
    }
  }

  async function run() {
    for (let i = 0; i < 200 && !window.__TAURI_INTERNALS__; i += 1) await sleep(50);
    // The library window only: a reader window loads the same page.
    if ((window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main") !== "main") return;
    const switchedOn = await invoke("get_setting", { key: "e2e_open_with" }).catch(() => null);
    if (switchedOn !== "run") return;
    await log("START");

    // 1. Started by opening a book.
    const first = await waitFor(async () => {
      const list = await books();
      return list.length === 1 && location.pathname === `/reader/${list[0].id}` && fraction() !== null ? list[0] : null;
    });
    await result("started by opening a book: imported and open in the reader", Boolean(first), {
      path: location.pathname,
      books: (await books()).map((book) => book.title),
    });
    await log("STEP 1-launched-with-book");
    if (!first) return log("DONE FAIL");

    // 2. The same book again, under another name, after reading half-way.
    await document.querySelector("foliate-view").goToFraction(0.5);
    const kept = await waitFor(async () => {
      const book = await invoke("get_book", { id: first.id });
      return book.progress >= 40 && book.current_cfi ? book : null;
    }, 60_000);
    const leftAt = fraction();
    goTo("/");
    await sleep(2000);
    await log("OPEN same");
    const reopenedAt = await waitFor(async () => {
      if (location.pathname !== `/reader/${first.id}`) return null;
      const at = fraction();
      return at !== null && leftAt !== null && Math.abs(at - leftAt) < 0.02 ? String(at) : null;
    });
    await sleep(2000);
    const count = (await books()).length;
    await result(
      "the same book again: not imported twice, open where it was left",
      Boolean(kept) && Boolean(reopenedAt) && count === 1,
      { progress: kept?.progress ?? null, leftAt, reopenedAt, books: count, path: location.pathname },
    );
    await log("STEP 2-same-book-again");

    // 3. Another book while it runs.
    goTo("/");
    await sleep(1500);
    await log("OPEN other");
    const second = await waitFor(async () => {
      const added = (await books()).filter((book) => book.id !== first.id);
      return added.length === 1 && location.pathname === `/reader/${added[0].id}` ? added[0] : null;
    });
    await result("another book while it runs: imported and open", Boolean(second), {
      path: location.pathname,
      books: (await books()).map((book) => book.title),
    });
    await log("STEP 3-another-book");
    await log(`DONE ${failed ? "FAIL" : "PASS"}`);
  }

  run().catch(async (error) => {
    await result("the driver ran to the end", false, String(error?.stack ?? error).slice(0, 600));
    await log("DONE FAIL");
  });
})();
