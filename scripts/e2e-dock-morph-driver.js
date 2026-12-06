// In-page half of the real-app 「停靠」 check (PR #86). It runs inside the
// app's own webview and needs nothing from the page but what a reader sees:
// a book on the shelf, an answer card, its Ask AI button and the right card.
//
// Windows (scripts/e2e-dock-morph.mjs) evaluates this file over WebView2's
// DevTools port and calls the steps one by one, clicking with real input.
// macOS (scripts/e2e-dock-morph-macos.sh) has no DevTools for WKWebView, so
// its CI-only build carries this file with `window.__LANTERN_DOCK_E2E_AUTO`
// set (scripts/e2e-dock-morph-inject.mjs) and the steps run by themselves,
// reporting through the app log (`log_webview_warning`, scope `e2e-dock`).
//
// What is measured, on every animation frame while the move's stand-in box
// is on screen: the box's drawn rectangle, the fading copy of the answer's
// words, the right card's opacity and the move's own clock. Nothing in the
// app is changed, except in a scrubbed run, which holds the move at fixed
// points to photograph it (see `arm`).
(() => {
  if (window.__lanternDockE2E) return;
  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const r1 = (value) => Math.round(value * 10) / 10;
  const rectOf = (element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return { left: r1(left), top: r1(top), width: r1(width), height: r1(height) };
  };
  const near = (a, b, tolerance = 2) =>
    Boolean(a && b) && ["left", "top", "width", "height"].every((key) => Math.abs(a[key] - b[key]) <= tolerance);
  const opacity = (element) => (element && element.isConnected ? Number(getComputedStyle(element).opacity) : null);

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
      await sleep(200);
    }
  }

  const WORD = "deflated";
  /**
   * The chapter's frame. foliate's paginator keeps its frames in a closed
   * shadow root, so they are reached through the view's own
   * `renderer.getContents()`, as the reader itself reaches them.
   */
  const bookFrame = () => {
    for (const view of document.querySelectorAll("foliate-view")) {
      for (const { doc } of view.renderer?.getContents?.() ?? []) {
        if (doc?.body?.textContent.includes(WORD) && doc.defaultView?.frameElement) return doc.defaultView.frameElement;
      }
    }
    return null;
  };

  /** Where the word is: inside the chapter's frame, and on the page. */
  function wordPoint() {
    const frameElement = bookFrame();
    const doc = frameElement.contentDocument;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(WORD);
      if (at < 0) continue;
      const range = doc.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + WORD.length);
      const rect = range.getClientRects()[0];
      const outer = frameElement.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return { doc, element: node.parentElement, inner: { x, y }, page: { x: r1(outer.left + x), y: r1(outer.top + y) } };
    }
    return null;
  }

  // Buttons are found by a data attribute, never by the icon inside them: the
  // icon set changed once (2026-12-05) and took this check down with it.
  const askButton = () =>
    [...document.querySelectorAll('button[data-action="ask_ai"]')].find((button) =>
      button.closest('[role="dialog"], [role="region"]'),
    );
  const answerCard = () => askButton()?.closest('[role="dialog"], [role="region"]') ?? null;

  /** The right card: the box holding the conversation/chapter tabs. */
  const rightCard = () => document.querySelector('[data-reader-side="right"]');
  /**
   * The move's timing as the design sets it: `--motion-travel` on
   * `--spring-smooth`, read from the tokens and normalised the way the
   * browser reports an animation's easing.
   */
  /** A time token in ms: the engine may hand it back as "440ms" or as "0.44s". */
  const tokenMs = (name) => {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const number = parseFloat(value);
    return /\ds$/.test(value) && !value.endsWith("ms") ? Math.round(number * 1000) : number;
  };
  const designTiming = () => {
    const root = getComputedStyle(document.documentElement);
    const duration = tokenMs("--motion-travel");
    const probe = document.createElement("div");
    let easing = null;
    try {
      easing = probe.animate([], { easing: root.getPropertyValue("--spring-smooth").trim() }).effect.getTiming().easing;
    } catch {
      easing = null;
    }
    return { duration, easing };
  };
  /** How far into the move a scrubbed run is held: its start, quarters, and end. */
  const seekPoints = () => {
    const { duration } = designTiming();
    return [0, 0.25, 0.5, 0.75, 1].map((part) => Math.round(duration * part));
  };
  const rightOpen = () => {
    const card = rightCard();
    return Boolean(card && !card.inert && opacity(card) === 1);
  };

  const MARKER = "E2E simulated answer";
  const steps = {};

  steps.openReader = async () => {
    await waitFor(() => window.__TAURI_INTERNALS__ && document.body?.innerText.trim().length > 0, "the app");
    const page = await invoke("list_books", { limit: 10 });
    const book = page.books[0];
    history.pushState({}, "", `/reader/${book.id}`);
    dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => bookFrame() && wordPoint(), "the chapter text");
    await sleep(2500);
    return { book: book.title, word: wordPoint().page, viewport: { width: innerWidth, height: innerHeight } };
  };

  /** The word's centre on the page, for a real double-click. */
  steps.wordPoint = () => wordPoint()?.page ?? null;

  /** The double-click as events in the chapter's frame (macOS has no input path). */
  steps.doubleClickWord = () => {
    const point = wordPoint();
    const view = point.doc.defaultView;
    const at = { bubbles: true, cancelable: true, composed: true, view, clientX: point.inner.x, clientY: point.inner.y, button: 0 };
    point.element.dispatchEvent(new view.MouseEvent("dblclick", { ...at, detail: 2 }));
    return point.page;
  };

  /** Waits for the answer card with the simulated answer in it. */
  steps.waitForAnswer = async () => {
    await waitFor(() => {
      const button = askButton();
      return button && !button.disabled && answerCard().innerText.includes(MARKER);
    }, "the answer card with the simulated answer", 90_000);
    await sleep(600);
    const card = answerCard();
    const button = askButton();
    const buttonRect = rectOf(button);
    return {
      card: rectOf(card.parentElement ?? card),
      dialog: rectOf(card),
      ask: { x: r1(buttonRect.left + buttonRect.width / 2), y: r1(buttonRect.top + buttonRect.height / 2) },
      text: card.innerText.slice(0, 300),
      rightOpen: rightOpen(),
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    };
  };

  steps.clickAsk = () => {
    askButton().click();
    return true;
  };

  steps.closeRight = async () => {
    const close = rightCard()?.querySelector('button[data-testid="reader-side-close"]');
    close?.click();
    await waitFor(() => !rightOpen(), "the right card to close", 10_000);
    await sleep(800);
    return true;
  };

  let run = null;

  /**
   * Starts watching for the move. Call before the click on Ask AI.
   *
   * `scrub: true` holds the move so it can be photographed at fixed points:
   * the hook's safety timer (the move plus both fades plus 200 ms) is held
   * back while the run lasts, or it would end the move mid-photo. Nothing
   * else is touched; `seek` only sets the two animations' own clocks.
   */
  steps.arm = ({ scrub = false } = {}) => {
    const dialog = answerCard();
    const from = dialog ? rectOf(dialog) : null;
    const state = {
      scrub,
      // useDockMorph's safety timer: the move, both fades, and 200 ms.
      fallbackMs: designTiming().duration + 2 * tokenMs("--motion-exit") + 200,
      from,
      rightOpenBefore: rightOpen(),
      startedAt: performance.now(),
      box: null,
      words: null,
      timing: null,
      samples: [],
      held: [],
      sampling: true,
    };
    const sample = (label) => {
      const { box, words } = state;
      if (!box) return;
      const move = box.getAnimations().find((animation) => animation.effect?.getKeyframes().some((key) => key.transform));
      state.samples.push({
        t: r1(performance.now() - state.startedAt),
        label,
        box: box.isConnected ? rectOf(box) : null,
        boxOpacity: opacity(box),
        words: opacity(words),
        target: opacity(rightCard()),
        clock: move && move.currentTime != null ? r1(Number(move.currentTime)) : null,
        state: move?.playState ?? null,
      });
    };
    state.sample = sample;
    state.observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          // The stand-ins carry data-dock-morph (useDockMorph.ts). Never find
          // them by z-index: the named layers (#301) changed it once and took
          // this check down with it.
          if (node.nodeType !== 1) continue;
          if (node.dataset.dockMorph === "box") state.box = node;
          if (node.dataset.dockMorph === "words") {
            state.words = node;
            // The copy should wear the reader theme's colours, as the card
            // it copies did, not the app's own.
            const accent = (element) => (element ? getComputedStyle(element).getPropertyValue("--color-accent").trim() : null);
            state.wordsTheme = { copy: accent(node), reader: accent(rightCard()) };
          }
        }
      }
      if (state.box && !state.timing) {
        const move = state.box.getAnimations()[0];
        const timing = move?.effect?.getTiming();
        state.timing = timing ? { duration: timing.duration, easing: timing.easing } : null;
        state.pinned = {
          left: r1(parseFloat(state.box.style.left)),
          top: r1(parseFloat(state.box.style.top)),
          width: r1(parseFloat(state.box.style.width)),
          height: r1(parseFloat(state.box.style.height)),
        };
        sample("inserted");
      }
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
    const loop = () => {
      if (!state.sampling) return;
      if (state.box?.isConnected) sample("frame");
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    if (scrub) {
      window.setTimeout = (callback, delay, ...rest) => {
        // The stand-ins' safety timer: past the move and both fades.
        if (Math.abs(delay - state.fallbackMs) <= 1) {
          state.held.push(() => callback(...rest));
          return 0;
        }
        return realSetTimeout(callback, delay, ...rest);
      };
    }
    run = state;
    return { from, rightOpenBefore: state.rightOpenBefore };
  };

  const animations = () => {
    const move = run.box?.getAnimations().find((animation) => animation.effect?.getKeyframes().some((key) => key.transform));
    const leave = run.words?.getAnimations()[0];
    return { move, leave };
  };

  /** Waits for the move to be running (it starts on the first painted frame). */
  steps.waitForMove = async () => {
    await waitFor(() => run.box, "the stand-in box", 10_000);
    await waitFor(() => animations().move?.playState === "running", "the move to start", 5_000);
    return run.samples.length;
  };

  /** Holds the move at `ms` into its run; the words' fade at the same instant. */
  steps.seek = async (ms) => {
    const { move, leave } = animations();
    move.pause();
    move.currentTime = ms;
    if (leave) {
      leave.pause();
      leave.currentTime = Math.min(ms, Number(leave.effect.getTiming().duration));
    }
    await frame();
    await frame();
    run.sample(`seek ${ms}`);
    return run.samples.at(-1);
  };

  /** Lets a held move go on to its end, and gives back the safety timer. */
  steps.release = () => {
    const { move, leave } = animations();
    leave?.play();
    move?.play();
    window.setTimeout = realSetTimeout;
    for (const held of run.held.splice(0)) realSetTimeout(held, designTiming().duration + 500);
    return true;
  };

  /** Waits for the move to end and checks where everything came to rest. */
  steps.finish = async () => {
    const state = run;
    await waitFor(() => state.box && !state.box.isConnected, "the stand-in box to go", 10_000).catch(() => {});
    await sleep(700);
    state.sampling = false;
    state.observer.disconnect();
    window.setTimeout = realSetTimeout;
    const card = rightCard();
    const final = card ? rectOf(card) : null;
    const frames = state.samples.filter((item) => item.label !== "inserted" && item.box);
    // A scrubbed run is judged on its held points, in the order they were
    // set; its free-running frames include the jump back to 0 ms.
    const held = state.samples.filter((item) => item.label.startsWith("seek"));
    const design = designTiming();
    const moving = state.scrub ? held : frames.filter((item) => item.clock != null && item.clock > 0 && item.clock < design.duration);
    const first = state.samples.find((item) => item.box);
    const atEnd = [...frames].reverse().find((item) => item.clock != null && item.clock >= design.duration) ?? frames.at(-1);
    const distance = (item) => Math.hypot(item.box.left - state.pinned.left, item.box.top - state.pinned.top);
    const distances = moving.map(distance);
    const checks = {
      boxAppeared: Boolean(state.box),
      wordsCopyAppeared: Boolean(state.words),
      wordsCopyTheme: state.wordsTheme ?? null,
      wordsCopyKeepsTheme: Boolean(state.wordsTheme?.copy && state.wordsTheme.copy === state.wordsTheme.reader),
      timing: state.timing,
      design,
      timingIsDesign: state.timing?.duration === design.duration && state.timing?.easing === design.easing,
      startsOnAnswerCard: near(first?.box, state.from),
      endsOnRightCard: near(atEnd?.box, state.pinned) && near(state.pinned, final),
      movesTowardRightCard: distances.every((value, index) => index === 0 || value <= distances[index - 1] + 0.5),
      // Closed before: the right card waits unseen under the box until it
      // lands. Open before: the box lands on it, so it stays as it was.
      rightCardDuringMove: moving.every((item) => item.target === (state.rightOpenBefore ? 1 : 0)),
      wordsFaded: state.samples.some((item) => item.words != null && item.words < 0.1) || !state.words?.isConnected,
      standInsGone: Boolean(state.box && !state.box.isConnected && !state.words?.isConnected),
      rightCardShown: rightOpen(),
      answerCardClosed: !answerCard(),
      framesDuringMove: state.scrub ? null : moving.length,
      heldPoints: state.scrub ? held.map((item) => ({ clock: item.clock, box: item.box, words: item.words })) : undefined,
    };
    checks.pass = Boolean(
      checks.boxAppeared && checks.wordsCopyAppeared && checks.wordsCopyKeepsTheme && checks.timingIsDesign && checks.startsOnAnswerCard &&
      checks.endsOnRightCard && checks.movesTowardRightCard && checks.rightCardDuringMove && checks.wordsFaded && checks.standInsGone &&
      checks.rightCardShown && checks.answerCardClosed,
    );
    run = null;
    return {
      scrub: state.scrub,
      rightOpenBefore: state.rightOpenBefore,
      from: state.from,
      to: state.pinned ?? null,
      rightCardFinal: final,
      checks,
      samples: state.samples,
    };
  };

  steps.seekPoints = seekPoints;

  window.__lanternDockE2E = steps;

  if (!window.__LANTERN_DOCK_E2E_AUTO) return;

  // macOS: run the whole check by itself. Lines in the app log are the only
  // way out, and `STEP` lines are where the shell takes a screenshot: each is
  // held long enough for `screencapture` to see it.
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-dock", message }).catch(() => {});
  const hold = async (name, ms = 3000) => {
    await log(`STEP ${name}`);
    await sleep(ms);
  };
  const report = { runs: [], failures: [] };
  /** What the page holds when a step gives up: each frame the reader shows. */
  const probe = () => {
    const frames = [];
    for (const view of document.querySelectorAll("foliate-view")) {
      let contents = null;
      try {
        contents = view.renderer?.getContents?.() ?? null;
      } catch (error) {
        frames.push({ error: String(error) });
      }
      for (const { doc, index } of contents ?? []) {
        let rect = null;
        try {
          rect = wordPoint()?.page ?? null;
        } catch (error) {
          rect = String(error);
        }
        frames.push({
          index,
          hasWord: Boolean(doc?.body?.textContent.includes(WORD)),
          textLength: doc?.body?.textContent.length ?? null,
          frameElement: Boolean(doc?.defaultView?.frameElement),
          url: String(doc?.URL ?? "").slice(0, 80),
          word: rect,
        });
      }
      frames.push({ renderer: Boolean(view.renderer), contents: contents?.length ?? null });
    }
    return {
      path: location.pathname,
      visibility: document.visibilityState,
      viewport: { width: innerWidth, height: innerHeight },
      frames,
      iframes: document.querySelectorAll("iframe").length,
      text: document.body.innerText.slice(0, 300),
    };
  };
  const dock = async (name, { scrub = false } = {}) => {
    steps.doubleClickWord();
    const answer = await steps.waitForAnswer();
    await hold(`${name}-answer`, 2000);
    steps.arm({ scrub });
    if (!scrub) {
      await log(`REC ${name}`);
      await sleep(4000);
    }
    steps.clickAsk();
    await steps.waitForMove();
    if (scrub) {
      for (const ms of seekPoints()) {
        await steps.seek(ms);
        await hold(`${name}-at-${ms}ms`);
      }
      steps.release();
    }
    const result = await steps.finish();
    await hold(`${name}-docked`, 2000);
    report.runs.push({ name, answer, ...result });
    if (!result.checks.pass) report.failures.push(name);
  };
  const main = async () => {
    try {
      // Only the library window drives; a reader window leaves it alone.
      if (location.pathname.startsWith("/reader")) return;
      await log("START");
      // As on Windows: a runner may report reduced motion, under which the
      // app (by design) opens the right card with no move. Note it, then
      // answer that one query as a desktop with animations on would, in this
      // CI-only build, so the move itself can be checked.
      const reduce = "(prefers-reduced-motion: reduce)";
      report.systemReducedMotion = matchMedia(reduce).matches;
      if (report.systemReducedMotion) {
        const realMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query) => {
          const list = realMatchMedia(query);
          if (query.replace(/\s+/g, " ").trim() !== reduce) return list;
          return new Proxy(list, { get: (target, key) => (key === "matches" ? false : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key)) });
        };
      }
      report.open = await steps.openReader();
      await hold("reader");
      await dock("closed-realtime");
      await dock("open-realtime");
      await steps.closeRight();
      await dock("closed-scrub", { scrub: true });
    } catch (error) {
      report.failures.push(`${error?.message ?? error} | ${String(error?.stack ?? "").slice(0, 300)}`);
      report.page = probe();
      await hold("failed", 2000);
    }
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
