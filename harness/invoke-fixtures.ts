/**
 * Hand-written `invoke` fixtures — only for commands that gate rendering.
 *
 * The rule for what belongs here: if the default stub (see `shape-defaults.ts`)
 * leaves a screen blank, stuck on a spinner, or throwing, write a fixture.
 * Otherwise let it fall through and be logged as unstubbed. There are ~216
 * commands and roughly forty of them decide whether anything appears at all.
 *
 * A fixture is either a value or a function of the invoke args. Mutating
 * commands mostly return `null` from the default stub, which is fine — the
 * sweep is not asserting persistence, it is asserting "clicking this does not
 * throw".
 */
import type { AiCredential, AiProfile } from "../src/components/settings/ai-profile";
import {
  AUTO_HIGHLIGHTS,
  BOOKMARKS,
  BOOKS,
  CARD_SNAPSHOT,
  CHATS,
  CHAT_MESSAGES,
  COLLECTIONS,
  EXPLANATIONS,
  HIGHLIGHTS,
  NOTES,
  PERSON_ALIAS_GROUPS,
  TEXT_BOOK_BLOCKS,
  VOCAB,
  emptyLibrary,
  profileVariant,
  resolveSettings,
  type HarnessBook,
} from "./fixture-data";
import {
  DICTIONARY_ENTRIES,
  DICTIONARY_MISS,
  GENERIC_DICTIONARY_ENTRY,
} from "./dictionary-data";
import { MARK_STAGE, activeShotName, isShooting } from "./promo";
import { PROMO_BOOKS, PROMO_COLLECTIONS } from "./promo/library";
import {
  promoBookCoverage,
  promoShelfCoverage,
  promoUnknownWords,
  promoVocabProfile,
} from "./promo/coverage";
import {
  MEMORY_CARD,
  MEMORY_HINT,
  MEMORY_WORD,
  PROMO_CHATS,
  PROMO_CHAT_MESSAGES,
  PROMO_INDEX_DETAILS,
  PROMO_MASTERY_EVENTS,
  PROMO_PASS_RATES,
  PROMO_PILE_PLAN,
  PROMO_PROFILE_EVIDENCE,
  promoAliasGroups,
  promoLearningCard,
  promoMarkWords,
  promoProfileView,
  promoVocabWords,
} from "./promo/content";
import { JANE_EYRE_DIFFICULTY, MOBY_DICK_DIFFICULTY, MOBY_DICK_SECTIONS } from "./promo/difficulty.generated";

type Args = Record<string, unknown>;
type Fixture = unknown | ((args: Args) => unknown);

/** Resolves against whichever shelf is live, so `/book/:id` works in a shot too. */
const bookById = (id: unknown): HarnessBook =>
  LIBRARY.find((b) => b.id === id) ?? LIBRARY[0] ?? BOOKS[0];

/**
 * Named for what it used to return. Every synced timestamp in this app is unix
 * milliseconds (migration 009), and `next_review_at` comparisons here run against
 * `VOCAB`, whose timestamps are now millis too — so a seconds clock would make
 * every word look due.
 */
const nowMs = () => Date.now();
/** `YYYY-MM-DD` in local time — the key the reading-stats calendar uses. */
const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Anchors hidden during this session. Derived highlights are computed on the
 *  backend, so the harness only has to remember the decisions taken about them. */
const harnessDismissedAnchors = new Set<string>();

/** Highlights promoted out of the derived list this session. Same shape as the
 *  static fixtures, except `text_content` is nullable the way the real row is. */
type HarnessHighlight = Omit<(typeof HIGHLIGHTS)[number], "text_content"> & {
  text_content: string | null;
};
const harnessPromoted: HarnessHighlight[] = [];

/** Notes written during the session, plus the seeded ones minus any deleted. */
interface HarnessNote {
  id: string;
  book_id: string;
  anchor_kind: string;
  normalized_word: string | null;
  scope: string;
  location: string | null;
  selected_text: string | null;
  content: string;
  content_format: string;
  created_at: number;
  updated_at: number;
}
const harnessSavedNotes: HarnessNote[] = [];
const harnessDeletedNotes = new Set<string>();
// The seeded notes belong to the smoke fixture's book; on the promo shelf they
// would turn up, in English, under every word card in Pride and Prejudice.
const harnessNotes = (): HarnessNote[] => [
  ...(isShooting() ? [] : NOTES).filter((n) => !harnessDeletedNotes.has(n.id) && !harnessSavedNotes.some((s) => s.id === n.id)),
  ...harnessSavedNotes,
];

/** Counter behind `add_person_alias`'s returned id — distinct per write so two
 *  confirmations in one sweep don't hand the receipt the same row to undo. */
let harnessAliasWrites = 0;

/** Mutable so `set_setting` during a sweep is visible to the next read. */
const settings: Record<string, string> = resolveSettings();

/**
 * Which shelf the app sees.
 *
 *  - `?empty=1`      — nothing, for the empty state
 *  - `?shot=<name>`  — the curated public-domain shelf the README images use
 *  - otherwise       — the branch-covering smoke fixture
 *
 * The promo shelf is deliberately a *different* list, not an edit of `BOOKS`:
 * the smoke fixture earns its keep by being awkward (a missing file, a PDF, a
 * coverless book) and prettying it up would quietly delete that coverage.
 */
const LIBRARY: HarnessBook[] = emptyLibrary()
  ? []
  : isShooting()
    ? PROMO_BOOKS
    : BOOKS;


/** README「读中文书」样张：《西遊記》第四回开头几段里换成英文的词。生词本里的词（inVocab）不带中文提示。 */
const PROMO_WEAVE = [
  { quote: "御前", english: "throne", lemma: "throne", level: "B2", priority: 2, guess: 2, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "聖旨", english: "decree", lemma: "decree", level: "C1", priority: 0, guess: 2, inVocab: true, glossOrdinal: null, needsAnchor: false },
  { quote: "大驚失色", english: "aghast", lemma: "aghast", level: "C2", priority: 3, guess: 2, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "恕罪", english: "pardon", lemma: "pardon", level: "B2", priority: 0, guess: 1, inVocab: true, glossOrdinal: null, needsAnchor: false },
  { quote: "官職", english: "post", lemma: "post", level: "B1", priority: 2, guess: 1, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "歡歡喜喜", english: "cheerfully", lemma: "cheerfully", level: "B1", priority: 3, guess: 1, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "馬匹", english: "horses", lemma: "horse", level: "A1", priority: 2, guess: 1, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "酒席", english: "banquet", lemma: "banquet", level: "B2", priority: 1, guess: 2, inVocab: false, glossOrdinal: 0, needsAnchor: false },
  { quote: "官銜", english: "title", lemma: "title", level: "B1", priority: 2, guess: 2, inVocab: false, glossOrdinal: 0, needsAnchor: false },
];

const PROMO_PREGLOSS = [
  { quote: "waited on", lemma: "wait on", kind: "idiom", level: "C1", gloss: "登门拜访", key: true },
  { quote: "disclosed", lemma: "disclose", kind: "new_word", level: "B2", gloss: "透露", key: false },
  { quote: "trimming", lemma: "trim", kind: "rare_sense", level: "B2", gloss: "装饰（帽子）", key: false },
  { quote: "resentfully", lemma: "resentfully", kind: "new_word", level: "C1", gloss: "愤愤地", key: false },
];
const PROMO_SENTENCE_GLOSS = [
  {
    key: "pp-ch2-intended",
    sentence: "He had always intended to visit him, though to the last always assuring his wife that he should not go; and till the evening after the visit was paid, she had no knowledge of it.",
    translation: "他一直打算去拜访，却到最后都跟太太说自己不去；直到拜访完的那天晚上，她才知道这件事。",
    level: "B2",
    reason: "syntax",
  },
];
const LIBRARY_COLLECTIONS = isShooting() ? PROMO_COLLECTIONS : COLLECTIONS;

/**
 * Lookups in the first book on the shelf (the one being read), newest first.
 * Two chapters, so the home page has to pick the newest one's. The promo
 * shelf gets none: these chapters belong to the smoke fixture's book.
 */
const LOOKUP_RECORDS = LIBRARY.length === 0 || isShooting() ? [] : ([
  ["willow", "Chapter VII · The Piper at the Gates of Dawn", "A tree that grows beside water, with long drooping branches.", 1],
  ["rapt", "Chapter VII · The Piper at the Gates of Dawn", "So absorbed that nothing else is noticed.", 2],
  ["reverie", "Chapter VII · The Piper at the Gates of Dawn", "A state of being pleasantly lost in thought.", 3],
  ["withy", "Chapter VII · The Piper at the Gates of Dawn", "A tough, flexible willow branch.", 4],
  ["sculled", "Chapter VI · Mr. Toad", "Rowed with a pair of small oars.", 30],
] as const).map(([word, chapter, definition, hoursAgo], i) => {
  const at = Date.now() - hoursAgo * 3_600_000;
  return {
    id: `lr-${i + 1}`,
    book_id: LIBRARY[0].id,
    lookup_text: word,
    normalized_text: word,
    context_sentence: null,
    chapter,
    cfi: null,
    definition,
    context_explanation: null,
    result_json: null,
    provider_profile_id: null,
    model: null,
    created_at: at,
    last_looked_up_at: at,
    updated_at: at,
    lookup_count: 1,
    book_title: LIBRARY[0].title,
  };
});

/**
 * MCP 那一节要显示的可执行文件路径。真机上是 `current_binary_path()`，也就是
 * 装到哪儿就显示哪儿；这里写成 macOS 装完之后的标准位置 —— 既是真实形状，又不会
 * 把谁的用户名印到截图里。
 */
const MCP_BINARY_PATH = "/Applications/Lantern.app/Contents/MacOS/lantern";

/** 三个开关的当前值。真机上两个存在客户端配置文件里、一个存在 settings 表。 */
const MCP_STATE = { claude_code: false, codex: false, write_enabled: false };

/**
 * 书库备份（`commands/library_backup.rs` 的 `LibraryBackupStatus`）。默认是已设置、
 * 平时的样子；`?backup=none|running|offline` 换成另外三种状态，方便截图。按钮会改
 * 这份状态，所以点下去界面有反应。
 */
const LIBRARY_BACKUP_SCENE =
  typeof window === "undefined" ? "" : (new URLSearchParams(window.location.search).get("backup") ?? "");
const LIBRARY_BACKUP_STATE = {
  dir: LIBRARY_BACKUP_SCENE === "none" ? null : "/Volumes/NAS/Lantern 备份",
  online: LIBRARY_BACKUP_SCENE !== "offline" && LIBRARY_BACKUP_SCENE !== "none",
  auto: LIBRARY_BACKUP_SCENE !== "none",
  running: LIBRARY_BACKUP_SCENE === "running",
  copied: LIBRARY_BACKUP_SCENE === "running" ? 23 : 0,
  total: LIBRARY_BACKUP_SCENE === "running" ? 54 : 0,
  last_at: LIBRARY_BACKUP_SCENE === "none" ? null : Date.now() - 3 * 60 * 60 * 1000,
  books_backed_up: LIBRARY_BACKUP_SCENE === "none" ? 0 : 128,
  books_unavailable: 0,
  error: null as string | null,
};

/** Same split for chats: the shot shelf gets conversations about its own books. */
const SHELF_CHATS = isShooting() ? PROMO_CHATS : CHATS;

