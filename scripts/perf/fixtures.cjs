// The large-library fixture the perf probes share. The smoke harness's own fixture
// (harness/fixture-data.ts) has four books and small chapters, on which none of the
// problems in docs/reviews/archive/performance-architecture-review-2026-12-02.md show up.
//
// Everything here is injected through the harness's `__PERF_OVERRIDES__` hook
// (harness/tauri/core.ts): a value or `(args, standard) => value` per command, where
// `standard()` is the answer the harness would have given.
//
// What is in it:
//   - a shelf of N books (run.sh: 300, or 3,000 with PERF_SCALE=large), each with its
//     own cover, inline or by address (shelfInit)
//   - word-mark scenarios on a real book: up to 1,580 vocabulary words (5,000 with
//     PERF_SCALE=large) and 300 or 1,000 word-mark rules (MARK_SCENARIOS,
//     applied by applyMarkScenario)
//   - the "huge chapters" book: Pride and Prejudice merged into ~256 KB sections
//     (made by run.sh with merge.py; never committed)
// The backend counterpart (300 books, 5,000 vocabulary words, covers of 0-1,000 KB,
// a synced library of 8,000 words, a 15,000-event sync tail, a 50-book import; the
// last two 150,000 and 200 with PERF_SCALE=large) is seeded in
// src-tauri/src/commands/books/perf_probe.rs.

// Applied to the largest section of the book run.sh pairs them with (Bleak House for
// "ordinary", the merged big-chapter book for "huge"). vocabIn: words picked from the open section (real CFIs);
// vocabElsewhere: words anchored in other sections; rules: word-mark rules.
const MARK_SCENARIOS = {
  "ordinary-300": { vocabIn: 30, vocabElsewhere: 500, rules: 300 },
  "huge-none": { vocabIn: 0, vocabElsewhere: 0, rules: 0 },
  "huge-vocab": { vocabIn: 80, vocabElsewhere: 1500, rules: 0 },
  "huge-300": { vocabIn: 30, vocabElsewhere: 500, rules: 300 },
  "huge-1000": { vocabIn: 0, vocabElsewhere: 0, rules: 1000 },
  // PERF_SCALE=large only: a long-term learner's 5,000-word vocabulary.
  "huge-vocab-5000": { vocabIn: 80, vocabElsewhere: 4920, rules: 0 },
};

// Page init script: list_books answers from a shelf of `n` books whose covers are
// all distinct data URIs (distinct trailing bytes, so nothing is deduplicated), in
// pages of 20 like the app asks for. Records parse time and bytes per page on
// globalThis.__SHELF__.
// mode "file": rows carry only a cover_thumb path instead (the app since #205);
// shelf.cjs serves the image behind it.
function shelfInit({ coverB64, n, mode = "inline" }) {
  const base = atob(coverB64);
  const uri = (i) => "data:image/jpeg;base64," + btoa(base + String.fromCharCode(i & 255, (i >> 8) & 255, 7));
  const cover = (i) => (mode === "file"
    ? { has_cover: true, cover_thumb: `/app-data/cover-thumbs/perf-${i}.jpg`, cover_data: null }
    : { cover_data: uri(i) });
  const now = Date.now();
  const mk = (i) => ({
    id: `perf-${i}`, title: `Book number ${i}`, author: "Author", description: null, cover_path: null,
    file_path: `/x/${i}.epub`, format: "epub", source_format: "epub", source_sha256: "a".repeat(64),
    render_format: "epub", preparation_state: "ready", preparation_error: null, genre: "Fiction", pages: 300,
    status: "unread", progress: 0, current_cfi: null, created_at: now - i * 1000, updated_at: now - i * 1000,
    available: true, ...cover(i),
  });
  const pages = new Map();
  const PAGE = 20;
  for (let start = 0; start < n; start += PAGE) {
    const books = [];
    for (let i = start; i < Math.min(n, start + PAGE); i++) books.push(mk(i));
    pages.set(String(start), JSON.stringify({ books, next_cursor: start + PAGE < n ? String(start + PAGE) : null, total: n }));
  }
  globalThis.__SHELF__ = { parseMs: [], bytes: [], calls: 0 };
  globalThis.__PERF_OVERRIDES__ = Object.assign(globalThis.__PERF_OVERRIDES__ || {}, {
    list_books: (a) => {
      const s = pages.get(a.cursor == null ? "0" : String(a.cursor));
      const t = performance.now();
      const v = JSON.parse(s);
      globalThis.__SHELF__.parseMs.push(performance.now() - t);
      globalThis.__SHELF__.bytes.push(s.length);
      globalThis.__SHELF__.calls++;
      return v;
    },
    get_book_counts: () => ({ all: n, reading: 0, finished: 0, unread: n }),
  });
}

