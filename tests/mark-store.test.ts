import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

// The reader's mark store (docs/impls/reader-incremental-decorations.md §2).
// Hard gates: a lookup notification that names its word reads none of the
// four book-wide lists; a focus with nothing changed reads no list at all.

const bundle = await build({ entryPoints: ["src/pages/reader/mark-store.ts"], bundle: true, write: false, format: "cjs", platform: "node" });
const module = { exports: {} as any };
runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, setTimeout, clearTimeout, AbortController });
const { createMarkStore, applyWordAnswer } = module.exports;

const LISTS = ["list_highlights", "list_vocab_words", "list_lookup_occurrence_marks", "list_notes", "list_word_marks", "list_word_mark_exceptions"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function host() {
  const calls: string[] = [];
  const db = {
    revision: "r1",
    highlights: [] as any[],
    vocab: [{ id: "v1", word: "Harbour", cfi: "c1", mastery: "new", created_at: 2 }],
    marks: [] as any[],
    rules: [{ id: "r-quay", normalized_word: "quay", enabled: true, created_at: 1 }],
    exceptions: [] as any[],
  };
  const delays: Record<string, number> = {};
  const invoke = async (command: string, args: any) => {
    calls.push(command);
    if (delays[command]) await sleep(delays[command]);
    switch (command) {
      case "reader_marks_revision": return db.revision;
      case "list_highlights": return db.highlights.slice();
      case "list_vocab_words": return db.vocab.slice();
      case "list_lookup_occurrence_marks": return db.marks.slice();
      case "list_word_marks": return db.rules.slice();
      case "list_word_mark_exceptions": return db.exceptions.slice();
      case "reader_marks_for_word": {
        const key = String(args.word).toLowerCase();
        return {
          keys: [key], vocab_keys: [key],
          vocab: db.vocab.filter((row) => row.word.toLowerCase() === key),
          lookup_marks: db.marks.filter((row) => row.normalized_word === key),
          rules: db.rules.filter((row) => row.normalized_word === key),
          exceptions: db.exceptions.filter((row) => row.normalized_word === key),
        };
      }
      default: throw new Error(`unexpected ${command}`);
    }
  };
  const changes: any[] = [];
  const store = createMarkStore({
    bookId: "book",
    supportsWordMarkers: true,
    invoke,
    loadNotes: async () => { calls.push("list_notes"); return []; },
    onChange: (data: any, change: any) => changes.push({ data, change }),
    coalesceMs: 5,
  });
  return { calls, db, delays, store, changes };
}

const listCalls = (calls: string[]) => calls.filter((command) => LISTS.includes(command));

test("a lookup that names its word reads only that word, once, for both of its notifications", async () => {
  const h = host();
  await h.store.load();
  h.calls.length = 0;
  h.changes.length = 0;
  // What a lookup with "mark matching words" on writes: a vocabulary row, then a rule.
  h.db.vocab.push({ id: "v2", word: "Quay", cfi: "c2", mastery: "new", created_at: 3 });
  h.db.revision = "r2";
  h.store.word("Quay");
  h.store.word("quay");
  await sleep(30);
  assert.deepEqual(listCalls(h.calls), []);
  assert.equal(h.calls.filter((command) => command === "reader_marks_for_word").length, 1);
  assert.equal(h.changes.length, 1, "both notifications are drawn once");
  assert.deepEqual(Array.from(h.changes[0].change.words), ["quay"]);
  assert.deepEqual(Array.from(h.store.data.vocab, (row: any) => row.id), ["v2", "v1"]);
  assert.equal(h.store.revision, "r2");

  // The same word again, nothing moved: no draw.
  h.store.word("quay");
  await sleep(30);
  assert.equal(h.changes.length, 1);
});

test("focus with nothing changed reads no list; a moved stamp reads each list once", async () => {
  const h = host();
  await h.store.load();
  h.calls.length = 0;
  await h.store.checkRevision();
  assert.deepEqual(h.calls, ["reader_marks_revision"]);
  h.db.revision = "r9";
  h.db.highlights.push({ id: "h1", cfi_range: "c9", color: "yellow", created_at: 1 });
  h.calls.length = 0;
  await h.store.checkRevision();
  assert.deepEqual(listCalls(h.calls).sort(), [...LISTS].sort());
  assert.equal(h.store.data.highlights.length, 1);
});

test("a full read issued before a word read never lands on top of it", async () => {
  const h = host();
  await h.store.load();
  h.delays.list_vocab_words = 30;
  const full = h.store.load();
  // The word changes after the full read was issued but before it finished.
  h.db.vocab = [...h.db.vocab, { id: "v3", word: "Pier", cfi: "c3", mastery: "new", created_at: 4 }];
  h.store.word("pier");
  await full;
  await sleep(40);
  assert.ok(h.store.data.vocab.some((row: any) => row.id === "v3"));
});

test("a word answer replaces exactly that word's rows, keeping list order", () => {
  const data = {
    highlights: [], noteAnchors: [],
    vocab: [{ id: "a", word: "Alpha", created_at: 3 }, { id: "b", word: "beta", created_at: 2 }, { id: "c", word: "BETA", created_at: 1 }],
    lookupOccurrences: [{ id: "m1", normalized_word: "beta", location: "x", created_at: 1 }],
    rules: [{ id: "r1", normalized_word: "alpha", enabled: true, created_at: 1 }],
    exceptions: [],
  };
  const result = applyWordAnswer(data, {
    keys: ["beta"], vocab_keys: ["beta"],
    vocab: [{ id: "c", word: "BETA", created_at: 1, mastery: "learning" }],
    lookup_marks: [], rules: [{ id: "r2", normalized_word: "beta", enabled: true, created_at: 2 }], exceptions: [],
  });
  assert.ok(result.changed);
  assert.ok(result.wordMarks);
  assert.deepEqual(Array.from(result.data.vocab, (row: any) => row.id), ["a", "c"]);
  assert.equal(result.data.lookupOccurrences.length, 0);
  assert.deepEqual(Array.from(result.data.rules, (row: any) => row.id), ["r1", "r2"]);
  const same = applyWordAnswer(result.data, {
    keys: ["beta"], vocab_keys: ["beta"],
    vocab: [{ id: "c", word: "BETA", created_at: 1, mastery: "learning" }],
    lookup_marks: [], rules: [{ id: "r2", normalized_word: "beta", enabled: true, created_at: 2 }], exceptions: [],
  });
  assert.equal(same.changed, false);
  assert.equal(same.data, result.data);
});

test("opening a book reads each list once however many places ask, and followers see every change", async () => {
  const h = host();
  h.delays.list_highlights = 5;
  const seen: any[] = [];
  const stop = h.store.subscribe((data: any) => seen.push(data));
  // The first section's word marks, the first paint and a side panel all ask.
  await Promise.all([h.store.ensureLoaded(), h.store.ensureLoaded(), h.store.ensureLoaded()]);
  await h.store.ensureLoaded();
  assert.deepEqual(listCalls(h.calls).sort(), [...LISTS].sort());
  assert.equal(seen.length, 1);
  assert.equal(seen[0], h.store.data);

  h.db.highlights.push({ id: "h1", cfi_range: "c1", color: "yellow", created_at: 1 });
  await h.store.reloadHighlights();
  assert.equal(seen.length, 2);
  assert.deepEqual(Array.from(seen[1].highlights, (row: any) => row.id), ["h1"]);
  stop();
  h.db.highlights.length = 0;
  await h.store.reloadHighlights();
  assert.equal(seen.length, 2, "a follower that left hears nothing more");
});

test("a first read that failed is tried again by the next caller", async () => {
  let fail = true;
  const store = createMarkStore({
    bookId: "book",
    supportsWordMarkers: true,
    invoke: async (command: string, args: any) => {
      if (fail && command === "list_highlights") throw new Error("offline");
      return command === "reader_marks_revision" ? "r1" : [];
    },
    loadNotes: async () => [],
    onChange: () => {},
  });
  await store.ensureLoaded().catch(() => {});
  assert.equal(store.data, null);
  fail = false;
  await store.ensureLoaded();
  assert.notEqual(store.data, null);
});