/**
 * Same split again for the saved words. The smoke fixture's words come from a
 * book that is not on the promo shelf, so a shot of the vocabulary page would
 * otherwise name a book the reader cannot see anywhere else in the image.
 */
/**
 * Real per-sentence CFIs only where a shot needs them: the chapter-end line
 * counts "words saved in this chapter" by resolving each word's CFI, and the
 * older shots double-click a saved word whose real CFI would put a vocab mark
 * on it — and a click on that mark opens the vocabulary side panel, not the card.
 */
const REAL_CFI_SHOTS = new Set(["chapterEnd", "chapterEndOpen"]);
const SAVED_WORDS = isShooting() ? promoVocabWords(REAL_CFI_SHOTS.has(activeShotName() ?? "")) : VOCAB;

/**
 * The two in-book-marks shots (`marksBefore` / `marksAfter`) put six words on
 * the first page of chapter II with real paragraph CFIs, at two points in time.
 * Only the reader's mark overlay reads them; the rest of the app keeps the
 * shelf's usual saved words.
 */
const MARK_STAGE_NOW = MARK_STAGE[activeShotName() ?? ""];
const MARKED_WORDS = MARK_STAGE_NOW ? promoMarkWords(MARK_STAGE_NOW) : SAVED_WORDS;

/** The shot's saved words by name — the review piles are assembled from these. */
const savedWord = (name: string) => {
  const word = SAVED_WORDS.find((w) => w.normalized_word === name);
  if (!word) throw new Error(`harness/promo: 生词本里没有 "${name}"`);
  return word;
};

/** The alias table before the reader taught 「那个牧师」, for the shots of that very moment. */
const ALIAS_TABLE_BEFORE_TEACHING = ["aliasPriestLow", "aliasPriestTaught"].includes(activeShotName() ?? "");

/* ------------------------------------------------------------------ *
 * Profile
 * ------------------------------------------------------------------ */

/**
 * The profile page's six states differ only in what `profile_get` returns —
 * nothing on the page can be clicked to reach an empty profile or one past
 * the hard limit. `?profile=<variant>` picks the shape; the default is the
 * one the sweep uses.
 */
const PROFILE_CARDS = [
  {
    slot: "syntax_explain",
    conclusion: "读者需要先看句子骨架，再看修饰成分。",
    evidence: "多次追问从句的主干在哪里",
    status: "active",
    updatedAt: Date.now() - 3_600_000,
    hasEvidence: true,
  },
  {
    // `hasEvidence: false` on purpose — a card written before migration 068
    // has no snapshot, and the "查看原始记录" affordance must simply not
    // appear rather than open onto nothing.
    slot: "vocab_explain",
    conclusion: "生词给一个例句比给同义词更有用。",
    evidence: "反复要求换个例子",
    status: "active",
    updatedAt: Date.now() - 7_200_000,
    hasEvidence: false,
  },
  {
    slot: "reply_pacing",
    conclusion: "回答偏长时读者会中途打断。",
    evidence: "两次在解释途中改问别的",
    status: "moved",
    updatedAt: Date.now() - 86_400_000,
    hasEvidence: true,
  },
];

/**
 * `profile_card_evidence` payloads, keyed by slot. The backend forwards the
 * stored aggregation JSON as **text** and never parses it (migration 068), so
 * these are stringified here too — `useProfile` is what parses them, and a
 * fixture that skipped the stringify would not exercise that path.
 */
const PROFILE_EVIDENCE: Record<string, { kind: string; payload: unknown }> = {
  syntax_explain: {
    kind: "followup",
    payload: {
      count: 23,
      weighted_count: 14.2,
      sampled_examples: [
        { passage: "It was the best of times, it was the worst of times…", question: "这句的主语到底是哪个？" },
        { passage: "…having been told that the matter was settled, he left.", question: "前面那串分词短语挂在谁身上？" },
        { passage: "Not until the letter arrived did she understand.", question: "为什么这里要倒装？" },
      ],
    },
  },
  reply_pacing: {
    kind: "reply_pacing",
    payload: { count: 41, average_question_length: 17.4, single_turn_share: 0.63 },
  },
};

const PROFILE_SHORT = "我读英文小说主要是为了准备考试，遇到长句子容易卡住。";
/** ~625 characters — past the 500 soft limit, short of the 1000 hard one. */
const PROFILE_LONG = `${PROFILE_SHORT}${"我更想先看一句话的骨架，再看修饰成分，最后才是生词。".repeat(24)}`;
/** Past the hard limit, so saving is blocked rather than truncated. */
const PROFILE_TOO_LONG = PROFILE_LONG.repeat(2);

const PROFILE_VARIANTS: Record<string, () => Record<string, unknown>> = {
  /** ⓪ Nothing written, nothing summarized — the first-run page. */
  empty: () => ({
    userText: "",
    draftText: "",
    cards: [],
    newFollowupsSinceLastBatch: 3,
    lastSummarizedAt: null,
    revisionCount: 0,
  }),
  /** ② Over the soft limit: the inline warning and the optimize affordance. */
  soft: () => ({ userText: PROFILE_LONG, draftText: PROFILE_LONG }),
  /** ③ Over the hard limit: saving is blocked by `HardLimitDialog`. */
  hard: () => ({ userText: PROFILE_TOO_LONG, draftText: PROFILE_TOO_LONG }),
  /** The profile switched off — cards stay visible, nothing is injected. */
  off: () => ({ enabled: false }),
};

/**
 * Mirrors `ProfileView` in `src-tauri/src/commands/profile.rs` field for
 * field. `userText`/`draftText` are `unwrap_or_default()` there, so they are
 * always strings and never null; `lastSummarizedAt` is **milliseconds** (the
 * table stores `now_ms()`), which is what `timeAgo` expects.
 *
 * By default the draft differs from the saved text, because that is the
 * interesting state: it is what makes the "restore draft" affordance render
 * at all.
 */
function profileView(): Record<string, unknown> {
  // 拍样张时整页换成样张那一份（写给一个真读者看的内容、书架上那三本书）。
  // `?profile=` 的六个状态和 `?shot=` 从不同时出现，所以两条路各走各的。
  if (isShooting()) return promoProfileView();
  const base = {
    userText: PROFILE_SHORT,
    draftText: `${PROFILE_SHORT}希望解释能短一点。`,
    enabled: true,
    softLimit: 500,
    // `profile_get_inner` computes `hard = soft * 2`; keep the fixture on that
    // rule so the over-limit variants land where the real backend puts them.
    hardLimit: 1000,
    cards: PROFILE_CARDS,
    newFollowupsSinceLastBatch: 8,
    lastSummarizedAt: Date.now() - 172_800_000,
    revisionCount: 3,
    batchSize: 20,
  };
  return { ...base, ...(PROFILE_VARIANTS[profileVariant()]?.() ?? {}) };
}

/**
 * Cards rewritten by the vocabulary panel's "regenerate" this session, keyed
 * by word id, so the snapshot section rereads the new one rather than the
 * seeded card. Real `update_vocab_card` writes definition, explanation and
 * snapshot in one transaction and refuses a blank definition; the sweep only
 * asserts that the round trip does not throw, so neither rule is modelled.
 */
const harnessRegeneratedCards = new Map<string, string>();

function offlineDictionaryStatus(override?: string) {
  const params = new URLSearchParams(location.search);
  const state = override ?? params.get("offlineDict") ?? "not_downloaded";
  const size = 66_009_548;
  return {
    ecdict: {
      state,
      downloadSize: size,
      downloadedBytes: state === "downloading" ? Math.round(size * 0.42) : 0,
      installedBytes: state === "installed" ? 62_013_440 : null,
      errorCode: null,
    },
    imported: params.get("mdx") === "1"
      ? [
          { id: "harness-mdx-1", title: "牛津高阶英汉双解词典（第 10 版）", entries: 185_324, bytes: 162_529_280, importedAt: 1 },
          { id: "harness-mdx-2", title: "柯林斯 COBUILD 英汉双解", entries: 47_310, bytes: 38_797_312, importedAt: 2 },
        ]
      : [],
  };
}

