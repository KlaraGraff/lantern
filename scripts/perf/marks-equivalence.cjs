// Incremental decorations against the whole-chapter path, side by side.
// Two pages open the same chapter with the same saved words and rules; one runs
// with `reader_incremental_decorations` on, the other with it off. A seeded random
// sequence of changes (add / remove a saved word, change its mastery, add / remove
// a rule) goes to both, each as the notification the app sends; every few steps the
// chapter is compared:
//  - word marks (the body with the gloss wrappers taken out), their stylesheet and
//    the overlay must be identical;
//  - every gloss on the incremental page must belong to a word that should have one
//    now (saved, not mastered, the right stage), and no screen may hold more
//    definitions than the limit;
//  - glosses that differ only by the screen a word was counted on are told apart:
//    the incremental path measures a new word with the glosses in place, a whole
//    install with them taken out. Such a difference is counted and printed (the
//    word, its screen in both layouts, the screen's glosses and the limit). One on
//    a screen where no word changes screen between the two layouts is a bug.
// At the end both pages reopen the chapter — a whole install on each — and must
// then be identical. The gate: no difference other than screen boundaries. An
// overlay that differs only because a gloss differs at a boundary (line
// heights moved) counts with that boundary difference, provided both pages draw
// the same number of annotations. A gloss difference counts as a boundary one
// only when a word that shows a definition changes screen on that screen, and
// the page without the gloss has that screen full.
// usage: node marks-equivalence.cjs <dist-dir> <book.epub> [steps] [seed] [section]
const { chromium, serve, sleep, openReadingBook } = require("./lib.cjs");
const [dist, epub, stepsArg, seedArg, sectionArg] = process.argv.slice(2);
const STEPS = Number(stepsArg || 220), SEED = Number(seedArg || 20261202);

async function open(browser, base, incremental) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => console.error(`pageerror (${incremental ? "incremental" : "whole"}):`, e.message));
  await page.addInitScript((value) => {
    globalThis.__PERF_OVERRIDES__ = { get_setting: (a) => (a.key === "reader_incremental_decorations" ? value : null) };
  }, incremental ? "true" : "false");
  await page.goto(base + "/", { waitUntil: "load" });
  await page.waitForSelector("[data-book-cover]", { timeout: 20000 });
  await sleep(1500);
  await openReadingBook(page);
  await page.evaluate(async (target) => {
    const v = document.querySelector("foliate-view");
    let index = Number(target);
    if (target === "big") { const sizes = v.book.sections.map((s) => s.size || 0); index = sizes.indexOf(Math.max(...sizes)); }
    await v.goTo(index);
  }, sectionArg ?? "big");
  await sleep(2500);
  // The same words and rules on both pages: picked from the chapter in text order.
  await page.evaluate(() => {
    const v = document.querySelector("foliate-view");
    const { doc, index } = v.renderer.getContents()[0];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const picks = []; const seen = new Set();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const re = /[A-Za-z]{5,}/g; let m;
      while ((m = re.exec(node.data))) {
        const w = m[0].toLowerCase();
        if (seen.has(w)) continue;
        seen.add(w);
        const r = doc.createRange(); r.setStart(node, m.index); r.setEnd(node, m.index + m[0].length);
        picks.push({ word: m[0], cfi: v.getCFI(index, r) });
      }
    }
    const now = 1_700_000_000_000;
    const mk = (id, word, cfi, mastery, status) => ({ id, book_id: "book-epub-reading", book_title: "Book", word, normalized_word: word.toLowerCase(), lemma: word.toLowerCase(), language: "en", definition: `n. 释义${id}`, translation: `释义${id}`, phonetic: "/x/", context_sentence: "A sentence.", context_explanation: null, cfi, mastery, review_count: 0, next_review_at: now + 86400000, created_at: now + Number(id.replace(/\D/g, "")), updated_at: now, list_status: status, mastery_source: "manual" });
    const state = { vocab: [], rules: [] };
    globalThis.__PERF_OVERRIDES__.list_vocab_words = () => state.vocab.slice();
    globalThis.__PERF_OVERRIDES__.list_word_marks = () => state.rules.slice();
    globalThis.__PERF_OVERRIDES__.list_word_mark_exceptions = () => [];
    globalThis.__EQ__ = { picks, mk, state };
    window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId: "book-epub-reading" } }));
    window.dispatchEvent(new CustomEvent("word-forms-changed", { detail: { bookId: "book-epub-reading" } }));
  });
  await sleep(1500);
  return page;
}

