import type { DictionaryWord } from "../../hooks/useDictionary";
import type { Highlight } from "../../hooks/useBookmarks";

/**
 * The marks of the book that is open, held once by the reader page.
 *
 * Opening a book reads the six lists once. After that a change arrives as a
 * notification, and one that names a word is answered by reading only that
 * word's rows (`reader_marks_for_word`); the four book-wide lists are not read
 * again for it. A notification without a word reads everything, which is what
 * every change did before — a missed word can make a change slower, never
 * wrong. Changes that bypass notifications (sync, MCP, another device) are
 * caught by comparing a cheap revision stamp on focus and on a chapter load.
 *
 * Every read goes through one queue, so an older full read can never land on
 * top of a newer word read. See docs/impls/archive/reader-incremental-decorations.md.
 */

export interface WordMarkRule {
  normalized_word: string;
  enabled: boolean;
  created_at?: number;
  id?: string;
}

export interface WordMarkException {
  normalized_word: string;
  location: string;
  excluded: boolean;
  created_at?: number;
  id?: string;
}

export interface LookupOccurrenceMark {
  location: string;
  enabled: boolean;
  fade: "full" | "faded" | "gone";
  normalized_word?: string;
  created_at?: number;
  id?: string;
}

/** Just enough of a margin note (P3.2) to mark the passage it was written about. */
export interface NoteAnchorMark {
  location: string | null;
}

export interface MarkData {
  highlights: Highlight[];
  vocab: DictionaryWord[];
  lookupOccurrences: LookupOccurrenceMark[];
  noteAnchors: NoteAnchorMark[];
  rules: WordMarkRule[];
  exceptions: WordMarkException[];
}

/** What moved, for whoever draws it. `full` means anything may have. */
export interface MarkChange {
  full: boolean;
  /** Normalized words whose vocabulary, rule, exception or lookup rows changed. */
  words: string[];
  highlights: boolean;
  notes: boolean;
  /** Rules or exceptions moved: the in-text word layer has work. */
  wordMarks: boolean;
}

interface WordAnswer {
  keys: string[];
  vocab_keys: string[];
  vocab: DictionaryWord[];
  lookup_marks: LookupOccurrenceMark[];
  rules: WordMarkRule[];
  exceptions: WordMarkException[];
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface MarkStoreOptions {
  bookId: string;
  supportsWordMarkers: boolean;
  invoke: Invoke;
  loadNotes: (signal: AbortSignal) => Promise<NoteAnchorMark[] | null>;
  /** Called after every read that changed something, in queue order. */
  onChange: (data: MarkData, change: MarkChange) => void;
  /** How long a word notification waits for a second one about the same change. */
  coalesceMs?: number;
}

/** SQLite's NOCASE, which the vocabulary writers match with, folds ASCII only. */
export function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

const byCreatedDesc = (a: { created_at?: number }, b: { created_at?: number }) =>
  (b.created_at ?? 0) - (a.created_at ?? 0);
const byCreatedAsc = (a: { created_at?: number; id?: string }, b: { created_at?: number; id?: string }) =>
  (a.created_at ?? 0) - (b.created_at ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? ""));

/** Replaces the rows `owned` picks out with `rows`; reports whether anything moved. */
function replaceRows<T>(
  current: T[],
  rows: T[],
  owned: (row: T) => boolean,
  order: (a: T, b: T) => number,
): { next: T[]; changed: boolean } {
  const kept = current.filter((row) => !owned(row));
  const before = current.filter(owned);
  const next = [...kept, ...rows].sort(order);
  const changed = before.length !== rows.length
    || JSON.stringify([...before].sort(order)) !== JSON.stringify([...rows].sort(order));
  return { next: changed ? next : current, changed };
}

export function applyWordAnswer(data: MarkData, answer: WordAnswer): { data: MarkData; changed: boolean; wordMarks: boolean } {
  const keys = new Set(answer.keys);
  const vocabKeys = new Set(answer.vocab_keys);
  const ownedWord = (row: { normalized_word?: string }) => keys.has(row.normalized_word ?? "");
  const vocab = replaceRows(data.vocab, answer.vocab, (row) => vocabKeys.has(asciiLower(row.word)), byCreatedDesc);
  const lookups = replaceRows(data.lookupOccurrences, answer.lookup_marks, ownedWord, byCreatedAsc);
  const rules = replaceRows(data.rules, answer.rules, ownedWord, byCreatedAsc);
  const exceptions = replaceRows(data.exceptions, answer.exceptions, ownedWord, byCreatedAsc);
  const changed = vocab.changed || lookups.changed || rules.changed || exceptions.changed;
  return {
    data: !changed ? data : {
      ...data,
      vocab: vocab.next,
      lookupOccurrences: lookups.next,
      rules: rules.next,
      exceptions: exceptions.next,
    },
    changed,
    wordMarks: rules.changed || exceptions.changed,
  };
}