export const FIXTURES: Record<string, Fixture> = {
  /* ---------------------------------------------------------------- *
   * Boot / shell
   * ---------------------------------------------------------------- */
  app_ready: null,
  get_all_settings: () => ({ ...settings }),
  get_setting: (a: Args) => settings[String(a.key)] ?? null,
  set_setting: (a: Args) => {
    settings[String(a.key)] = String(a.value ?? "");
    return null;
  },
  set_settings_bulk: (a: Args) => {
    Object.assign(settings, (a.settings ?? {}) as Record<string, string>);
    return null;
  },
  get_book_settings: () => ({}),
  set_book_settings_bulk: null,
  delete_book_settings: () => ({}),
  list_reader_setting_conflicts: [],
  app_build_info: {
    version: "2.10.0-harness",
    upstream_baseline: "v2.10.0",
    commit: "0000000",
    built_at: new Date().toISOString(),
    channel: "harness",
    bundle_identifier: "com.klaragraff.lantern-harness",
    repository: "KlaraGraff/Lantern",
    upstream_repository: "KlaraGraff/Lantern",
  },
  log_webview_warning: null,
  set_traffic_light_position: null,
  read_traffic_lights: null,
  e2e_window_action: null,

  /* ---------------------------------------------------------------- *
   * Library
   * ---------------------------------------------------------------- */
  list_books: (a: Args) => {
    const filter = a.filter == null ? null : String(a.filter);
    const search = a.search == null ? null : String(a.search).toLowerCase();
    let books = LIBRARY.slice();
    if (filter === "reading" || filter === "finished" || filter === "unread") {
      books = books.filter((b) => b.status === filter);
    }
    if (search) {
      books = books.filter(
        (b) =>
          b.title.toLowerCase().includes(search) || b.author.toLowerCase().includes(search),
      );
    }
    return { books, next_cursor: null, total: books.length };
  },
  get_book: (a: Args) => bookById(a.id ?? a.bookId ?? a.book_id),
  get_book_counts: () => ({
    all: LIBRARY.length,
    reading: LIBRARY.filter((b) => b.status === "reading").length,
    finished: LIBRARY.filter((b) => b.status === "finished").length,
    unread: LIBRARY.filter((b) => b.status === "unread").length,
  }),
  check_book_available: (a: Args) => {
    const book = bookById(a.id ?? a.bookId ?? a.book_id);
    return book.available
      ? { status: "available", available: true }
      : { status: "missing", available: false };
  },
  diagnose_book_file: (a: Args) => {
    const book = bookById(a.id ?? a.bookId ?? a.book_id);
    return book.available
      ? { status: "available", available: true }
      : { status: "missing", available: false };
  },
  /**
   * `ImportBatchResult`. The picker is mocked as "user cancelled", so both
   * lists are empty — which is also the shape `Home.tsx` reads `.length` off
   * unconditionally, and the `{}` default stub therefore crashed it.
   */
  import_book_from_dialog: { imported: [], failures: [], on_shelf: [] },
  import_external_paths: { imported: [], failures: [] },
  list_collections: () => LIBRARY_COLLECTIONS.slice(),
  list_books_in_collection: () => LIBRARY.slice(0, 2).map((b) => b.id),
  update_reading_progress: false,
  // Browser fixtures acknowledge IPC only; they do not exercise native exit.
  reader_exit_register: null,
  reader_exit_ack: null,
  reader_close_saved: null,
  mark_finished: null,
  update_book_status: null,
  update_book_metadata: null,
  update_book_cover: null,
  cover_image_preview: () => new ArrayBuffer(0),
  /**
   * The parsed text book. Offsets are computed from the block texts here rather
   * than written down, so the fixture cannot drift out of agreement with
   * itself: `source_start` is where the block begins in a document whose blocks
   * are joined by a blank line, and the single span maps the whole block
   * one-to-one because none of this text needs normalizing.
   */
  get_text_book_document: () => {
    let cursor = 0;
    const blocks = TEXT_BOOK_BLOCKS.map((block) => {
      const source_start = cursor;
      const source_end = source_start + block.text.length;
      cursor = source_end + 2; // the "\n\n" that separates two blocks
      return {
        kind: block.kind,
        text: block.text,
        source_start,
        source_end,
        source_spans: [{ rendered_start: 0, source_start, length: block.text.length }],
        ...(block.depth === undefined ? {} : { depth: block.depth }),
      };
    });
    return {
      version: 1,
      source_sha256: "d".repeat(64),
      coordinate_space: "normalized_utf16",
      chunks: [{ blocks }],
      toc: blocks
        .filter((block) => block.kind === "heading")
        .map((block) => ({ title: block.text, depth: block.depth ?? 1, source_offset: block.source_start })),
    };
  },

  /* ---------------------------------------------------------------- *
   * Reader side panels
   * ---------------------------------------------------------------- */
  list_highlights: () => [...HIGHLIGHTS, ...harnessPromoted],
  // Derived rows are the one fixture with state: hiding or keeping one has to
  // actually take it off the list, or the panel's own undo has nothing to undo.
  list_auto_highlights: () =>
    AUTO_HIGHLIGHTS.filter((item) => !harnessDismissedAnchors.has(item.anchor)),
  set_auto_highlight_dismissed: (args: Args) => {
    const anchor = String(args.anchor ?? "");
    if (args.dismissed === false) harnessDismissedAnchors.delete(anchor);
    else harnessDismissedAnchors.add(anchor);
    return null;
  },
  promote_auto_highlight: (args: Args) => {
    const anchor = String(args.anchor ?? "");
    const source = AUTO_HIGHLIGHTS.find((item) => item.anchor === anchor);
    harnessDismissedAnchors.add(anchor);
    // Dated now, like the real command: a kept passage lands at the top of the
    // list rather than back where it was derived from.
    const promoted = {
      id: `promoted-${anchor}`,
      book_id: source?.book_id ?? "book-epub-reading",
      cfi_range: source?.cfi ?? "",
      color: "yellow",
      text_content: source?.text ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    };
    harnessPromoted.push(promoted);
    return promoted;
  },
  replace_highlights: () => HIGHLIGHTS.slice(),
  list_bookmarks: () => BOOKMARKS.slice(),
  add_bookmark: () => BOOKMARKS[0],
  add_highlight: () => HIGHLIGHTS[0],
  list_notes: (args: Args) => {
    const kind = args.anchorKind == null ? null : String(args.anchorKind);
    const notes = harnessNotes().filter((n) => kind === null || n.anchor_kind === kind);
    return { notes, total: notes.length, next_cursor: null };
  },
  list_context_notes: () => harnessNotes(),
  // Writes for real, so 「记住这里」 puts a row in the list the way the command
  // does: a new id when there is none, an in-place update when there is.
  save_note: (args: Args) => {
    const id = args.id == null ? `note-${harnessSavedNotes.length + 2}` : String(args.id);
    const now = Date.now();
    const existing = harnessSavedNotes.find((n) => n.id === id);
    const saved = {
      id,
      book_id: String(args.bookId ?? "book-epub-reading"),
      anchor_kind: String(args.anchorKind ?? "selection"),
      normalized_word: (args.word as string | null) ?? null,
      scope: String(args.scope ?? "book"),
      location: (args.location as string | null) ?? null,
      selected_text: (args.selectedText as string | null) ?? null,
      content: String(args.content ?? ""),
      content_format: "markdown",
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    if (existing) harnessSavedNotes[harnessSavedNotes.indexOf(existing)] = saved;
    else harnessSavedNotes.push(saved);
    return saved;
  },
  delete_note: (args: Args) => {
    const id = String(args.id ?? "");
    const at = harnessSavedNotes.findIndex((n) => n.id === id);
    if (at >= 0) harnessSavedNotes.splice(at, 1);
    else harnessDeletedNotes.add(id);
    return null;
  },
  // Shape mirrors `commands::annotations::{Annotation, AnnotationPage}`: one
  // row per anchor, a note folded onto the highlight it sits on, and a kept
  // place (`anchor_kind: "position"`) standing in for what used to be a
  // bookmark — its empty `content` is the bookmark, not an unfinished row.
  list_annotations: () => {
    // Note/highlight timestamps are milliseconds (`sync.next_logical_timestamp()`),
    // while the fixture module keeps seconds. Convert, and spread the rows over
    // the three bands the notes page separates on so all of them get drawn.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const when = [Date.now(), Date.now() - 2 * DAY_MS, Date.now() - 3 * DAY_MS, Date.now() - 40 * DAY_MS];
    // One band per row: created_at and updated_at of the same row share it.
    let row = -1;
    let half = 0;
    const at = () => {
      if (half++ % 2 === 0) row++;
      return when[Math.min(row, when.length - 1)];
    };
    const annotations = [
      ...HIGHLIGHTS.map((h) => ({
        id: `h:${h.id}`,
        highlight_id: h.id,
        note_id: null,
        book_id: h.book_id,
        book_title: "The Wind in the Willows",
        anchor_kind: "selection",
        normalized_word: null,
        scope: "book",
        location: h.cfi_range,
        selected_text: h.text_content,
        color: h.color,
        content: null,
        created_at: at(),
        updated_at: at(),
      })),
      ...harnessNotes().map((n) => ({
        id: `n:${n.id}`,
        highlight_id: null,
        note_id: n.id,
        book_id: n.book_id,
        book_title: "The Wind in the Willows",
        anchor_kind: n.anchor_kind,
        normalized_word: n.normalized_word,
        scope: n.scope,
        location: n.location,
        selected_text: n.selected_text,
        color: null,
        content: n.content,
        // A note written this session already carries a millisecond stamp;
        // a seeded one gets the next band.
        created_at: n.created_at > 1e12 ? n.created_at : at(),
        updated_at: n.updated_at > 1e12 ? n.updated_at : at(),
      })),
      ...BOOKMARKS.filter((b) => !harnessDeletedNotes.has(b.id)).map((b) => ({
        id: `n:${b.id}`,
        highlight_id: null,
        note_id: b.id,
        book_id: b.book_id,
        book_title: "The Wind in the Willows",
        anchor_kind: "position",
        normalized_word: null,
        scope: "book",
        location: b.cfi,
        selected_text: null,
        color: null,
        content: "",
        created_at: at(),
        updated_at: at(),
      })),
    ];
    const positions = annotations.filter((a) => a.anchor_kind === "position").length;
    const words = annotations.filter((a) => a.anchor_kind === "word").length;
    return {
      annotations,
      next_cursor: null,
      total: annotations.length,
      bare_highlights: HIGHLIGHTS.length,
      counts: {
        all: annotations.length,
        highlights: HIGHLIGHTS.length,
        with_notes: annotations.filter((a) => a.content).length,
        words,
        selections: annotations.length - positions - words,
        positions,
        marks: annotations.length - words,
        bare_highlights: HIGHLIGHTS.length,
      },
    };
  },

  /* ---------------------------------------------------------------- *
   * Vocabulary / learning
   * ---------------------------------------------------------------- */
  list_vocab_words: () => MARKED_WORDS.slice(),
  list_all_vocab_words: () => SAVED_WORDS.slice(),
  list_vocab_due_for_review: () => SAVED_WORDS.filter((w) => w.next_review_at <= nowMs()),
  check_vocab_exists: null,
  get_vocab_stats: {
    total: SAVED_WORDS.length,
    due_for_review: SAVED_WORDS.filter((w) => w.next_review_at <= nowMs()).length,
    learning: 2,
    mastered: 1,
    new: 1,
  },
  // `commands::vocab_learning::VocabLearningDashboard` — camelCase, the shape
  // `src/pages/reading-stats/tauri-adapter.ts` and the home dashboard read.
  get_vocab_learning_dashboard: ({ query }: Args) => ({
    query,
    lookupCount: 23,
    newWordsCount: SAVED_WORDS.length,
    masteredCount: 1,
    dueForReviewCount: SAVED_WORDS.filter((w) => w.next_review_at <= nowMs()).length,
    trendGranularity: "day",
    trend: Array.from({ length: 7 }, (_, i) => ({
      date: new Date(Date.now() - (6 - i) * 86_400_000).toISOString().slice(0, 10),
      count: [2, 0, 5, 3, 1, 8, 4][i],
    })),
    masteryDistribution: { total: SAVED_WORDS.length, newCount: 1, learningCount: 2, familiarCount: 2, masteredCount: 1 },
  }),
  // 拍样张时只有主角词有时间线 —— 六个词各挂三条事件，那张图就成了「每个词都
  // 恰好有完整履历」，而真实的生词本不长那样。
  list_mastery_events: ({ vocabWordId }: Args) =>
    (isShooting() && vocabWordId === PROMO_MASTERY_EVENTS[0].vocab_word_id
      ? PROMO_MASTERY_EVENTS
      : []),
  // `kind` is a tagged object, not a string — `ReviewPile` in
  // src/components/review/review-piles.ts. The old `kind: "due"` made
  // `PileCard` throw on `pile.kind.kind` the moment a pile had any words in
  // it, which only started happening once the fixture words became visible.
  list_review_piles: () => {
    if (isShooting()) {
      // 拍样张时按 `PROMO_PILE_PLAN` 排三堆，每堆的来由都对得上那几个词的履历。
      const pile = (kind: Record<string, unknown>, names: string[], hoursAgo: number) => {
        const words = names.map(savedWord);
        return { kind, word_ids: words.map((w) => w.id), words, newest_activity_at: nowMs() - hoursAgo * 3_600_000 };
      };
      const book = { book_id: SAVED_WORDS[0].book_id, book_title: SAVED_WORDS[0].book_title };
      return [
        pile({ kind: "repeat_lookups_in_book", ...book, solo_word_lookups: null, solo_word_glances: null }, PROMO_PILE_PLAN.repeat, 2),
        pile({ kind: "recent_chapter_lookups", ...book, chapter: PROMO_PILE_PLAN.chapter.label }, PROMO_PILE_PLAN.chapter.words, 5),
        pile({ kind: "long_unseen" }, PROMO_PILE_PLAN.longUnseen, 24 * 20),
      ];
    }
    const due = SAVED_WORDS.filter((w) => w.next_review_at <= nowMs());
    return [
      {
        kind: {
          kind: "repeat_lookups_in_book",
          // 这一堆是「在某本书里反复查过的词」，所以书名必须是这些词真正来自的
          // 那一本 —— 样张里是书架上那本，smoke 里是它自己那本。
          book_id: SAVED_WORDS[0].book_id,
          book_title: SAVED_WORDS[0].book_title,
          solo_word_lookups: null,
          solo_word_glances: null,
        },
        word_ids: due.map((w) => w.id),
        words: due,
        newest_activity_at: nowMs(),
      },
      {
        kind: { kind: "long_unseen" },
        word_ids: SAVED_WORDS.slice(3).map((w) => w.id),
        words: SAVED_WORDS.slice(3),
        newest_activity_at: SAVED_WORDS[4].created_at,
      },
    ];
  },
  // The marks shots turn the whole-word layer off: it paints every occurrence of
  // a saved word in one uniform style, and those two images are about the
  // per-mastery overlay that layer would otherwise stand in for.
  list_word_marks: () => MARK_STAGE_NOW ? [] : SAVED_WORDS.map((w) => ({ normalized_word: w.normalized_word, enabled: true })),
  list_word_mark_exceptions: [],
  list_lookup_occurrence_marks: [],
  // The reader's per-word read is the same lists filtered to one word, so the
  // harness answers it from whatever the lists answer (perf probes override
  // those), never from a second copy of the data.
  reader_marks_for_word: (args: Args) => {
    const word = String(args.word ?? "").trim();
    const key = word.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "").toLowerCase();
    const lower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    const vocabKeys = [...new Set([lower(word), lower(key)].filter(Boolean))];
    const read = (command: string) => {
      const override = (globalThis as { __PERF_OVERRIDES__?: Record<string, unknown> }).__PERF_OVERRIDES__?.[command];
      const value = override !== undefined
        ? (typeof override === "function" ? (override as (a: Args) => unknown)(args) : override)
        : resolveFixture(command, args);
      return (Array.isArray(value) ? value : []) as Array<Record<string, unknown>>;
    };
    const owned = (row: Record<string, unknown>) => row.normalized_word === key;
    return {
      keys: key ? [key] : [],
      vocab_keys: vocabKeys,
      vocab: read("list_vocab_words").filter((row) => vocabKeys.includes(lower(String(row.word ?? "")))),
      lookup_marks: read("list_lookup_occurrence_marks").filter(owned),
      rules: read("list_word_marks").filter(owned),
      exceptions: read("list_word_mark_exceptions").filter(owned),
    };
  },
  reader_marks_revision: "harness",
  list_word_forms: [],
  get_word_forms: [],
  find_covering_word_mark_rule: null,
  record_vocab_review: () => VOCAB[0],
  // The four states the vocabulary panel's saved-card section can be in, so
  // the sweep reaches the disclosure, its damaged-blob branch and its
  // "refreshed on" date instead of only the "no card" one an unstubbed
  // `Option<String>` would give it.
  get_vocab_card_snapshot: ({ wordId }: Args) => {
    const regenerated = harnessRegeneratedCards.get(String(wordId));
    if (regenerated !== undefined) return regenerated;
    // 样张的词没有存卡片：smoke 那张卡讲的是另一本书里的另一个词，挂到这里就
    // 是图上第一处假话。没有卡片这一支应用本来就不出声，画面也干净。
    if (isShooting()) return null;
    if (wordId === "vw-2") return "{ this one is corrupt";
    if (wordId === "vw-4" || wordId === "vw-5") return null;
    // A card rebuilt long after the word was collected, which is the whole
    // reason the stamp exists: this row's `created_at` is months older.
    if (wordId === "vw-3") return JSON.stringify({ ...CARD_SNAPSHOT, refreshedAt: nowMs() });
    return JSON.stringify(CARD_SNAPSHOT);
  },
  update_vocab_card: ({ id, definition, contextExplanation, cardSnapshot }: Args) => {
    // `null` means "leave this column alone", never "erase it" — the same rule
    // the real command follows, and the one the panel depends on when the
    // snapshot is refused for being over the size guard.
    if (typeof cardSnapshot === "string") harnessRegeneratedCards.set(String(id), cardSnapshot);
    const word = VOCAB.find((entry) => entry.id === id) ?? VOCAB[0];
    return {
      ...word,
      definition: typeof definition === "string" ? definition : word.definition,
      // Spread only when there is a value: the real command `COALESCE`s and
      // re-selects the row, so it can hand back an unchanged explanation but
      // never a blanked one.
      ...(typeof contextExplanation === "string" ? { context_explanation: contextExplanation } : {}),
      updated_at: nowMs(),
    };
  },

  /* ---------------------------------------------------------------- *
   * Dictionary / lookup
   * ---------------------------------------------------------------- */
  get_cached_lookup: null,
  // A handful of lookups in the book being read, newest first like the real
  // query, so the home page's 「上次读到」 has a chapter and its words.
  list_all_lookup_records: ({ bookId }: Args) => {
    const records = LOOKUP_RECORDS.filter((r) => bookId == null || r.book_id === bookId);
    return {
      records,
      next_cursor: null,
      total: records.length,
      books: LIBRARY.length > 0 ? [{ book_id: LIBRARY[0].id, title: LIBRARY[0].title, count: LOOKUP_RECORDS.length }] : [],
    };
  },
  list_lookup_records: ({ bookId }: Args) => LOOKUP_RECORDS.filter((r) => r.book_id === bookId),
  // Only the `memory` shot has a record to report, and only for its one word.
  word_memory_hint: ({ word }: Args) =>
    activeShotName() === "memory" && String(word ?? "").toLowerCase() === MEMORY_WORD ? { ...MEMORY_HINT } : null,

  /* ---------------------------------------------------------------- *
   * Reading stats
   * ---------------------------------------------------------------- */
  // `commands::reading_stats::ReadingStatsDashboard` — camelCase, seconds.
  get_reading_stats_dashboard: ({ query }: Args) => {
    const calendar = Array.from({ length: 30 }, (_, i) => {
      const activeSeconds = i % 4 === 3 ? 0 : (15 + (i % 7) * 5) * 60;
      const startedAt = Date.now() - i * 86_400_000 - activeSeconds * 1000;
      return {
        date: localDay(Date.now() - i * 86_400_000),
        activeSeconds,
        sessionCount: activeSeconds > 0 ? 1 : 0,
        booksTouched: activeSeconds > 0 ? 1 : 0,
        sessions: activeSeconds > 0 && LIBRARY.length > 0
          ? [{ sessionId: `rs-${i}`, bookId: LIBRARY[0].id, title: LIBRARY[0].title, startedAt, endedAt: startedAt + activeSeconds * 1000, activeSeconds }]
          : [],
      };
    }).reverse();
    const totalActiveSeconds = calendar.reduce((sum, day) => sum + day.activeSeconds, 0);
    const periodStart = Number((query as { periodStart?: number } | undefined)?.periodStart ?? 0);
    const periodEnd = Number((query as { periodEnd?: number } | undefined)?.periodEnd ?? Date.now());
    return {
      overview: {
        totalActiveSeconds,
        booksTouched: Math.min(LIBRARY.length, 2),
        completedBooks: LIBRARY.filter((b) => b.status === "finished").length,
        sessionCount: calendar.filter((day) => day.activeSeconds > 0).length,
        readingDays: calendar.filter((day) => day.activeSeconds > 0).length,
      },
      books: LIBRARY.slice(0, 2).map((b, i) => ({
        bookId: b.id,
        title: b.title,
        author: b.author,
        totalActiveSeconds: i === 0 ? Math.round(totalActiveSeconds * 0.7) : Math.round(totalActiveSeconds * 0.3),
        sessionCount: i === 0 ? 14 : 6,
        readingDays: i === 0 ? 12 : 5,
        lastReadAt: b.updated_at,
        completed: b.status === "finished",
        progress: b.progress,
      })),
      calendar,
      facts: {
        periodStart,
        periodEnd,
        totalActiveSeconds,
        sessionCount: 20,
        booksTouched: Math.min(LIBRARY.length, 2),
        completedBooks: 1,
        mostReadBookTitle: LIBRARY[0]?.title ?? null,
        mostReadBookSeconds: Math.round(totalActiveSeconds * 0.7),
        readingDays: 20,
        mostCommonHour: 21,
      },
      cachedReview: null,
      reviewPendingReason: null,
    };
  },
  get_reading_pace: { bookWordsPerMinute: 210, overallWordsPerMinute: 198 },
  facts: {},
  record_reading_session: { recorded: true },
  checkpoint_reading_session: { recorded: true },
  record_reading_behavior_batch: { recorded: 0 },
  generate_reading_review: null,

  /* ---------------------------------------------------------------- *
   * AI
   * ---------------------------------------------------------------- */
  ai_api_key_configured: true,
  ai_list_profiles: () => aiStore().profiles.map((profile) => ({ ...profile })),
  ai_active_profile: () => aiStore().profiles[0] ?? harnessProfile(),
  /**
   * `profile_id` and `state` are not decoration: `isAiConfigured()` joins the
   * credential back to its profile through `profile_id` and rejects anything
   * whose last test came back `invalid`. Without both fields the app decides
   * AI is unconfigured and the library grows a warning banner — which is a
   * fixture bug, not a finding.
   *
   * `?ai=none` takes the key away, for the screens that change without AI
   * (阅读辅助's greyed rows, the first-run card).
   */
  ai_list_credentials: (a: Args): AiCredential[] => {
    const store = aiStore();
    const id = a.profileId == null ? null : String(a.profileId);
    return id == null ? Object.values(store.credentials).flat() : (store.credentials[id] ?? []);
  },
  // The 模型 page writes through these; the harness keeps what it wrote so
  // adding, renaming and deleting can be walked through (`?aimodels=demo`).
  ai_create_profile: (a: Args) => {
    const store = aiStore();
    const profile = { ...harnessProfile(), ...profileFields(a), id: `harness-new-${++store.next}`, priority: store.profiles.length, last_latency_ms: null };
    store.profiles.push(profile);
    return profile;
  },
  ai_update_profile: (a: Args) => {
    const store = aiStore();
    const index = store.profiles.findIndex((profile) => profile.id === a.id);
    if (index < 0) throw new Error("AI_PROFILE_NOT_FOUND");
    store.profiles[index] = { ...store.profiles[index], ...profileFields(a) };
    return store.profiles[index];
  },
  ai_delete_profile: (a: Args) => {
    removeProfiles([String(a.id)]);
    return null;
  },
  ai_set_profile_enabled: (a: Args) => {
    const profile = aiStore().profiles.find((item) => item.id === a.id);
    if (profile) profile.enabled = Boolean(a.enabled);
    return null;
  },
  ai_reorder_profiles: (a: Args) => {
    const ids = (a.ids as string[]) ?? [];
    for (const profile of aiStore().profiles) profile.priority = ids.indexOf(profile.id);
    aiStore().profiles.sort((left, right) => left.priority - right.priority);
    return null;
  },
  ai_add_credential: (a: Args) => {
    const credential = harnessCredential(String(a.profileId), String(a.value ?? ""));
    aiStore().credentials[String(a.profileId)] = [credential];
    return credential;
  },
  ai_set_service_key: (a: Args) => {
    for (const id of (a.profileIds as string[]) ?? []) aiStore().credentials[id] = [harnessCredential(id, String(a.value ?? ""))];
    return null;
  },
  ai_rename_service: (a: Args) => {
    const ids = new Set((a.profileIds as string[]) ?? []);
    for (const profile of aiStore().profiles) if (ids.has(profile.id)) profile.label = String(a.label ?? "");
    return null;
  },
  ai_delete_service: (a: Args) => {
    removeProfiles((a.profileIds as string[]) ?? []);
    return null;
  },
  ai_add_service_models: (a: Args) => {
    const store = aiStore();
    const source = store.profiles.find((profile) => profile.id === a.sourceProfileId);
    if (!source) throw new Error("AI_PROFILE_NOT_FOUND");
    const sameService = store.profiles.filter((profile) => profile.label === source.label && profile.base_url === source.base_url && profile.provider === source.provider);
    const after = store.profiles.indexOf(sameService[sameService.length - 1] ?? source);
    const added = ((a.models as string[]) ?? []).map((model) => ({
      ...source,
      id: `harness-new-${++store.next}`,
      model,
      reasoning_effort: null,
      state: "active",
      last_error_kind: null,
      cooldown_until: null,
      last_latency_ms: null,
    }));
    store.profiles.splice(after + 1, 0, ...added);
    store.profiles.forEach((profile, priority) => { profile.priority = priority; });
    for (const profile of added) store.credentials[profile.id] = (store.credentials[source.id] ?? []).map((credential) => ({ ...credential, id: `cred-${profile.id}`, profile_id: profile.id }));
    return added;
  },
  ai_list_models: (a: Args) => demoModels() ? demoModelList(String(a.provider ?? "")) : ["harness-model-large", "harness-model-small"],
  // Model-list checks (`utils/modelCheck.ts`): nothing read yet, nothing to say.
  ai_model_checks: [],
  // Background work that waited for a busy service lately (R3): none.
  ai_slowed_at: null,
  ai_check_model: null,
  ai_check_models_due: [],
  // A desktop with Calibre installed, so the converted-books switch in
  // Settings › Advanced › Search model is on screen to look at.
  book_conversion_available: true,
  ai_reasoning_effort_options: { supported: false, options: [] },
  // The alias shots show a taught description alias (matched by meaning), which
  // only works with an embedding model behind it — so the promo shelf has one.
  ai_vector_retrieval_status: isShooting()
    ? { available: true, reason: null, dimensions: 1536, model: "harness-embed-3" }
    : { available: false, reason: "harness", dimensions: null, model: null },
  /**
   * `IndexDetails` as `IndexManagerModal.tsx` declares it. `sections` and
   * `chunks` must be arrays: the modal calls `.some()` on `sections` during
   * render with no guard, so a `{}` here empties the whole window.
   */
  ai_index_details: isShooting() ? PROMO_INDEX_DETAILS : {
    status: "ready",
    error: null,
    chunkCount: 42,
    embeddedCount: 42,
    embeddingModel: "harness-embed-3",
    indexedAt: nowMs(),
    overview: {
      sectionIndex: null,
      sectionTitle: null,
      content: "A mole, a rat, a toad, and a badger, on and beside a river.",
      userEdited: false,
    },
    sections: [
      {
        sectionIndex: 0,
        sectionTitle: "The River Bank",
        content: "Mole abandons spring cleaning and meets Rat.",
        userEdited: false,
      },
      {
        sectionIndex: 1,
        sectionTitle: "The Open Road",
        content: "Toad's caravan, and its first collision with a motor-car.",
        userEdited: true,
      },
    ],
    chunks: [
      { index: 0, sectionTitle: "The River Bank", snippet: "The Mole had been working very hard…" },
      { index: 1, sectionTitle: "The Open Road", snippet: "'Onward!' cried the Toad…" },
    ],
  },
  get_book_ai_state: { indexStatus: "missing", hasSummaries: false, summariesStale: false },
  ai_embedding_probe: { available: false, reason: "harness" },
  openai_oauth_status: { connected: false, account_id: null },
  list_all_chats: () => SHELF_CHATS.slice(),
  list_chats: () => SHELF_CHATS.slice(),
  get_chat: (a: Args) => SHELF_CHATS.find((c) => c.id === a.chatId) ?? SHELF_CHATS[0],
  create_chat: () => SHELF_CHATS[0],
  list_chat_messages: (a: Args) => {
    if (isShooting()) return (PROMO_CHAT_MESSAGES[String(a.chatId)] ?? []).slice();
    const params = new URLSearchParams(window.location.search);
    const messages = params.get("longchat") === "1"
      // A conversation several screens long, for the composer's "jump to latest".
      ? Array.from({ length: 8 }, (_, round) =>
        CHAT_MESSAGES.map((m) => ({ ...m, id: `${m.id}-r${round}` }))).flat()
      : CHAT_MESSAGES.slice();
    // The discussion ends on an answer that was cut off (`dropped`, `stopped`
    // or `interrupted`): the row that says so and offers 接着写. `waiting`: the
    // question only, its answer still being written (the snapshot below).
    const cutoff = params.get("cutoff");
    if (cutoff === "waiting") return [...messages, cutOffTurn(cutoff)[0]];
    return cutoff ? [...messages, ...cutOffTurn(cutoff)] : messages;
  },
  // The backend's live answer and its Stop (`commands/ai/answer.rs`). Nothing
  // is ever being written here — there is no AI backend — except with
  // `?cutoff=waiting`: an answer half written, waiting for its service to be
  // reachable again (the row under it; emulate offline for the other words).
  ai_chat_answer_snapshot: (a: Args) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("cutoff") !== "waiting" || a.chatId !== "chat-1") return null;
    const [, answer] = cutOffTurn("waiting");
    return {
      writing: true,
      requestId: "harness-waiting",
      messageId: answer.id,
      kind: "new",
      content: answer.content,
      reasoning: "",
      metadata: null,
      seq: 3,
      waiting: `AI_ROUTE_FAILED ${JSON.stringify({
        kind: "network",
        services: [{
          profileId: "harness", label: "", provider: "deepseek", model: "deepseek-flash",
          site: "https://api.deepseek.com", kind: "network", status: null, retryAt: null,
        }],
      })}`,
    };
  },
  ai_chat_stop: true,
  ai_network_changed: null,
  /**
   * The other half of the merged 问答 list. Without this the shape-guessed
   * stub answers `{}`, `useExplanations` stores an empty page, and every
   * explanation row — the passage rule, the markdown body, the jump-back
   * button, the whole `kind === "explanation"` arm of `useQaTimeline` — is
   * unreachable in the sweep while the page still looks like it rendered.
   *
   * Filters mirror `query_all_explanations` rather than being approximated,
   * because the two differ in a way that shows on screen: `total` and `items`
   * narrow to the selected book, but the `books` facets deliberately do not —
   * otherwise picking a book empties the dropdown you picked it from and
   * there is no way back to "all books".
   */
  list_explanations: (a: Args) => {
    const search = String(a.search ?? "").trim().toLowerCase();
    const bookId = a.bookId == null ? "" : String(a.bookId);
    const pageSize = Math.min(200, Math.max(1, Number(a.limit) || 50));

    const matchesSearch = (e: (typeof EXPLANATIONS)[number]) =>
      search === "" ||
      e.passage.toLowerCase().includes(search) ||
      e.explanation.toLowerCase().includes(search);

    // Newest first, id ascending as the tie-break — the same ordering the
    // command's `ORDER BY e.updated_at DESC, e.id ASC` produces, and the one
    // the cursor below assumes.
    const found = EXPLANATIONS.filter(matchesSearch).sort(
      (left, right) => right.updated_at - left.updated_at || left.id.localeCompare(right.id),
    );
    const scoped = found.filter((e) => bookId === "" || e.book_id === bookId);

    const cursor = a.cursor == null ? "" : String(a.cursor);
    const [cursorStamp, cursorId] = cursor.split(":");
    const after = cursor
      ? scoped.filter(
          (e) =>
            e.updated_at < Number(cursorStamp) ||
            (e.updated_at === Number(cursorStamp) && e.id > cursorId),
        )
      : scoped;

    const items = after.slice(0, pageSize);
    const last = items[items.length - 1];
    const facets = new Map<string, { book_id: string; book_title: string | null; count: number }>();
    for (const e of found) {
      const facet = facets.get(e.book_id) ?? { book_id: e.book_id, book_title: e.book_title, count: 0 };
      facet.count += 1;
      facets.set(e.book_id, facet);
    }
    return {
      items,
      next_cursor: after.length > pageSize && last ? `${last.updated_at}:${last.id}` : null,
      total: scoped.length,
      books: Array.from(facets.values()),
    };
  },
  save_chat_message: () => CHAT_MESSAGES[1],
  replace_chat_message: () => CHAT_MESSAGES[1],
  /**
   * The alias disclosure's "别的人" picker calls `list_person_aliases` and
   * renders whatever canonicals come back, so without a fixture the picker
   * opens onto its empty state and the whole confirm path is unreachable.
   * `add_person_alias` has to return a real id string — the receipt only
   * offers 撤销 when it has a row id to delete.
   */
  list_person_aliases: () => isShooting()
    ? promoAliasGroups(!ALIAS_TABLE_BEFORE_TEACHING)
    : PERSON_ALIAS_GROUPS.map((group) => ({ ...group })),
  // The low-confidence 「✓ 对」 writes through this, not `add_person_alias`; the
  // receipt only offers 撤销 when it gets a row id back.
  teach_description_alias: () => `pa-harness-${harnessAliasWrites++}`,
  add_person_alias: () => `pa-harness-${harnessAliasWrites++}`,
  /**
   * 「本章」's people: first-appearance sections as a real index would give
   * them for the promo book, cut at the section in the live location the same
   * way the backend's cutoff does.
   */
  list_people_so_far: (args: Args) => {
    const match = /^epubcfi\(\/6\/(\d+)/.exec(String(args?.location ?? ""));
    const section = match ? Number(match[1]) / 2 - 1 : 0;
    return [
      ["Mr. Bennet", 2], ["Mrs. Bennet", 2], ["Mr. Bingley", 2], ["Elizabeth", 3], ["Jane", 3], ["Mr. Darcy", 4],
      ["Sir William Lucas", 6], ["Charlotte Lucas", 6], ["Mary", 6], ["Mr. Collins", 14], ["Wickham", 16],
    ]
      .filter(([, first]) => (first as number) <= section)
      .map(([canonical, first]) => ({ canonical, firstSection: first }));
  },
  delete_person_alias: null,
  clear_person_aliases: null,
  build_person_aliases: () => PERSON_ALIAS_GROUPS.map((group) => ({ ...group })),
  /**
   * Hand-written because `ProfileContent` reads `state.draftText.length`
   * unguarded, and the shape-guessed stub omits the string — which took the
   * whole profile page down to its error boundary during the sweep. See
   * `profileView` above for the shape and the `?profile=` variants.
   */
  /**
   * README 的「预标注」样张：难词预注和难句译文。只在 `?shot=pregloss` 时给数据，
   * 其他时候和没开过一样是空的。引文必须是第二章正文里的原句，否则放不上去。
   */
  pregloss_visible: () => (activeShotName() === "pregloss" ? PROMO_PREGLOSS : []),
  pregloss_section: () => (activeShotName() === "pregloss" ? PROMO_PREGLOSS : []),
  weave_visible: () => (activeShotName() === "weave" ? PROMO_WEAVE : []),
  // Answers with the section's list, as weave_section does after filling.
  weave_section: () => (activeShotName() === "weave" ? PROMO_WEAVE : []),
  weave_claim_anchors: null,
  sentence_gloss_visible: () => (activeShotName() === "pregloss" ? PROMO_SENTENCE_GLOSS : []),
  sentence_gloss_section: () => (activeShotName() === "pregloss" ? PROMO_SENTENCE_GLOSS : []),
  profile_get: () => profileView(),
  profile_card_evidence: (a: Args) => {
    const entry = (isShooting() ? PROMO_PROFILE_EVIDENCE : PROFILE_EVIDENCE)[String(a.slot)];
    if (!entry) return null;
    return {
      slot: String(a.slot),
      kind: entry.kind,
      capturedAt: Date.now() - 172_800_000,
      payload: JSON.stringify(entry.payload),
    };
  },
  /**
   * Mirrors `injection_block` closely enough to be worth looking at: English
   * scaffolding, the reader's own text, then one `维度：结论` line per active
   * card. `text: null` when the profile is switched off, which is the state
   * the block's own empty copy exists for.
   */
  profile_injection_preview: () => {
    const view = profileView();
    if (!view.enabled) return { text: null, charCount: 0, locale: "zh" };
    const cards = (view.cards as { status: string; slot: string; conclusion: string }[])
      .filter((card) => card.status === "active");
    const userText = String(view.userText ?? "");
    if (!userText && cards.length === 0) return { text: null, charCount: 0, locale: "zh" };
    const labels: Record<string, string> = {
      vocab_explain: "词义讲解",
      syntax_explain: "句法讲解",
      reference_explain: "指代讲解",
      cultural_context: "文化背景",
      lookup_pattern: "查词取向",
      example_source: "举例来源",
      reply_pacing: "回答节奏",
    };
    const lines = cards.map((card) => `${labels[card.slot] ?? card.slot}：${card.conclusion}`);
    const text = [
      "The reader has described who they are and how they like things explained, and this application has derived a few observations from their own past questions. Both are below. They say how to pitch an answer — never what is true about the book, and never a topic to raise.",
      "",
      "[Reader profile]",
      userText,
      "",
      ...lines,
      "",
      "Where the reader's own words above and these derived observations disagree, the reader's own words win.",
      "[/Reader profile]",
    ].join("\n");
    return { text, charCount: text.length, locale: "zh" };
  },
  /**
   * Returns a bare string, not `{ text }` — `useProfile.optimizeText` types it
   * as `invoke<string>`, and the shape-guessed stub's `{}` would render the
   * compare panel with an empty "after" column that looks like a real result.
   * Shortened rather than echoed so the two columns visibly differ — cut on a
   * sentence boundary, because a screenshot of a half-sentence reads as a
   * rendering bug rather than as a rewrite.
   */
  profile_optimize_text: (a: Args) => {
    const text = String(a.text ?? "");
    const sentences = text.split(/(?<=[。！？.!?])/).filter(Boolean);
    const kept = sentences.slice(0, Math.max(1, Math.ceil(sentences.length * 0.6))).join("");
    const direction = a.direction ? `（按你给的方向：${String(a.direction)}）` : "";
    return `${kept || text}${direction}`;
  },
  ai_cancel: true,
  /**
   * 只在拍样张时有值（见 `DELIBERATE_REJECTIONS`）。返回值就是卡片渲染的东西，
   * 流式事件只影响「边生成边显示」，不影响最终那一屏，所以这里不必伪造事件。
   */
  ai_learning_card: (a: Args) => {
    // 等级会换掉卡片显示哪几块，所以内容也得按等级取 —— 取的就是应用自己读的
    // 那个 `cefr_level`，样张里没有第二套开关。
    if (activeShotName() === "memory" && String(a.text ?? "").trim().toLowerCase() === MEMORY_WORD) return MEMORY_CARD;
    const card = promoLearningCard(a.text, resolveSettings().cefr_level);
    if (!card) throw new Error(`harness: 样张里没有 "${String(a.text)}" 这张卡`);
    return card;
  },

  /* ---------------------------------------------------------------- *
   * Dictionary
   * ---------------------------------------------------------------- *
   * 查词卡是单击查词那一层的全部内容，而它的难点全在数据的形状上：`deliver`
   * 只有一个词性、十一条释义，`light` 有三四个词性、其中一个二十一条。默认桩
   * 给的空结构只渲染得出「词典里没有这个词」那一种，正好是唯一不用验的那种。
   * 所以这里放真数据 —— 行数裁切、末行有没有留白、「还有 N 条未显示」数得准
   * 不准，只有真文本量得出来。
   */
  dictionary_lookup_word: (a: Args) => {
    const word = String(a.word ?? "");
    const key = word.toLowerCase();
    // 有道查不到时后端是报错，不是返回空条目 —— 前端的 not-found 卡走的是
    // catch 那一支，所以这里也得抛。
    if (key === DICTIONARY_MISS) throw new Error("harness: 词典里没有这个词");
    // `?offline=1`：有道没有回应、也没下离线词典，查词卡走「要不要下载」那一支。
    // 说「没联网」还是「有道连不上」看浏览器是否在线（Playwright 的 setOffline）。
    // `?youdao=error`：有道回了错误（限流、出故障），网络是通的。
    const search = new URLSearchParams(location.search);
    if (search.get("offline") === "1") {
      throw new Error("DICTIONARY_OFFLINE_MISSING");
    }
    if (search.get("youdao") === "error") {
      throw new Error("DICTIONARY_SERVICE_ERROR_OFFLINE_MISSING");
    }
    const entry = DICTIONARY_ENTRIES[key] ?? GENERIC_DICTIONARY_ENTRY;
    return {
      word,
      phonetic: entry.phonetic,
      groups: entry.groups,
      fallbackSummary: null,
    };
  },

  /**
   * Hand-written because `AiRequestCountsSection` dereferences
   * `summary.current.byFeature` behind only a `if (!summary)` guard: the
   * shape-guessed `{}` the default stub returns for a struct crashed the whole
   * settings modal (and, with no error boundary in the app, the whole window).
   * Non-empty breakdown so the row list renders rather than the empty state.
   */
  ai_request_counts_summary: {
    current: {
      month: new Date().toISOString().slice(0, 7),
      total: 41,
      byFeature: [
        { feature: "explain", count: 18 },
        { feature: "dictionary", count: 12 },
        { feature: "chat", count: 7 },
        { feature: "autoAnalysis", count: 4 },
        // A slug this build has no label for: exercises the raw-name fallback.
        { feature: "word_forms", count: 0 },
      ],
    },
    previousTotal: 96,
  },

  /* ---------------------------------------------------------------- *
   * Settings sections that would otherwise render empty or spin
   * ---------------------------------------------------------------- */
  /** `?sync=1` shows the first reset step as it reads with iCloud sync on. */
  reset_data_summary: () => ({
    bookCount: LIBRARY.length,
    syncEnabled: new URLSearchParams(location.search).get("sync") === "1",
  }),
  reset_all_data: null,
  /**
   * `?sync=ok|too_large|compaction_failed` turns sync on and shows the sync
   * data row and, for the two paused states, the notice (package 11).
   */
  sync_status: () => {
    const params = new URLSearchParams(location.search);
    const state = params.get("sync") ?? (params.get("cloud") ? "ok" : null);
    const on = state === "ok" || state === "too_large" || state === "compaction_failed";
    const MB = 1024 * 1024;
    return {
      enabled: on,
      available: true,
      sync_enabled: on,
      shared_dir: on ? "~/Library/Mobile Documents/iCloud~com~lantern/Documents" : null,
      device_uuid: "harness-device",
      device_name: "Harness Mac",
      peers: on
        ? [{ device_uuid: "harness-phone", name: "iPhone", platform: "ios", app_version: "3.3.0",
             max_event_schema: 1, last_seen: Date.now() - 120_000, pending_events: 0 },
           ...(params.get("cloud") === "issues"
             ? [{ device_uuid: "0b5f2a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b", name: "Office PC", platform: "windows",
                  app_version: "4.0.0", max_event_schema: 1, last_seen: Date.now() - 2 * 86_400_000, pending_events: 0 }]
             : []),
           // Both switches on: a drive device relayed into the iCloud list.
           ...(params.get("both")
             ? [{ device_uuid: "5d2c7b1a-9e8f-4a6b-8c7d-1e2f3a4b5c6d", name: "Windows PC", platform: "windows",
                  app_version: "4.1.0", max_event_schema: 1, last_seen: Date.now() - 300_000, pending_events: 0,
                  relayed: true }]
             : [])]
        : [],
      pending_events: state === "too_large" ? 37 : state === "compaction_failed" ? 5 : 0,
      last_replay_at: on ? Date.now() - 60_000 : null,
      upload_paused: state === "too_large" || state === "compaction_failed" ? state : null,
      sync_data_bytes: on ? (state === "too_large" ? 70.2 * MB : 17.8 * MB) : null,
      sync_data_limit_bytes: 64 * MB,
      // `?cloud=` means this device syncs through the drive (on a Mac or
      // iPhone too, docs/impls/sync-channel-switches.md), alone or, with
      // `?both=1` (or `?both=standby`), alongside iCloud; `?moved=1` adds an
      // Apple device that left iCloud for the drive.
      channels: params.get("cloud")
        ? params.get("both") ? ["icloud", "webdav"] : ["webdav"]
        : on ? ["icloud"] : [],
      moved_peers: on && params.get("moved") === "1"
        ? [{ device_uuid: "3c9a1d2e-4b5f-4a6b-9c8d-7e6f5a4b3c2d", name: "maple 的 iPhone", platform: "ios",
             moved_to: "webdav", moved_at: Date.now() - 3_600_000 }]
        : [],
    };
  },
  /**
   * AI 服务和密钥的设备间同步（credential_sync）。`?cloud=` 时网盘一路也开着：
   * `?aiPair=1` 这台设备还没配对，否则已配对。苹果平台钥匙串可用，其余没有。
   */
  ai_config_sync_status: () => {
    const params = new URLSearchParams(location.search);
    const apple = ["macos", "ios"].includes(params.get("platform") ?? "macos");
    return {
      enabled: true,
      available: apple,
      lastSyncedAt: Date.now() - 60_000,
      lastError: null,
      drive: params.get("cloud") ? (params.get("aiPair") === "1" ? "needsPairing" : "ready") : null,
      driveSyncedAt: params.get("cloud") ? Date.now() - 60_000 : null,
      driveError: null,
    };
  },
  ai_config_sync_pairing_code: () =>
    "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567-ABCD-EFGH-IJKL-MNOP-QRST",
  ai_config_sync_set_enabled: () => null,
  ai_config_sync_now: () => null,
  ai_config_sync_pair: () => null,
  /**
   * 网盘同步（Windows，`?platform=windows`）。`?cloud=ok` 已连接且正常，
   * `?cloud=issues` 已连接、每种要用户处理的情况各来一条；不带就是未登录。
   */
  remote_sync_status: () => {
    const params = new URLSearchParams(location.search);
    const cloud = params.get("cloud");
    if (cloud !== "ok" && cloud !== "issues") {
      return { signed_in: false, provider: null, server_url: null, username: null, running: false, status: null };
    }
    const issues = cloud === "issues";
    const both = params.get("both");
    return {
      signed_in: true,
      alongside_icloud: Boolean(both),
      provider: "nutstore",
      server_url: "https://dav.jianguoyun.com/dav/",
      username: "reader@example.com",
      running: true,
      status: {
        passes: 12,
        last_success_ms: Date.now() - (issues ? 3 * 3_600_000 : 120_000),
        last_error: issues ? "offline" : null,
        failures_in_a_row: issues ? 2 : 0,
        own_conflict: issues ? "logs/harness-device.jsonl" : null,
        refused: issues ? [["logs/0b5f2a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b.snapshot.json", 99_000_000]] : [],
        failed: issues ? [["books/big.epub", "too_large"], ["covers/a.img", "interrupted"]] : [],
        held_deletions: issues ? Array.from({ length: 8 }, (_, i) => `books/old-${i}.epub`) : [],
        remote_only_books: 0,
        last_bytes_up: 0,
        last_bytes_down: 0,
        relay: both ? { active: both !== "standby", by_name: both === "standby" ? "MacBook Air" : null } : null,
      },
    };
  },
  remote_sync_test: () => null,
  remote_sync_enable: () => null,
  remote_sync_disable: () => null,
  remote_sync_now: () => null,
  remote_sync_set_foreground: () => null,
  remote_sync_leave_icloud: () => null,
  remote_sync_add_icloud: () => null,
  remote_sync_confirm_deletions: () => null,
  remote_sync_take_over: () => null,
  remote_sync_retry_failed: () => null,
  /**
   * MCP 那一节读的是 `McpIntegrationStatus`（`commands/mcp.rs`）：哪个客户端已经
   * 登记、写权限开没开、二进制在哪。三个开关都是「点完再问一次状态」，所以这里
   * 记一份可变状态 —— 否则点下去界面纹丝不动，看起来像坏了。
   */
  mcp_integration_status: () => ({ ...MCP_STATE, binary_path: MCP_BINARY_PATH }),
  mcp_set_integration: (a: Args) => {
    const key = String(a.client) === "codex" ? "codex" : "claude_code";
    MCP_STATE[key] = Boolean(a.enabled);
    return null;
  },
  mcp_set_write_access: (a: Args) => {
    MCP_STATE.write_enabled = Boolean(a.enabled);
    return null;
  },
  mcp_list_pending_approvals: [],
  library_backup_status: () => ({ ...LIBRARY_BACKUP_STATE }),
  // The native picker, cancelled: nothing changes.
  library_backup_choose_dir: null,
  library_backup_run: () => {
    if (LIBRARY_BACKUP_STATE.online) LIBRARY_BACKUP_STATE.last_at = Date.now();
    return { ...LIBRARY_BACKUP_STATE };
  },
  library_backup_cancel: () => {
    LIBRARY_BACKUP_STATE.running = false;
    return null;
  },
  library_backup_set_auto: (a: Args) => {
    LIBRARY_BACKUP_STATE.auto = Boolean(a.enabled);
    return { ...LIBRARY_BACKUP_STATE };
  },
  // 启动失败提示页（`startup_failure.rs` 的 `StartupFailureInfo`）。平时是 null；
  // `?startupFailure=library|library-full|secrets` 换成三种失败，方便截图。
  startup_failure: () => {
    const kind = new URLSearchParams(location.search).get("startupFailure");
    if (kind === "library") {
      return { store: "library", reason: "damaged", detail: "Database error: file is not a database", can_restore: true };
    }
    if (kind === "library-full") {
      return { store: "library", reason: "disk_full", detail: "Database error: database or disk is full", can_restore: true };
    }
    if (kind === "secrets") {
      return { store: "secrets", reason: "unknown", detail: "CREDENTIAL_DB_JOURNAL_MODE_UNSAFE:wal", can_restore: false };
    }
    return null;
  },
  startup_restore_choose: (a: Args) => resolveFixture("library_restore_choose", a),
  startup_restore_apply: null,
  // 从备份恢复：选好文件夹后列出最近三天的数据快照（`RestorePreview`）。
  library_restore_choose: () => ({
    dir: LIBRARY_BACKUP_STATE.dir ?? "/Volumes/NAS/Lantern 备份",
    versions: [0, 1, 2].map((daysAgo) => {
      const at = Date.now() - daysAgo * 24 * 60 * 60 * 1000 - 60 * 60 * 1000;
      const date = new Date(at).toISOString().slice(0, 10);
      return {
        name: `lantern-data-${date}.db`,
        date,
        saved_at: at,
        books: 128,
        highlights: 412 - daysAgo * 6,
        notes: 57 - daysAgo,
        vocab: 936 - daysAgo * 11,
      };
    }),
  }),
  library_restore_apply: null,
  // 导出到其他设备 / 从其他设备导入（`sync::transfer`）。导出：保存框选好后的结果；
  // 导入：选好文件后的预览（来自一台 Windows，有 2 本重复书）。
  transfer_export: () => ({
    bytes: 87_400_000,
    counts: { books: 128, highlights: 412, notes: 57, vocabWords: 936, chats: 12, collections: 4, bookFiles: 128 },
    missingFiles: 0,
  }),
  transfer_choose_import: () => ({
    fileName: "Lantern-DESKTOP-W11-2026-12-03.lantern",
    preview: {
      manifest: {
        format: "lantern-transfer",
        v: 12,
        minReader: 12,
        writerV: 12,
        appVersion: "4.1.0",
        device: "bbbbbbbb-0000-4000-8000-000000000001",
        deviceName: "DESKTOP-W11",
        platform: "windows",
        exportedAt: Date.now() - 2 * 60 * 60 * 1000,
        snapshotId: "01KXNWV7QDQKNLWS4O1LFS4X8G",
        includesBooks: true,
        counts: { books: 46, highlights: 203, notes: 31, vocabWords: 388, chats: 5, collections: 2, bookFiles: 46 },
      },
      block: null,
      counts: { books: 46, highlights: 203, notes: 31, vocabWords: 388, chats: 5, collections: 2, bookFiles: 46 },
      deletedHere: 1,
      duplicateBooks: 2,
      newBooks: 9,
    },
  }),
  transfer_import: () => ({
    counts: { books: 46, highlights: 203, notes: 31, vocabWords: 388, chats: 5, collections: 2, bookFiles: 46 },
    filesCopied: 18,
    shared: true,
  }),
  transfer_cancel_import: null,
  // 形状和 `mcp_config_snippet` 一样：serde 的 pretty JSON，两个空格。
  mcp_config_snippet: JSON.stringify(
    { mcpServers: { lantern: { command: MCP_BINARY_PATH, args: ["mcp"] } } },
    null,
    2,
  ),
  enhanced_font_status: { installed: false, enabled: false, downloading: false, bytes: 0 },
  // `?offlineDict=installed|waiting|downloading` 和 `?mdx=1` 切换设置页离线
  // 词典那几行的状态；默认是还没下载、也没导入词典。
  offline_dictionary_status: () => offlineDictionaryStatus(),
  offline_dictionary_download: () => offlineDictionaryStatus("waiting"),
  offline_dictionary_cancel: () => offlineDictionaryStatus("not_downloaded"),
  offline_dictionary_remove_ecdict: () => offlineDictionaryStatus("not_downloaded"),
  offline_dictionary_remove_mdx: () => offlineDictionaryStatus(),
  list_custom_fonts: [],
  // The native picker, cancelled: nothing to copy, nothing changes.
  import_reader_background: null,
  clear_reader_background: null,
  speech_cache_stats: { bytes: 1_240_000, entries: 18, limitBytes: 200_000_000 },
  speech_voice_options: { options: ["en-US-AriaNeural", "en-GB-SoniaNeural"], updated_at: nowMs() },
  speech_list_models: ["tts-1"],
  speech_custom_key_configured: false,
  /** `OcrPackageStatus` / `OcrAssetsOverview` — see `src/ocr/types.ts`. */
  ocr_package_status: { state: "installed", version: "1.4.2", installedBytes: 96_000_000 },
  ocr_assets_overview: {
    totalBytes: 12_400_000,
    items: [
      {
        assetId: "ocr-asset-1",
        bookId: BOOKS[2].id,
        title: BOOKS[2].title,
        byteSize: 12_400_000,
        createdAt: nowMs(),
        availability: "local",
        canReleaseLocal: true,
      },
    ],
  },
  ocr_job_status: null,
  list_language_assessments: [],
  summarize_language_assessments: null,
  get_level_observation: null,
  // As the backend does: the job registry writes the switch into the settings
  // table and tells no settings reader (the app broadcasts it itself).
  set_auto_analysis_enabled: (a: Args) => {
    const id = String(a.jobId ?? "");
    settings[`auto_analysis_enabled_${id}`] = a.enabled ? "true" : "false";
    return { id, trigger: "", enabled: Boolean(a.enabled), autoCalls: 0, autoTokens: 0, manualRuns: 0, recommendAuto: false };
  },
  /**
   * Shape mirrors `AutoAnalysisConsoleData` in
   * `src/components/settings/auto-analysis.ts` (camelCase, per the Rust
   * `#[serde(rename_all = "camelCase")]`). All four real job ids, a mix of on
   * and off, and one `recommendAuto` row so the recommendation banner renders.
   */
  auto_analysis_console: {
    // Every registered job, in `JOBS` order (commands/auto_analysis.rs).
    jobs: [
      ["grounding_context", "book_imported", true, 412, 1_160_000],
      ["person_aliases", "book_imported", true, 2, 1_800],
      ["reading_review", "book_finished", true, 3, 18_400],
      ["review_pile_curation", "daily", false, 0, 0],
      ["followup_difficulty", "batch", true, 11, 5_900],
      ["user_profile", "batch", true, 2, 7_300],
      ["pregloss", "chapter_opened", true, 64, 260_000],
      ["sentence_gloss", "chapter_opened", true, 64, 190_000],
      ["weave", "chapter_opened", true, 0, 0],
      ["book_summary", "discussion_started", true, 45, 130_000],
    ].map(([id, trigger, enabled, autoCalls, autoTokens]) => ({
      id, trigger, enabled, everEnabled: enabled || id === "review_pile_curation", autoCalls, autoTokens,
      manualRuns: id === "review_pile_curation" ? 6 : 0,
      recommendAuto: id === "review_pile_curation",
    })),
    autoTokens: 1_772_400,
    userTokens: 2_950_000,
    ratioPercent: 60,
    providers: ["openai"],
  },
  get_book_difficulty: (a: Args) => promoDifficulty(a.bookId ?? a.book_id) ?? ({
    bookId: String(a.bookId ?? a.book_id ?? BOOKS[0].id),
    status: "ready",
    totalTokens: 84_000,
    distinctWords: 6_200,
    band1: 4200,
    band2: 1100,
    band3: 500,
    band4: 240,
    band5: 100,
    bandUnlisted: 60,
    sourceSha256: "a".repeat(64),
    computedAt: new Date().toISOString(),
    error: null,
    override: null,
    stale: false,
  }),
  get_book_difficulty_sections: (a: Args) =>
    isShooting() && String(a.bookId ?? a.book_id) === "moby-dick"
      ? MOBY_DICK_SECTIONS.map((section, index) => ({ sectionOrder: index, chapterTitle: section.title, ...section }))
      : [],
  get_vocab_pass_rates: () => (isShooting() ? { ...PROMO_PASS_RATES } : {
    bandPassRates: [0.98, 0.95, 0.9, 0.7, 0.4],
    scorableLookups: 320,
    spanDays: 40,
    sufficient: true,
  }),
  // Coverage. The numbers are chosen to land on a *point* rather than a range
  // (enough baseline books, a narrow "眼熟" band), because the interval state
  // is the one that shows nothing and would leave the sweep unable to tell a
  // working card from a broken one.
  //
  // 拍样张时换成真数出来的那一份：README 上的百分比不能是编的，所以
  // `scripts/promo-coverage.mjs` 拿真 EPUB 按端上的规则数了一遍。
  get_book_coverage: (a: Args) => (isShooting() ? promoBookCoverage(a.bookId ?? a.book_id) : {
    bookId: String(a.bookId ?? a.book_id ?? BOOKS[0].id),
    status: "done",
    totalTokens: 84_000,
    distinctWords: 6_200,
    masteredTokens: 79_400,
    familiarTokens: 620,
    nameTokens: 1_180,
    unknownTokens: 2_800,
    nameWords: 46,
    unknownWords: 540,
    masteredForms: 8_130,
    familiarForms: 1_240,
    baselineBooks: 6,
    profileAt: new Date().toISOString(),
    sourceSha256: "a".repeat(64),
    computedAt: new Date().toISOString(),
    error: null,
    stale: false,
  }),
  get_vocab_profile: isShooting() ? promoVocabProfile() : {
    booksRead: 6,
    singleBookTitle: null,
    singleBookProgress: null,
    exposureTokens: 214_682,
    exposureWords: 9_370,
    lookupRecords: 1_842,
    lookupDays: 96,
    vocabWords: 612,
    reviewedWords: 380,
    masteredForms: 8_130,
    familiarForms: 1_240,
    updatedAt: Date.now(),
  },
  get_book_unknown_words: isShooting() ? promoUnknownWords() : [
    { word: "gunwale", tokens: 61, gloss: "舷缘", encounters: 12, lookups: 3, familiar: false },
    { word: "scrimshaw", tokens: 18, gloss: null, encounters: 4, lookups: 0, familiar: true },
    { word: "davit", tokens: 7, gloss: null, encounters: 0, lookups: 0, familiar: false },
  ],
  list_shelf_coverage: isShooting() ? promoShelfCoverage() : BOOKS.map((book, index) => ({
    bookId: book.id,
    totalTokens: 84_000,
    masteredTokens: 79_400 - index * 900,
    familiarTokens: 620,
    nameTokens: 1_180,
    baselineBooks: 6,
  })),
  preview_vocab_profile_clear: {
    autoMasteryWords: 8_130,
    exposureRecords: 214_682,
    computedBooks: 6,
    manualWords: 282,
    vocabWords: 612,
  },
  export_vocab_backup: { version: 1, words: VOCAB.slice(), exported_at: nowMs() },
};