const apply = (page, op) => page.evaluate((op) => {
  const { picks, mk, state } = globalThis.__EQ__;
  const fire = (name, word) => window.dispatchEvent(new CustomEvent(name, { detail: { bookId: "book-epub-reading", word } }));
  if (op.kind === "add-vocab") {
    const p = picks[op.pick % picks.length];
    if (state.vocab.some((w) => w.cfi === p.cfi)) return;
    state.vocab.unshift(mk(`v${op.step}`, p.word, p.cfi, op.mastery, op.status));
    fire("lookup-record-changed", p.word);
  } else if (op.kind === "remove-vocab" && state.vocab.length) {
    const [gone] = state.vocab.splice(op.pick % state.vocab.length, 1);
    fire("vocab-changed", gone.word);
  } else if (op.kind === "mastery" && state.vocab.length) {
    // A new object, as a fresh list from the backend would be: the page may
    // still hold the old one, and changing it in place would change its past.
    const at = op.pick % state.vocab.length;
    const w = { ...state.vocab[at], mastery: op.mastery, updated_at: state.vocab[at].updated_at + 1 };
    state.vocab[at] = w;
    fire("vocab-changed", w.word);
  } else if (op.kind === "add-rule") {
    const p = picks[op.pick % picks.length];
    const word = p.word.toLowerCase();
    if (state.rules.some((r) => r.normalized_word === word)) return;
    state.rules.push({ id: `r${op.step}`, normalized_word: word, enabled: true, created_at: op.step });
    fire("word-mark-changed", word);
  } else if (op.kind === "remove-rule" && state.rules.length) {
    const [gone] = state.rules.splice(op.pick % state.rules.length, 1);
    fire("word-mark-changed", gone.normalized_word);
  }
}, op);

const LIMIT = 3; // PASSIVE_VOCAB_DEFAULT_LIMIT; the harness stores no setting

const markup = (page) => page.evaluate(() => {
  const v = document.querySelector("foliate-view");
  const { doc, index, overlayer } = v.renderer.getContents()[0];
  const size = Number(v.renderer.size) || 0;
  const screenOf = (rect) => (size > 0 ? Math.floor(rect.left / size) : 0);
  const idOf = (label) => (/释义(v\d+)/.exec(label ?? "") ?? [])[1] ?? null;
  // Every saved word's screen with the glosses in place, then with the gloss
  // stylesheets switched off (the layout a whole install measures in).
  const { state } = globalThis.__EQ__;
  const locate = () => new Map(state.vocab.map((w) => {
    try {
      const r = v.resolveCFI(w.cfi);
      const range = r.anchor(doc);
      return [w.id, screenOf(range.getBoundingClientRect())];
    } catch { return [w.id, null]; }
  }));
  const glossed = locate();
  const sheets = [...doc.querySelectorAll("style[data-passive-vocab-style]")];
  sheets.forEach((sheet) => { sheet.disabled = true; });
  const clean = locate();
  sheets.forEach((sheet) => { sheet.disabled = false; });
  const glosses = [...doc.querySelectorAll("[data-passive-vocab-root]")].map((el) => {
    const label = el.getAttribute("data-passive-vocab-ruby-text") ?? el.getAttribute("data-passive-vocab-marker-label");
    return { id: idOf(label), kind: el.hasAttribute("data-passive-vocab-ruby-text") ? "definition" : "marker" };
  });
  // Marks only: the body with every gloss wrapper replaced by its content.
  const body = doc.body.cloneNode(true);
  for (const el of [...body.querySelectorAll("[data-passive-vocab-root]")].reverse()) el.replaceWith(...el.childNodes);
  body.normalize();
  return {
    body: body.innerHTML,
    full: doc.body.innerHTML,
    head: [...doc.head.querySelectorAll("style[id^='lantern-word-mark-style']")].map((s) => s.outerHTML).sort().join("\n"),
    // Drawn in whatever order the annotations arrived: compared as a set.
    overlay: [...(overlayer?.element?.children ?? [])].map((el) => el.outerHTML).sort().join("\n"),
    marks: doc.querySelectorAll("[data-lantern-mark]").length,
    glosses,
    vocab: state.vocab.map((w) => ({ id: w.id, word: w.word, mastery: w.mastery, glossed: glossed.get(w.id), clean: clean.get(w.id) })),
    index,
  };
});

