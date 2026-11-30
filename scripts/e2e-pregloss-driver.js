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
//
// Sentence translations (英文书难句译文), the same two places: an empty
// `[data-sentence-gloss]` (its card JSON) with the Chinese line in
// `data-sentence-gloss-text`, drawn by `::before`, `display: block`, right
// before its sentence. A tap opens `[data-sentence-gloss-card]` with 这句我懂 /
// 详细讲讲 (I get this one / Explain more); 这句我懂 takes the line away.
//
// Real-model mode (`LANTERN_E2E_ANTHROPIC_API_KEY=… scripts/e2e-pregloss-macos.sh`,
// seeded by `e2e_pregloss_real_phase`): the background AI profile is
// `e2e-real-relay`, the answers come from a real model, so the checks are
// structural only. Nothing is compared with the fixture's answer list; a
// word must not be glossed twice in one chapter, every translation line must
// hold Chinese, the lines must be at most half the sentences on the page,
// and the waits are longer.
//
// Last, the interface goes English (setting `language` and the
// `lantern-language` cache, then a reload) and a pregloss card's footer
// buttons must sit on one line.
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
  const SENTENCE = "[data-sentence-gloss]";
  const SENTENCE_CARD = "[data-sentence-gloss-card]";
  const SENTENCE_KNOW = ["这句我懂", "I get this one"];
  const SENTENCE_EXPLAIN = ["详细讲讲", "Explain more"];
  const LANGUAGE_CACHE = "lantern-language";
  // The profile `e2e_pregloss_real_phase` seeds; `steps.mode` looks for it.
  const REAL_PROFILE = "e2e-real-relay";
  const MAX_SENTENCE_SHARE = 0.5;
  const HAN = /\p{Script=Han}/u;
  let real = Boolean(config.real);

  /**
   * Sentences in the book text on the page, roughly as
   * `commands::sentence_gloss::split_sentences` cuts them: one per
   * paragraph end, and one per `.`/`!`/`?` before a capital.
   */
  function sentenceCount(kind) {
    const roots = kind === "text"
      ? [document.querySelector(".text-book-reader article")]
      : [...document.querySelectorAll("foliate-view")].flatMap((view) => (view.renderer?.getContents?.() ?? []).map(({ doc }) => doc?.body));
    let count = 0;
    for (const root of roots) {
      for (const block of root?.querySelectorAll("p") ?? []) {
        count += block.textContent.trim().split(/[.!?…]["'”’)\]]*\s+(?=["'“‘(]?[A-Z0-9])/).filter((part) => part.trim()).length;
      }
    }
    return count;
  }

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

  /** Every sentence translation line of one book, like `glossElements`. */
  function sentenceElements(kind) {
    if (kind === "text") {
      return [...document.querySelectorAll(`.text-book-reader ${SENTENCE}`)].map((element) => ({ element, frame: null }));
    }
    const found = [];
    for (const view of document.querySelectorAll("foliate-view")) {
      for (const { doc } of view.renderer?.getContents?.() ?? []) {
        const frame = doc?.defaultView?.frameElement ?? null;
        for (const element of doc?.querySelectorAll?.(SENTENCE) ?? []) found.push({ element, frame });
      }
    }
    return found;
  }

  /** What a line's `data-sentence-gloss` JSON says (key and sentence), or {}. */
  function sentencePayload(element) {
    try {
      return JSON.parse(element.getAttribute("data-sentence-gloss")) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * The book text right after a translation line: its first character's box
   * (same coordinates as the line's own), and the first characters of what
   * follows with whitespace dropped, to compare with the sentence's.
   */
  function textAfter(line, length) {
    const doc = line.ownerDocument;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    walker.currentNode = line;
    let rect = null;
    let text = "";
    for (let node = walker.nextNode(); node && text.length < length; node = walker.nextNode()) {
      if (node.parentElement?.closest(SENTENCE)) continue;
      for (let i = 0; i < node.data.length && text.length < length; i += 1) {
        if (/\s/.test(node.data[i])) continue;
        if (!rect) {
          const range = doc.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          rect = range.getBoundingClientRect();
        }
        text += node.data[i];
      }
    }
    return { rect, text };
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
      // A translated sentence takes its words' glosses away on purpose, so a
      // block with a translation line counts as handled.
      chapter.placed ||= Boolean(block.querySelector("[data-pregloss-key], [data-pregloss], [data-sentence-gloss]"));
      chapters.set(heading, chapter);
    }
    return [...chapters].filter(([, chapter]) => chapter.candidates && !chapter.placed).map(([name]) => name);
  }

  const steps = {};

  /** Whether this run is the real-model one (see the header). */
  steps.mode = async () => {
    if (config.real === undefined) {
      real = (await invoke("get_setting", { key: "ai_background_profile_id" }).catch(() => null)) === REAL_PROFILE;
    }
    return { real };
  };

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
  steps.waitForGlosses = async ({ kind, ms = real ? 240_000 : 120_000, settle = real ? 8000 : 2000 }) => {
    const end = Date.now() + ms;
    let count = 0;
    let since = Date.now();
    for (;;) {
      const now = glossElements(kind).length;
      if (now !== count) {
        count = now;
        since = Date.now();
      }
      if (count > 0 && Date.now() - since >= settle) break;
      if (Date.now() > end) {
        if (count === 0) return null;
        break;
      }
      await sleep(250);
    }
    await sleep(500);
    const entries = glossElements(kind);
    const glosses = entries.map(describe);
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
    if (real) {
      // Which words the model picks is its business: no answer list.
      checks.real = true;
      checks.unknown = [];
      checks.chaptersWithoutGlosses = [];
      const seen = new Map();
      entries.forEach(({ element }, index) => {
        const doc = element.ownerDocument;
        const words = seen.get(doc) ?? new Map();
        const word = glosses[index].word.trim().toLowerCase();
        words.set(word, (words.get(word) ?? 0) + 1);
        seen.set(doc, words);
      });
      checks.glossTwice = [...seen.values()].flatMap((words) => [...words].filter(([, times]) => times > 1).map(([word]) => word));
    }
    checks.pass = checks.count > 0 && checks.onScreen > 0 && (real || expected.size > 0)
      && ["unknown", "notDrawn", "notLighter", "underlined", "noCardData", "chaptersWithoutGlosses"]
        .every((key) => checks[key].length === 0)
      && (checks.glossTwice ?? []).length === 0;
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

  /** One translation line as the reader sees it. */
  function describeSentence({ element, frame }) {
    const view = element.ownerDocument.defaultView;
    const own = view.getComputedStyle(element);
    const before = view.getComputedStyle(element, "::before");
    const box = element.getBoundingClientRect();
    const payload = sentencePayload(element);
    const want = String(payload.sentence ?? "").replace(/\s+/g, "").slice(0, 24);
    const after = textAfter(element, want.length || 24);
    const rect = pageRect(element, frame);
    return {
      key: payload.key ?? null,
      sentence: String(payload.sentence ?? "").slice(0, 80),
      translation: element.getAttribute("data-sentence-gloss-text"),
      drawn: before.content,
      display: own.display,
      empty: element.childNodes.length === 0,
      // The line ends at or above the top of the sentence's first letter.
      above: Boolean(after.rect) && box.height > 0 && box.bottom <= after.rect.top + 1,
      lineBottom: r1(box.bottom),
      textTop: after.rect ? r1(after.rect.top) : null,
      beforeSentence: want.length > 0 && after.text === want,
      onScreen: onScreen(rect),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  }

  /**
   * Waits for translation lines, then for their number to hold still for two
   * seconds, like `waitForGlosses`. Null when none came in `ms`.
   */
  steps.waitForSentences = async ({ kind, ms = real ? 240_000 : 90_000, settle = real ? 8000 : 2000 }) => {
    const end = Date.now() + ms;
    let count = 0;
    let since = Date.now();
    for (;;) {
      const now = sentenceElements(kind).length;
      if (now !== count) {
        count = now;
        since = Date.now();
      }
      if (count > 0 && Date.now() - since >= settle) break;
      if (Date.now() > end) {
        if (count === 0) return null;
        break;
      }
      await sleep(250);
    }
    await sleep(300);
    const lines = sentenceElements(kind).map(describeSentence);
    const checks = {
      count: lines.length,
      onScreen: lines.filter((line) => line.onScreen).length,
      // WebView2 resolves `attr()` in the computed `content`, WKWebView may not.
      notDrawn: lines.filter((line) => !line.translation || ["", "none", "normal"].includes(line.drawn)).map((line) => line.sentence),
      notBlock: lines.filter((line) => line.display !== "block").map((line) => `${line.sentence}: ${line.display}`),
      notEmpty: lines.filter((line) => !line.empty).map((line) => line.sentence),
      notAbove: lines.filter((line) => !line.above).map((line) => `${line.sentence}: line ends ${line.lineBottom}, text starts ${line.textTop}`),
      notBeforeSentence: lines.filter((line) => !line.beforeSentence).map((line) => line.sentence),
      noKey: lines.filter((line) => !line.key).map((line) => line.sentence),
    };
    if (real) {
      checks.real = true;
      checks.noChinese = lines.filter((line) => !HAN.test(line.translation ?? "")).map((line) => line.sentence);
      checks.sentences = sentenceCount(kind);
      checks.tooMany = checks.count > Math.floor(checks.sentences * MAX_SENTENCE_SHARE)
        ? [`${checks.count} lines for ${checks.sentences} sentences`] : [];
    }
    checks.pass = checks.count > 0 && checks.onScreen > 0
      && ["notDrawn", "notBlock", "notEmpty", "notAbove", "notBeforeSentence", "noKey"].every((key) => checks[key].length === 0)
      && (checks.noChinese ?? []).length === 0 && (checks.tooMany ?? []).length === 0;
    return { lines, checks };
  };

  /** The first translation line on screen: its key, and where to tap it. */
  steps.sentenceTarget = ({ kind }) => {
    const entry = sentenceElements(kind).find(({ element, frame }) => onScreen(pageRect(element, frame)));
    if (!entry) return null;
    const rect = pageRect(entry.element, entry.frame);
    return {
      key: sentencePayload(entry.element).key ?? null,
      translation: entry.element.getAttribute("data-sentence-gloss-text"),
      point: { x: r1(rect.left + rect.width / 2), y: r1(rect.top + rect.height / 2) },
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  };

  /** The tap on a translation line as a click event (macOS has no input path). */
  steps.sentenceTap = ({ kind }) => {
    const entry = sentenceElements(kind).find(({ element, frame }) => onScreen(pageRect(element, frame)));
    if (!entry) return null;
    const { element } = entry;
    const view = element.ownerDocument.defaultView;
    const { inner } = pageRect(element, entry.frame);
    const target = steps.sentenceTarget({ kind });
    element.dispatchEvent(new view.MouseEvent("click", {
      bubbles: true, cancelable: true, composed: true, view, clientX: inner.x, clientY: inner.y, button: 0, detail: 1,
    }));
    return target;
  };

  const sentenceCard = () => document.querySelector(SENTENCE_CARD);
  const buttonLabels = (element) => [...element.querySelectorAll("button")].map((button) => button.innerText.trim()).filter(Boolean);

  /** Waits for the sentence card and checks its two buttons. */
  steps.waitForSentenceCard = async ({ translation }) => {
    const element = await waitFor(sentenceCard, `${SENTENCE_CARD} (SentenceGlossCard's root) after tapping a translation line`, 15_000);
    await sleep(600);
    const text = element.innerText;
    const labels = buttonLabels(element);
    const { left, top, width, height } = element.getBoundingClientRect();
    const checks = {
      know: labels.some((label) => SENTENCE_KNOW.includes(label)),
      explain: labels.some((label) => SENTENCE_EXPLAIN.includes(label)),
      onScreen: onScreen({ left, top, width, height }),
    };
    checks.pass = Object.values(checks).every(Boolean);
    return {
      text: text.slice(0, 300),
      labels,
      translationShown: Boolean(translation) && text.includes(translation),
      rect: { left: r1(left), top: r1(top), width: r1(width), height: r1(height) },
      checks,
    };
  };

  /** Escape on the sentence card; whether it went (not a failure if not). */
  steps.closeSentenceCard = async () => {
    if (!sentenceCard()) return true;
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    try {
      await waitFor(() => !sentenceCard(), "the sentence card to close", 3000);
      return true;
    } catch {
      return false;
    }
  };

  /** Presses 这句我懂 on the open sentence card; the tapped line must go. */
  steps.sentenceKnow = async ({ kind, key }) => {
    const element = sentenceCard();
    if (!element) throw new Error(`no ${SENTENCE_CARD} open to press ${SENTENCE_KNOW[0]} on`);
    const button = [...element.querySelectorAll("button")].find((item) => SENTENCE_KNOW.includes(item.innerText.trim()));
    if (!button) throw new Error(`the sentence card has no ${SENTENCE_KNOW.join(" / ")} button: ${JSON.stringify(buttonLabels(element))}`);
    if (!key) throw new Error("the tapped line has no key in its data-sentence-gloss JSON");
    const start = Date.now();
    button.click();
    await waitFor(() => !sentenceElements(kind).some(({ element: line }) => sentencePayload(line).key === key),
      `the line to go within 10 s after ${SENTENCE_KNOW[0]}`, 10_000);
    return { ms: Date.now() - start, cardClosed: !sentenceCard(), linesLeft: sentenceElements(kind).length };
  };

  /**
   * Switches the interface to English the way the settings page stores it:
   * the `language` setting and its `lantern-language` cache. Takes effect on
   * the reload the caller does next; back on the shelf first, so the reload
   * lands where the driver runs.
   */
  steps.useEnglish = async () => {
    await invoke("set_setting", { key: "language", value: "en" });
    localStorage.setItem(LANGUAGE_CACHE, "en");
    if (location.pathname !== "/") {
      history.pushState({}, "", "/");
      dispatchEvent(new PopStateEvent("popstate"));
      await sleep(1000);
    }
    return { stored: await invoke("get_setting", { key: "language" }), lang: document.documentElement.lang };
  };

  /** The open pregloss card's footer: English labels, all on one line. */
  steps.cardFooter = () => {
    const element = card();
    if (!element) throw new Error("no pregloss card open");
    const buttons = [...element.querySelectorAll("button")]
      .filter((button) => BUTTONS.some((names) => names.includes(button.innerText.trim())));
    const labels = buttons.map((button) => button.innerText.trim());
    const offsetTops = buttons.map((button) => button.offsetTop);
    const { left, top, width, height } = element.getBoundingClientRect();
    const checks = {
      buttons: buttons.length === BUTTONS.length,
      english: BUTTONS.every(([, english]) => labels.includes(english)),
      oneLine: offsetTops.length > 0 && Math.max(...offsetTops) - Math.min(...offsetTops) <= 2,
    };
    checks.pass = Object.values(checks).every(Boolean);
    return {
      labels,
      offsetTops,
      widths: buttons.map((button) => r1(button.getBoundingClientRect().width)),
      rect: { left: r1(left), top: r1(top), width: r1(width), height: r1(height) },
      checks,
    };
  };

  /** What the page holds when a step gives up. */
  steps.probe = () => ({
    path: location.pathname,
    viewport: { width: innerWidth, height: innerHeight },
    foliateViews: document.querySelectorAll("foliate-view").length,
    textBook: Boolean(document.querySelector(".text-book-reader")),
    epubGlosses: glossElements("epub").length,
    textGlosses: glossElements("text").length,
    epubSentences: sentenceElements("epub").length,
    textSentences: sentenceElements("text").length,
    sentenceCard: Boolean(sentenceCard()),
    language: localStorage.getItem(LANGUAGE_CACHE),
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
  /** Pregloss in one book: glosses, then a tap and the card. */
  const pregloss = async (kind) => {
    const result = { kind };
    report[kind] = result;
    try {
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
  /**
   * Sentence translations in one book: the lines, a tap and the card; in the
   * text book (checked second) 这句我懂 too, as it hides that sentence in
   * every book.
   */
  const sentences = async (kind, came) => {
    const name = `${kind}Sentence`;
    const result = { kind };
    report[name] = result;
    try {
      if (!came) {
        result.status = "no-lines";
        result.page = steps.probe();
        report.failures.push(`${name}: no [data-sentence-gloss] line came`);
        await hold(`sentence-${kind}-none`, 2000);
        return;
      }
      await steps.closeCard().catch(() => {});
      Object.assign(result, await steps.waitForSentences({ kind, ms: 10_000 }));
      await hold(`sentence-${kind}`);
      result.tapped = steps.sentenceTap({ kind });
      if (!result.tapped) throw new Error("no translation line on screen to tap");
      result.card = await steps.waitForSentenceCard(result.tapped);
      await hold(kind === "epub" ? "sentence-card" : "sentence-card-text");
      if (kind === "text") {
        result.know = await steps.sentenceKnow({ kind, key: result.tapped.key });
        await hold("sentence-text-known", 2000);
      } else {
        result.closed = await steps.closeSentenceCard();
      }
      if (!result.checks?.pass) throw new Error(`lines: ${JSON.stringify(result.checks)}`);
      if (!result.card.checks.pass) throw new Error(`card: ${JSON.stringify(result.card.checks)}`);
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.page = steps.probe();
      report.failures.push(`${name}: ${error?.message ?? error}`);
      await hold(`sentence-${kind}-failed`, 2000);
    }
  };
  const book = async (kind) => {
    let came;
    try {
      report[`${kind}Open`] = await steps.open(kind);
      await hold(`${kind}-opened`, 1500);
      // Lines first: a line placed over a sentence takes that sentence's
      // word glosses away, which must not happen under a gloss being tapped.
      came = await steps.waitForSentences({ kind });
    } catch (error) {
      report[kind] = { kind, status: "fail", page: steps.probe() };
      report.failures.push(`${kind}: could not open: ${error?.message ?? error}`);
      await hold(`${kind}-failed`, 2000);
      return;
    }
    await pregloss(kind);
    await sentences(kind, came);
  };
  /** After the reload into English: a pregloss card's footer on one line. */
  const english = async () => {
    const result = {};
    report.english = result;
    try {
      result.open = await steps.open("epub");
      const glosses = await steps.waitForGlosses({ kind: "epub" });
      if (!glosses) throw new Error("no pregloss glosses after switching to English");
      result.tapped = steps.tap({ kind: "epub" });
      result.card = await steps.waitForCard(result.tapped);
      result.footer = steps.cardFooter();
      await hold("pregloss-card-en");
      if (!result.card.checks.pass) throw new Error(`card: ${JSON.stringify(result.card.checks)}`);
      if (!result.footer.checks.pass) throw new Error(`footer: ${JSON.stringify(result.footer)}`);
      await steps.closeCard();
      result.status = "pass";
    } catch (error) {
      result.status = "fail";
      result.page = steps.probe();
      report.failures.push(`english: ${error?.message ?? error}`);
      await hold("english-failed", 2000);
    }
  };
  // The report so far rides across the reload into English here.
  const CARRY = "lantern-e2e-pregloss-report";
  const main = async () => {
    // Only the library window drives; a reader window leaves it alone.
    if (location.pathname.startsWith("/reader")) return;
    let carried = null;
    try {
      carried = sessionStorage.getItem(CARRY);
      sessionStorage.removeItem(CARRY);
    } catch {
      // no session storage: the run cannot have reloaded
    }
    await steps.mode();
    if (carried) {
      Object.assign(report, JSON.parse(carried));
      await log("ENGLISH");
      await english();
    } else {
      await log(real ? "START real" : "START");
      await book("epub");
      await book("text");
      try {
        report.useEnglish = await steps.useEnglish();
        sessionStorage.setItem(CARRY, JSON.stringify(report));
        await log("RELOAD");
        location.reload();
        return;
      } catch (error) {
        report.english = { status: "fail" };
        report.failures.push(`english: could not switch the interface: ${error?.message ?? error}`);
      }
    }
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