/**
 * `get_book_difficulty` on the promo shelf, for the two books the open-book
 * card reads (`difficulty.generated.ts` — counted, not invented). `null` for
 * every other book and outside a shot, which falls back to the generic row.
 */
function promoDifficulty(bookId: unknown): Record<string, unknown> | null {
  const id = String(bookId ?? "");
  const counted = !isShooting() ? null : id === "moby-dick" ? MOBY_DICK_DIFFICULTY : id === "jane-eyre" ? JANE_EYRE_DIFFICULTY : null;
  if (!counted) return null;
  const base = {
    bookId: id,
    sourceSha256: id.padEnd(64, "0").slice(0, 64),
    computedAt: new Date().toISOString(),
    error: null,
    override: null,
    stale: false,
  };
  return { ...base, status: "done", ...counted };
}

/**
 * `?aimodels=demo`: a reader with two services — a relay serving Luna and
 * Terra on one key, and DeepSeek whose balance ran out — so the 模型 page shows
 * services, several models under one key, and a problem on a service.
 */
function demoModels(): boolean {
  try {
    return new URLSearchParams(location.search).get("aimodels") === "demo";
  } catch {
    return false;
  }
}

function demoProfile(id: string, priority: number, patch: Partial<AiProfile>): AiProfile {
  return { ...harnessProfile(), id, priority, last_used_at: nowMs() - 60_000, last_latency_ms: 840, temperature: 0.3, ...patch };
}