const stageOf = (mastery) => (mastery === "mastered" ? "none" : mastery === "familiar" ? "marker" : "definition");

/** Every check but the boundary one; returns problems and the screen-only differences. */
function judge(a, b) {
  const problems = [];
  if (a.body !== b.body) problems.push("word marks differ");
  if (a.head !== b.head) problems.push("word-mark stylesheet differs");
  let overlay = null;
  let overlaySameCount = true;
  if (a.overlay !== b.overlay) {
    const x = new Set(a.overlay.split("\n")), y = new Set(b.overlay.split("\n"));
    const onlyA = [...x].filter((e) => !y.has(e)), onlyB = [...y].filter((e) => !x.has(e));
    overlaySameCount = a.overlay.split("\n").length === b.overlay.split("\n").length;
    overlay = `overlay differs: ${onlyA.length} only incremental, ${onlyB.length} only whole; e.g. ${(onlyA[0] ?? "").slice(0, 300)} | ${(onlyB[0] ?? "").slice(0, 300)}`;
  }
  const vocab = new Map(a.vocab.map((w) => [w.id, w]));
  for (const [label, page] of [["incremental", a], ["whole", b]]) {
    for (const g of page.glosses) {
      const w = vocab.get(g.id);
      if (!w) problems.push(`${label}: gloss for ${g.id}, which is not a saved word`);
      else if (stageOf(w.mastery) !== g.kind) problems.push(`${label}: gloss for ${w.word} (${g.id}) is a ${g.kind}, its stage is ${stageOf(w.mastery)}`);
    }
  }
  for (const [label, page] of [["incremental", a], ["whole", b]]) {
    const perScreen = new Map();
    for (const g of page.glosses) {
      if (g.kind !== "definition") continue;
      const w = page.vocab.find((x) => x.id === g.id);
      const at = w ? (label === "incremental" ? w.glossed : w.clean) : null;
      perScreen.set(at, (perScreen.get(at) ?? 0) + 1);
    }
    // The incremental page counts by the layout it measured in, the whole one by the clean one.
    for (const [screen, count] of perScreen) {
      if (count > LIMIT) problems.push(`${label}: screen ${screen} holds ${count} definitions (limit ${LIMIT})`);
    }
  }
  const key = (g) => `${g.id}:${g.kind}`;
  const inA = new Set(a.glosses.map(key)), inB = new Set(b.glosses.map(key));
  const differing = [...new Set([...inA, ...inB])].filter((k) => inA.has(k) !== inB.has(k));
  const moved = a.vocab.filter((w) => w.glossed !== w.clean);
  const boundary = [], unexplained = [];
  for (const k of differing) {
    const [id] = k.split(":");
    const w = vocab.get(id);
    const screens = new Set([w?.glossed, w?.clean]);
    // Explained only when both hold:
    //  - a word that shows a definition (and so takes a place on its screen)
    //    sits on this screen in one layout and on another in the other;
    //  - the page without this gloss has this screen full. The whole page
    //    counts by the clean layout; the incremental page counts every
    //    definition whose word falls on the screen in either layout.
    const takesPlace = moved.some((m) => stageOf(m.mastery) === "definition" && (screens.has(m.glossed) || screens.has(m.clean)));
    const definitions = (page) => page.glosses.filter((g) => g.kind === "definition").map((g) => vocab.get(g.id)).filter(Boolean);
    const full = inA.has(k)
      ? definitions(b).filter((x) => x.clean === w?.clean).length === LIMIT
      : definitions(a).filter((x) => x.clean === w?.glossed || x.glossed === w?.glossed).length >= LIMIT;
    const explained = takesPlace && full;
    const onScreen = (s) => a.glosses.filter((g) => g.kind === "definition" && vocab.get(g.id)?.glossed === s).length;
    const line = `${w?.word ?? id} (${id}) ${inA.has(k) ? "only incremental" : "only whole"}: screen ${w?.glossed} with glosses / ${w?.clean} without; definitions on screen ${w?.glossed}: ${onScreen(w?.glossed)}, limit ${LIMIT}; words changing screen nearby: ${moved.filter((m) => screens.has(m.glossed) || screens.has(m.clean)).map((m) => `${m.word} (${stageOf(m.mastery)}) ${m.clean}→${m.glossed}`).join(", ") || "none"}`;
    (explained ? boundary : unexplained).push(line);
  }
  // A gloss placed on one page and not the other changes the line heights
  // around it, so the overlay below it sits elsewhere too. That follows from
  // the gloss difference: it counts as a boundary difference when every
  // gloss difference is one. Otherwise, or with identical glosses, it is a
  // problem. (The forced reinstall at the end must still match exactly.)
  if (overlay) {
    // Only where things are drawn may move: the same annotations on both pages.
    if (differing.length > 0 && unexplained.length === 0 && overlaySameCount) boundary.push(`${overlay} (follows from the gloss difference above)`);
    else problems.push(overlay);
  }
  return { problems, boundary, unexplained };
}