// Page init script: the reading book opens at `cfi` (null = the book's start),
// whichever of list_books / get_book the app reads it from.
function startAtInit({ bookId, cfi }) {
  const patch = (book) => (book && book.id === bookId ? { ...book, current_cfi: cfi } : book);
  globalThis.__PERF_OVERRIDES__ = Object.assign(globalThis.__PERF_OVERRIDES__ || {}, {
    get_book: (a, standard) => patch(standard()),
    list_books: (a, standard) => {
      const page = standard();
      return page && Array.isArray(page.books) ? { ...page, books: page.books.map(patch) } : page;
    },
  });
}

// page.evaluate body: build vocabulary and word-mark rules from the section that
// is on screen (so vocabulary carries real CFIs) and install them as the answers
// to list_vocab_words / list_word_marks. Returns a description of the setup.
function applyMarkScenario({ vocabIn, vocabElsewhere, rules: ruleCount, bookId }) {
  const v = document.querySelector("foliate-view");
  const { doc, index } = v.renderer.getContents()[0];
  const text = doc.body.textContent || "";
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const picks = [];
  const seen = new Set();
  const distinct = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const re = /[A-Za-z]{6,}/g;
    let m;
    while ((m = re.exec(node.data))) {
      const w = m[0].toLowerCase();
      if (!seen.has(w)) { seen.add(w); distinct.push(w); picks.push({ node, at: m.index, word: m[0] }); }
    }
  }
  const step = Math.max(1, Math.floor(picks.length / Math.max(1, vocabIn)));
  const now = Date.now();
  const mk = (id, word, cfi, mastery) => ({
    id, book_id: bookId, book_title: "Book", word, normalized_word: word.toLowerCase(), lemma: word.toLowerCase(), language: "en",
    definition: "n. 测量用释义", translation: "测量用释义", phonetic: "/x/", context_sentence: "A sentence.", context_explanation: null,
    cfi, mastery, review_count: 0, next_review_at: now + 86400000, created_at: now, updated_at: now, list_status: "confirmed", mastery_source: "manual",
  });
  const vocab = [];
  for (let i = 0; i < picks.length && vocab.length < vocabIn; i += step) {
    const p = picks[i];
    const range = doc.createRange();
    range.setStart(p.node, p.at);
    range.setEnd(p.node, p.at + p.word.length);
    vocab.push(mk(`in-${vocab.length}`, p.word, v.getCFI(index, range), vocab.length % 3 === 0 ? "learning" : "new"));
  }
  const sections = v.book.sections.length;
  for (let i = 0; i < vocabElsewhere; i++) {
    const s = (index + 1 + (i % Math.max(1, sections - 1))) % sections;
    vocab.push(mk(`out-${i}`, `elsewhere${i}`, `epubcfi(/6/${(s + 1) * 2}!/4/2/${2 + (i % 40) * 2}/1,:0,:8)`, "new"));
  }
  const rules = distinct.filter((w) => w.length >= 7).slice(0, ruleCount).map((w) => ({ normalized_word: w, enabled: true }));
  const overrides = (globalThis.__PERF_OVERRIDES__ = globalThis.__PERF_OVERRIDES__ || {});
  // Live views: marks.cjs adds to `vocab` and the next list sees it.
  overrides.list_vocab_words = () => vocab.slice();
  overrides.list_word_marks = () => rules.slice();
  overrides.list_word_mark_exceptions = () => [];
  // For marks.cjs: a word that is already a rule (a lookup that changes nothing),
  // and a word on the first screen that is not saved yet (a lookup that adds a
  // watchlist word, which passive glosses may pick up).
  const ruleWords = new Set(rules.map((r) => r.normalized_word));
  const vocabWords = new Set(vocab.map((w) => w.word.toLowerCase()));
  const firstScreen = v.renderer.size || 1;
  let fresh = null;
  for (const p of picks) {
    const range = doc.createRange();
    range.setStart(p.node, p.at);
    range.setEnd(p.node, p.at + p.word.length);
    const left = range.getBoundingClientRect().left;
    if (left >= 0 && left < firstScreen && !ruleWords.has(p.word.toLowerCase()) && !vocabWords.has(p.word.toLowerCase())) {
      fresh = { word: p.word, cfi: v.getCFI(index, range) };
      break;
    }
  }
  globalThis.__PROBE__ = { vocab, mk, sameWord: rules[0]?.normalized_word ?? vocab[0]?.word ?? "the", sameCfi: vocab[0]?.cfi ?? "", fresh };
  return { sectionIndex: index, sectionChars: text.length, distinctWords: distinct.length, vocab: vocab.length, rules: rules.length, sections, pages: v.renderer.pages };
}

module.exports = { MARK_SCENARIOS, shelfInit, startAtInit, applyMarkScenario };