const DEMO_PROFILES: AiProfile[] = [
  demoProfile("demo-luna", 0, { label: "BookRelay", provider: "custom", base_url: "https://api.relay-books.com/v1", model: "gpt-6-luna" }),
  demoProfile("demo-terra", 1, { label: "BookRelay", provider: "custom", base_url: "https://api.relay-books.com/v1", model: "gpt-6.1-terra", reasoning_effort: "low" }),
  demoProfile("demo-deepseek", 2, {
    label: "DeepSeek",
    provider: "deepseek",
    base_url: "https://api.deepseek.com",
    model: "deepseek-flash",
    state: "quota",
    cooldown_until: nowMs() + 45 * 60_000,
    last_error_kind: "quota",
  }),
];

function demoCredentials(profileId: string): AiCredential[] {
  const suffix = profileId === "demo-deepseek" ? "a1b2" : "3f9a";
  return [{
    id: `cred-${profileId}`,
    profile_id: profileId,
    label: "API 密钥",
    enabled: true,
    state: profileId === "demo-deepseek" ? "quota" : "active",
    priority: 0,
    masked_suffix: suffix,
    cooldown_until: null,
    last_error_kind: null,
    last_used_at: null,
  }];
}

function demoModelList(provider: string): string[] {
  if (provider === "deepseek") return ["deepseek-flash", "deepseek-v4-pro"];
  return ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "claude-sonnet-5", "deepseek-flash", "gemini-3-flash", "qwen3.5-plus", "text-embedding-4"];
}