(async () => {
  const { server, base } = await serve(dist, epub);
  const browser = await chromium.launch();
  const [inc, whole] = await Promise.all([open(browser, base, true), open(browser, base, false)]);
  let seed = SEED;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const kinds = ["add-vocab", "add-vocab", "add-vocab", "remove-vocab", "mastery", "add-rule", "add-rule", "remove-rule"];
  const masteries = ["new", "new", "learning", "familiar", "mastered"];
  let compared = 0, failures = 0, boundaries = 0;
  const report = (label, a, b) => {
    const { problems, boundary, unexplained } = judge(a, b);
    compared++;
    boundaries += boundary.length;
    const bad = problems.length + unexplained.length;
    failures += bad ? 1 : 0;
    console.log(`${label}: ${bad ? "DIFFERENT" : boundary.length ? "same but for screen boundaries" : "same"} (marks ${a.marks}/${b.marks}, glosses ${a.glosses.length}/${b.glosses.length})`);
    for (const p of problems) console.log(`  problem: ${p}`);
    for (const u of unexplained) console.log(`  unexplained: ${u}`);
    for (const x of boundary) console.log(`  boundary: ${x}`);
  };
  for (let step = 0; step < STEPS; step++) {
    const op = { step, kind: kinds[Math.floor(random() * kinds.length)], pick: Math.floor(random() * 100000), mastery: masteries[Math.floor(random() * masteries.length)], status: random() < 0.5 ? "watchlist" : "confirmed" };
    await Promise.all([apply(inc, op), apply(whole, op)]);
    await sleep(300);
    if (step % 10 === 9 || step === STEPS - 1) {
      const [a, b] = await Promise.all([markup(inc), markup(whole)]);
      report(`step ${step + 1}`, a, b);
    }
  }
  // Reopen the chapter on both pages: a whole install from a clean layout on
  // each, after which nothing may differ at all.
  const reopen = (page) => page.evaluate(async () => {
    const v = document.querySelector("foliate-view");
    const { index } = v.renderer.getContents()[0];
    await v.goTo(index === 0 ? 1 : index - 1);
    await new Promise((r) => setTimeout(r, 2500));
    await v.goTo(index);
  });
  await Promise.all([reopen(inc), reopen(whole)]);
  await sleep(3000);
  const [a, b] = await Promise.all([markup(inc), markup(whole)]);
  const identical = a.full === b.full && a.head === b.head && a.overlay === b.overlay;
  compared++;
  if (!identical) failures++;
  console.log(`after reopening: ${identical ? "identical" : "DIFFERENT"} (marks ${a.marks}/${b.marks}, glosses ${a.glosses.length}/${b.glosses.length})`);
  console.log(`compared ${compared} times over ${STEPS} steps: ${failures} different beyond screen boundaries, ${boundaries} screen-boundary differences`);
  await browser.close(); server.close();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
