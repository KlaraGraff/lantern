// In-page half of the real-app pregloss check (英文书难词预注). It runs inside
// the app's own webview and asks nothing of the page but what a reader sees:
// a book on the shelf, small glosses above hard words, and the card a tap on
// one opens.
//
// Windows (scripts/e2e-pregloss.mjs) evaluates this file over WebView2's
// DevTools port and calls the steps one by one, tapping with real input.
// macOS (scripts/e2e-pregloss-macos.sh) has no DevTools for WKWebView, so its
// CI-only build carries this file with `window.__LANTERN_PREGLOSS_E2E.auto`
// set (scripts/e2e-pregloss-inject.mjs) and the steps run by themselves,
// reporting through the app log (`log_webview_warning`, scope `e2e-pregloss`).
//
// `window.__LANTERN_PREGLOSS_E2E.expected` is what the stand-in AI service
// answers (tests/fixtures/e2e/pregloss-answer.json): every gloss drawn must be
// one of those words with that meaning.
//
// Two books, the same contract for both:
//   epub  glosses inside the chapter's foliate frame;
//   text  glosses in the main document, inside `.text-book-reader`.
// A gloss is `ruby[data-passive-vocab-root][data-passive-vocab-kind="pregloss"]`
// with its meaning in `data-passive-vocab-ruby-text`, drawn by `::before`; a
// tap on it opens a dialog labelled `learningCard.pregloss.title`.
(() => {
  if (window.__lanternPreglossE2E) return;
  const config = window.__LANTERN_PREGLOSS_E2E ?? {};
  const expected = new Map((config.expected ?? []).map((item) => [item.quote.toLowerCase(), item]));
  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const r1 = (value) => Math.round(value * 10) / 10;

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

  const GLOSS = 'ruby[data-passive-vocab-root][data-passive-vocab-kind="pregloss"]';
  const CARD_TITLES = ["预注", "Pregloss"];
  const BUTTONS = [
    ["这个我会", "I know this"],
    ["加入生词本", "Add to vocabulary"],
    ["详细讲讲", "Explain more"],
  ];

  /**
   * Every pregloss gloss of one book, with the frame it sits in (null for the
   * main document). foliate's paginator keeps its frames in a closed shadow
   * root, so they are reached through the view's own `renderer.getContents()`.
   */
  function glossElements(kind) {
    if (kind === "text") {
      return [...document.querySelectorAll(`.text-book-reader ${GLOSS}`)].map((element) => ({ element, frame: null }));
    }
    const found = [];
    for (const view of document.querySelectorAll("foliate-view")) {
      for (const { doc } of view.renderer?.getContents?.() ?? []) {
        const frame = doc?.defaultView?.frameElement ?? null;
        for (const element of doc?.querySelectorAll?.(GLOSS) ?? []) found.push({ element, frame });
      }
    }
    return found;
  }

  /** Where an element is on the page, frame offset included. */
  function pageRect(element, frame) {
    const inner = element.getBoundingClientRect();
    const outer = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
    return {
      left: r1(outer.left + inner.left),
      top: r1(outer.top + inner.top),
      width: r1(inner.width),
      height: r1(inner.height),
      inner: { x: inner.left + inner.width / 2, y: inner.top + inner.height / 2 },
    };
  }

  const onScreen = (rect) =>
    rect.width > 0 && rect.left >= 0 && rect.top >= 0 && rect.left + rect.width <= innerWidth && rect.top + rect.height <= innerHeight;

  function describe({ element, frame }) {
    const view = element.ownerDocument.defaultView;
    const before = view.getComputedStyle(element, "::before");
    const own = view.getComputedStyle(element);
    const rect = pageRect(element, frame);
    return {
      word: element.textContent,
      gloss: element.getAttribute("data-passive-vocab-ruby-text"),
      data: element.getAttribute("data-pregloss"),
      drawn: before.content,
      glossOpacity: Number(before.opacity),
      // The main document's Tailwind preflight gives every element a solid
      // border of width 0, so a border only counts with a width.
      underline: own.textDecorationLine.includes("underline")
        || (own.borderBottomStyle !== "none" && parseFloat(own.borderBottomWidth) > 0),
      onScreen: onScreen(rect),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  }

  /**
   * Text book: the headings of chapters that show a word the stand-in AI
   * glosses on screen but got no pregloss placed at all (drawn, or held back
   * by the per-screen cap as a plain `[data-pregloss-key]` span). A text
   * book's pregloss sections are its chapters, so this is a chapter the
   * reader never asked for while it is on screen.
   */
  function chaptersWithoutGlosses() {
    const article = document.querySelector(".text-book-reader article");
    if (!article) return [];
    const chapters = new Map();
    let heading = "(before the first heading)";
    for (const block of article.querySelectorAll("h1, h2, h3, p")) {
      if (/^H[1-3]$/.test(block.tagName)) {
        heading = block.textContent.trim();
        continue;
      }
      const { top, bottom, left, right } = block.getBoundingClientRect();
      if (bottom <= 0 || top >= innerHeight || right <= 0 || left >= innerWidth) continue;
      const chapter = chapters.get(heading) ?? { candidates: false, placed: false };
      const text = block.textContent.toLowerCase();
      chapter.candidates ||= [...expected.keys()].some((quote) => text.includes(quote));
      chapter.placed ||= Boolean(block.querySelector("[data-pregloss-key], [data-pregloss]"));
      chapters.set(heading, chapter);
    }
    return [...chapters].filter(([, chapter]) => chapter.candidates && !chapter.placed).map(([name]) => name);
  }

  const steps = {};

  steps.books = async () => {
    await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
    const page = await invoke("list_books", { limit: 10 });
    return page.books.map((book) => ({ id: book.id, title: book.title, format: book.format }));
  };

  /** Opens the EPUB (`epub`) or the plain-text book (`text`), from the shelf. */
  steps.open = async (kind) => {
    const books = await steps.books();
    const book = books.find((item) => (kind === "epub" ? item.format === "epub" : item.format !== "epub"));
    if (!book) throw new Error(`no ${kind} book on the shelf: ${JSON.stringify(books)}`);
    if (location.pathname !== "/") {
      history.pushState({}, "", "/");
      dispatchEvent(new PopStateEvent("popstate"));
      await sleep(1500);
    }
    history.pushState({}, "", `/reader/${book.id}`);
    dispatchEvent(new PopStateEvent("popstate"));
    if (kind === "epub") {
      await waitFor(() => [...document.querySelectorAll("foliate-view")].some((view) =>
        (view.renderer?.getContents?.() ?? []).some(({ doc }) => doc?.body?.textContent.includes("Usher"))), "the EPUB chapter", 90_000);
    } else {
      await waitFor(() => document.querySelector(".text-book-reader")?.textContent.includes("Usher"), "the text book", 90_000);
    }
    return { book, viewport: { width: innerWidth, height: innerHeight } };
  };

  /**
   * Waits for glosses, then for their number to hold still for two seconds
   * (cached glosses come first, generated ones after). Returns null, not an
   * error, when none came in `ms`: the caller decides what that means.
   */
  steps.waitForGlosses = async ({ kind, ms = 120_000 }) => {
    const end = Date.now() + ms;
    let count = 0;
    let since = Date.now();
    for (;;) {
      const now = glossElements(kind).length;
      if (now !== count) {
        count = now;
        since = Date.now();
      }
      if (count > 0 && Date.now() - since >= 2000) break;
      if (Date.now() > end) {
        if (count === 0) return null;
        break;
      }
      await sleep(250);
    }
    await sleep(500);
    const glosses = glossElements(kind).map(describe);
    const checks = {
      count: glosses.length,
      onScreen: glosses.filter((gloss) => gloss.onScreen).length,
      unknown: glosses.filter((gloss) => {
        const item = expected.get(gloss.word.trim().toLowerCase());
        return !item || item.gloss !== gloss.gloss;
      }).map((gloss) => `${gloss.word}=${gloss.gloss}`),
      // WebView2 resolves `attr()` in the computed `content`, WKWebView may not.
      notDrawn: glosses.filter((gloss) => !gloss.gloss || ["", "none", "normal"].includes(gloss.drawn)).map((gloss) => gloss.word),
      notLighter: glosses.filter((gloss) => !(gloss.glossOpacity < 1)).map((gloss) => gloss.word),
      underlined: glosses.filter((gloss) => gloss.underline).map((gloss) => gloss.word),
      noCardData: glosses.filter((gloss) => !gloss.data).map((gloss) => gloss.word),
      chaptersWithoutGlosses: kind === "text" ? chaptersWithoutGlosses() : [],
    };
    checks.pass = checks.count > 0 && checks.onScreen > 0 && expected.size > 0
      && ["unknown", "notDrawn", "notLighter", "underlined", "noCardData", "chaptersWithoutGlosses"]
        .every((key) => checks[key].length === 0);
    return { glosses, checks };
  };

  /** The first gloss on screen: its word, and where to tap it. */
  steps.target = ({ kind }) => {
    const entry = glossElements(kind).find(({ element, frame }) => onScreen(pageRect(element, frame)));
    if (!entry) return null;
    const rect = pageRect(entry.element, entry.frame);
    return {
      word: entry.element.textContent,
      gloss: entry.element.getAttribute("data-passive-vocab-ruby-text"),
      point: { x: r1(rect.left + rect.width / 2), y: r1(rect.top + rect.height / 2) },
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  };

  /** The tap as a click event on the gloss (macOS has no input path). */
  steps.tap = ({ kind }) => {
    const entry = glossElements(kind).find(({ element, frame }) => onScreen(pageRect(element, frame)));
    const { element } = entry;
    const view = element.ownerDocument.defaultView;
    const { inner } = pageRect(element, entry.frame);
    element.dispatchEvent(new view.MouseEvent("click", {
      bubbles: true, cancelable: true, composed: true, view, clientX: inner.x, clientY: inner.y, button: 0, detail: 1,
    }));
    return steps.target({ kind });
  };

  const card = () => [...document.querySelectorAll('[role="dialog"]')]
    .find((element) => CARD_TITLES.includes(element.getAttribute("aria-label")));

  /** Waits for the pregloss card and checks it shows the word, its gloss and the three buttons. */
  steps.waitForCard = async ({ word, gloss }) => {
    const element = await waitFor(card, "the pregloss card", 15_000);
    await sleep(600);
    const text = element.innerText;
    const labels = [...element.querySelectorAll("button")].map((button) => button.innerText.trim()).filter(Boolean);
    const { left, top, width, height } = element.getBoundingClientRect();
    const checks = {
      word: text.includes(word.trim()),
      gloss: text.includes(gloss),
      buttons: BUTTONS.every((names) => labels.some((label) => names.includes(label))),
      onScreen: onScreen({ left, top, width, height }),
    };
    checks.pass = Object.values(checks).every(Boolean);
    return { text: text.slice(0, 300), labels, rect: { left: r1(left), top: r1(top), width: r1(width), height: r1(height) }, checks };
  };

  steps.closeCard = async () => {
    if (!card()) return true;
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => !card(), "the card to close", 5000);
    return true;
  };

  /** What the page holds when a step gives up. */
  steps.probe = () => ({
    path: location.pathname,
    viewport: { width: innerWidth, height: innerHeight },
    foliateViews: document.querySelectorAll("foliate-view").length,
    textBook: Boolean(document.querySelector(".text-book-reader")),
    epubGlosses: glossElements("epub").length,
    textGlosses: glossElements("text").length,
    anyRuby: document.querySelectorAll("ruby").length,
    text: document.body.innerText.slice(0, 300),
  });

  window.__lanternPreglossE2E = steps;
  if (!config.auto) return;

  // macOS: run the whole check by itself. Lines in the app log are the only
  // way out, and `STEP` lines are where the shell takes a screenshot: each is
  // held long enough for `screencapture` to see it.
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-pregloss", message }).catch(() => {});
  const hold = async (name, ms = 3000) => {
    await log(`STEP ${name}`);
    await sleep(ms);
  };
  const report = { failures: [] };
  /** One book: glosses, then a tap and the card. */
  const book = async (kind) => {
    const result = { kind };
    report[kind] = result;
    try {
      result.open = await steps.open(kind);
      await hold(`${kind}-opened`, 1500);
      const glosses = await steps.waitForGlosses({ kind });
      if (!glosses) {
        result.status = "no-glosses";
        result.page = steps.probe();
        await hold(`${kind}-no-glosses`, 2000);
        return;
      }
      Object.assign(result, glosses);
      await hold(`${kind}-glosses`);
      // The card is tried even when a gloss check failed, so one run shows both.
      result.tapped = steps.tap({ kind });
      result.card = await steps.waitForCard(result.tapped);
      await hold(`${kind}-card`);
      if (!glosses.checks.pass) throw new Error(`${kind} glosses: ${JSON.stringify(glosses.checks)}`);
      if (!result.card.checks.pass) throw new Error(`${kind} card: ${JSON.stringify(result.card.checks)}`);
      await steps.closeCard();
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.page = steps.probe();
      report.failures.push(`${kind}: ${error?.message ?? error}`);
      await hold(`${kind}-failed`, 2000);
    }
  };
  const main = async () => {
    // Only the library window drives; a reader window leaves it alone.
    if (location.pathname.startsWith("/reader")) return;
    await log("START");
    await book("epub");
    await book("text");
    const text = JSON.stringify(report);
    const size = 3500;
    const count = Math.ceil(text.length / size);
    for (let index = 0; index < count; index += 1) {
      await log(`RESULT ${index + 1}/${count} ${text.slice(index * size, (index + 1) * size)}`);
    }
    await log("DONE");
  };
  if (document.readyState === "complete") realSetTimeout(main, 3000);
  else addEventListener("load", () => realSetTimeout(main, 3000));
})();