interface AiStore {
  profiles: AiProfile[];
  credentials: Record<string, AiCredential[]>;
  next: number;
}

let AI_STORE: AiStore | null = null;

/** The AI models and keys as the harness's settings pages have left them, built on first use from the URL. */
function aiStore(): AiStore {
  if (AI_STORE) return AI_STORE;
  if (demoModels()) {
    const profiles = DEMO_PROFILES.map((profile) => ({ ...profile }));
    AI_STORE = { profiles, credentials: Object.fromEntries(profiles.map((profile) => [profile.id, demoCredentials(profile.id)])), next: 0 };
    return AI_STORE;
  }
  const noKey = (() => {
    try {
      return new URLSearchParams(location.search).get("ai") === "none";
    } catch {
      return false;
    }
  })();
  AI_STORE = {
    profiles: [harnessProfile()],
    credentials: noKey ? {} : {
      "profile-1": [{
        id: "cred-1",
        profile_id: "profile-1",
        label: "Harness key",
        enabled: true,
        state: "active",
        priority: 0,
        masked_suffix: "harness",
        cooldown_until: null,
        last_error_kind: null,
        last_used_at: null,
      }],
    },
    next: 0,
  };
  return AI_STORE;
}

function removeProfiles(ids: string[]): void {
  const store = aiStore();
  const gone = new Set(ids);
  store.profiles = store.profiles.filter((profile) => !gone.has(profile.id));
  for (const id of gone) delete store.credentials[id];
}