export function createMarkStore(options: MarkStoreOptions) {
  const { bookId, supportsWordMarkers, invoke, loadNotes, onChange } = options;
  const coalesceMs = options.coalesceMs ?? 16;
  let data: MarkData | null = null;
  let revision: string | null = null;
  let disposed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const pendingWords = new Set<string>();
  let wordTimer: ReturnType<typeof setTimeout> | null = null;
  let notesRequest: AbortController | null = null;

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };

  // Other readers of the same lists (the side panels) follow the store
  // instead of asking the backend themselves: one read per list per book.
  const listeners = new Set<(data: MarkData) => void>();
  let firstLoad: Promise<boolean> | null = null;

  const publish = (change: MarkChange) => {
    if (disposed || !data) return;
    onChange(data, change);
    for (const listener of [...listeners]) listener(data);
  };

  // Read before the data it stamps: a write that lands in between makes the
  // stamp older than the data, and the next check reads again. The other
  // order could stamp a write the page never read.
  const readRevision = () => invoke<string>("reader_marks_revision", { bookId }).catch(() => null);

  const readNotes = async () => {
    notesRequest?.abort();
    const request = new AbortController();
    notesRequest = request;
    return loadNotes(request.signal).catch(() => [] as NoteAnchorMark[]);
  };

  const loadNow = async (): Promise<boolean> => {
    const stamp = await readRevision();
    const [highlights, vocab, lookupOccurrences, noteAnchors, rules, exceptions] = await Promise.all([
      invoke<Highlight[]>("list_highlights", { bookId }),
      supportsWordMarkers ? invoke<DictionaryWord[]>("list_vocab_words", { bookId }) : Promise.resolve([]),
      invoke<LookupOccurrenceMark[]>("list_lookup_occurrence_marks", { bookId }),
      readNotes(),
      supportsWordMarkers
        ? invoke<WordMarkRule[]>("list_word_marks", { bookId }).catch(() => [] as WordMarkRule[])
        : Promise.resolve([] as WordMarkRule[]),
      supportsWordMarkers
        ? invoke<WordMarkException[]>("list_word_mark_exceptions", { bookId }).catch(() => [] as WordMarkException[])
        : Promise.resolve([] as WordMarkException[]),
    ]);
    if (disposed || noteAnchors === null) return false;
    const next = { highlights, vocab, lookupOccurrences, noteAnchors, rules, exceptions };
    const changed = data === null || JSON.stringify(next) !== JSON.stringify(data);
    data = next;
    revision = stamp;
    if (changed) publish({ full: true, words: [], highlights: true, notes: true, wordMarks: true });
    return changed;
  };

  const drainWords = async () => {
    const words = [...pendingWords];
    pendingWords.clear();
    if (words.length === 0 || disposed) return;
    if (!data) {
      await loadNow();
      return;
    }
    const stamp = await readRevision();
    const answers = await Promise.all(words.map((word) =>
      invoke<WordAnswer>("reader_marks_for_word", { bookId, word })));
    if (disposed || !data) return;
    let changed = false;
    let wordMarks = false;
    const touched = new Set<string>();
    for (const answer of answers) {
      const result = applyWordAnswer(data, answer);
      data = result.data;
      if (result.changed) {
        changed = true;
        wordMarks ||= result.wordMarks;
        answer.keys.forEach((key) => touched.add(key));
      }
    }
    revision = stamp;
    if (changed) publish({ full: false, words: [...touched], highlights: false, notes: false, wordMarks });
  };

  return {
    bookId,
    supportsWordMarkers,
    get data() {
      return data;
    },
    /** Follow every change; called with the lists as they are now, after each. */
    subscribe(listener: (data: MarkData) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /**
     * The lists, read once: resolves at once when they are held, joins a first
     * read already under way, and starts one otherwise. Opening a book asks
     * from more than one place; only the first of them reads.
     */
    ensureLoaded(): Promise<void> {
      if (data) return Promise.resolve();
      firstLoad ??= enqueue(loadNow).finally(() => { firstLoad = null; });
      return firstLoad.then(() => {});
    },
    get revision() {
      return revision;
    },
    /** Read all six lists. Resolves true when anything differed from what was held. */
    load(): Promise<boolean> {
      return enqueue(loadNow);
    },
    /**
     * Something about this word changed. Notifications that arrive close
     * together — a lookup saves its record, then its rule — are read and
     * drawn once.
     */
    word(word: string): void {
      const trimmed = word.trim();
      if (!trimmed) {
        void enqueue(loadNow).catch(() => {});
        return;
      }
      // Case is folded the way the backend folds it, so "Quay" and "quay"
      // arriving together are one read.
      pendingWords.add(asciiLower(trimmed));
      if (wordTimer !== null) return;
      wordTimer = setTimeout(() => {
        wordTimer = null;
        void enqueue(drainWords).catch(() => {});
      }, coalesceMs);
    },
    reloadHighlights(): Promise<void> {
      return enqueue(async () => {
        if (!data) {
          await loadNow();
          return;
        }
        const stamp = await readRevision();
        const highlights = await invoke<Highlight[]>("list_highlights", { bookId });
        if (disposed || !data) return;
        if (JSON.stringify(highlights) === JSON.stringify(data.highlights)) return;
        data = { ...data, highlights };
        revision = stamp;
        publish({ full: false, words: [], highlights: true, notes: false, wordMarks: false });
      });
    },
    reloadNotes(): Promise<void> {
      return enqueue(async () => {
        if (!data) {
          await loadNow();
          return;
        }
        const stamp = await readRevision();
        const noteAnchors = await readNotes();
        if (disposed || !data || noteAnchors === null) return;
        if (JSON.stringify(noteAnchors) === JSON.stringify(data.noteAnchors)) return;
        data = { ...data, noteAnchors };
        revision = stamp;
        publish({ full: false, words: [], highlights: false, notes: true, wordMarks: false });
      });
    },
    /** Reads everything only when the stamp moved since the last read. */
    checkRevision(): Promise<void> {
      return enqueue(async () => {
        if (!data) return;
        const stamp = await readRevision();
        if (stamp !== null && stamp === revision) return;
        await loadNow();
      });
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
      if (wordTimer !== null) clearTimeout(wordTimer);
      notesRequest?.abort();
    },
  };
}

export type MarkStore = ReturnType<typeof createMarkStore>;