/** The profile columns an `ai_create_profile` / `ai_update_profile` call carries. */
function profileFields(a: Args): Partial<AiProfile> {
  const fields: Partial<AiProfile> = {};
  if (a.label != null) fields.label = String(a.label);
  if (a.provider != null) fields.provider = String(a.provider);
  if (a.authMode != null) fields.auth_mode = a.authMode as AiProfile["auth_mode"];
  if ("baseUrl" in a) fields.base_url = (a.baseUrl as string | null) ?? null;
  if (a.apiMode != null) fields.api_mode = a.apiMode as AiProfile["api_mode"];
  if (a.model != null) fields.model = String(a.model);
  if (a.temperature != null) fields.temperature = Number(a.temperature);
  if ("reasoningEffort" in a) fields.reasoning_effort = (a.reasoningEffort as string | null) ?? null;
  if (a.reasoningEffortAllFeatures != null) fields.reasoning_effort_all_features = Boolean(a.reasoningEffortAllFeatures);
  if ("keepAlive" in a) fields.keep_alive = (a.keepAlive as string | null) ?? null;
  if (a.enabled != null) fields.enabled = Boolean(a.enabled);
  return fields;
}

function harnessCredential(profileId: string, value: string): AiCredential {
  return {
    id: `cred-${profileId}`,
    profile_id: profileId,
    label: "API key",
    enabled: true,
    state: "active",
    priority: 0,
    masked_suffix: value.slice(-4) || "••••",
    cooldown_until: null,
    last_error_kind: null,
    last_used_at: null,
  };
}

function harnessProfile(): AiProfile {
  return {
    id: "profile-1",
    label: "Harness profile",
    provider: "openai",
    // `?bgmodel=` (see fixture-data) or, with no background model, `?pmodel=`.
    model: new URLSearchParams(location.search).get("pmodel") || new URLSearchParams(location.search).get("bgmodel")?.replace(/^none$/, "") || "harness-model-large",
    base_url: "https://example.invalid/v1",
    enabled: true,
    auth_mode: "api_key",
    api_mode: "auto",
    priority: 0,
    state: "active",
    cooldown_until: null,
    last_error_kind: null,
    last_used_at: null,
    last_latency_ms: null,
    temperature: 0.7,
    reasoning_effort: null,
    reasoning_effort_all_features: false,
    keep_alive: null,
  };
}

/**
 * Commands the harness answers with a rejection on purpose, because the real
 * ones need a network or a native dialog. Rejections from this list are tagged
 * so the sweep does not report them as app bugs.
 */
export const DELIBERATE_REJECTIONS: Record<string, string> = {
  ai_chat: "harness: no AI backend",
  ai_explain: "harness: no AI backend",
  ai_translate_passage: "harness: no AI backend",
  // 拍样张时这一条让位给 `ai_learning_card` 的固定卡片：查词卡是那批图的
  // 主角，而 `LearningCardController` 拿到返回值就直接渲染，走的和线上是同
  // 一条路径 —— 不需要一个假的流式后端，也就不算走后门。
  ...(isShooting() ? {} : { ai_learning_card: "harness: no AI backend" }),
  ai_xray: "harness: no AI backend",
  ai_vocab_gloss: "harness: no AI backend",
  ai_custom_action: "harness: no AI backend",
  ai_generate_title: "harness: no AI backend",
  ai_optimize_prompt: "harness: no AI backend",
  ai_test_profile: "harness: no AI backend",
  dictionary_gloss: "harness: no dictionary backend",
  speech_edge_audio: "harness: no speech backend",
  speech_custom_audio: "harness: no speech backend",
  speech_dictionary_audio: "harness: no speech backend",
};

/** One question and an answer that stops partway, marked with why. */
function cutOffTurn(reason: string) {
  return [
    {
      id: "msg-cut-q",
      chat_id: "chat-1",
      role: "user",
      content: "Why does Mole leave his spring-cleaning?",
      context: null,
      metadata: null,
      created_at: Date.now() - 60_000,
      updated_at: Date.now() - 60_000,
    },
    {
      id: "msg-cut-a",
      chat_id: "chat-1",
      role: "assistant",
      content: "Spring is in the air, and the whitewash suddenly seems like a prison. He throws down the brush, says \"Bother!\" and \"O blow!\" and scrapes his way up the tunnel until his snout comes out into the sunlight of the meadow, where",
      context: null,
      metadata: JSON.stringify({ incomplete: reason }),
      created_at: Date.now() - 50_000,
      updated_at: Date.now() - 50_000,
    },
  ];
}

export function hasFixture(command: string): boolean {
  return Object.prototype.hasOwnProperty.call(FIXTURES, command);
}

export function resolveFixture(command: string, args: Args): unknown {
  const fixture = FIXTURES[command];
  return typeof fixture === "function" ? (fixture as (a: Args) => unknown)(args) : fixture;
}
