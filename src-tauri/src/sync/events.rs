//! Event schema — the wire format every mutating command writes into the
//! per-device log and every replay tick consumes.
//!
//! An `Event` is one line of JSON in `<device>.jsonl`. It has a fixed
//! envelope (`id`, `ts`, `device`, `v`) plus a tagged body discriminated by
//! the `type` field. Unknown top-level fields are captured in `extra` so a
//! future schema version can add metadata without breaking old readers that
//! re-serialize the event back into a snapshot.
//!
//! Timestamps are `i64` unix milliseconds, matching the DB after migration
//! 009. The `id` is a ULID string — its leading 48 bits encode the same
//! millisecond, so sorting by `id` is equivalent to sorting by `(ts, tiebreak)`
//! within a single device.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Schema version written by this client. Version 2 introduces learning notes
/// and whole-book word-marker rules; version 3 adds per-location exceptions;
/// version 4 adds synced book summaries; version 5 preserves summary edits;
/// version 6 adds LWW replacement of an existing assistant message; version 7
/// adds immutable OCR-derived book assets and their tombstones; version 8 adds
/// the imported-font catalog and a whitelisted subset of settings keys; version
/// 9 lets `setting.set` carry `null` to delete a per-book override; version 10
/// gives the same `null` meaning to a *global* setting, which version 9 read
/// and discarded as a documented no-op; version 11 adds `vocab.definition.set`,
/// the first event that may rewrite a saved word's definition; version 12 adds
/// `auto_highlight.dismissal.set`, which hides one derived highlight; version
/// 13 adds `vocab.review.append`, the first append-only event — see its
/// doc comment for why it arbitrates nothing; version 14 adds `vocab.card.set`,
/// which rewrites a saved word's whole learning card in one write; version 16
/// adds `pregloss.feedback.set`, the reader's 「这个我会」 / lookup verdict on
/// one sense of a word, which follows them across devices.
/// Readers retain old-version support while older clients reject newer
/// envelopes instead of advancing their watermark past data they cannot apply.
// Version 15 arbitrates mutable book fields independently.
pub const EVENT_SCHEMA_VERSION: u32 = 16;
pub const MIN_SUPPORTED_EVENT_SCHEMA_VERSION: u32 = 1;

pub fn is_supported_event_schema_version(version: u32) -> bool {
    (MIN_SUPPORTED_EVENT_SCHEMA_VERSION..=EVENT_SCHEMA_VERSION).contains(&version)
}

/// The `settings` and `book_settings` tables stay local-only by design --
/// `docs/impls/archive/sync/q31-sync.md` calls them per-screen UI preferences,
/// and that is right for theme, font size, and line height. Font *identity* is
/// the exception: a font is something the user acquired and chose, so it is
/// library-shaped rather than screen-shaped, and without it a synced font file
/// arrives on the second device with nothing selecting it.
///
/// Marker visibility is the second exception, for the same reason read the
/// other way round. "Never mark words I have already mastered" is a statement
/// about how someone wants to study, not about one Mac, so it follows the user.
///
/// Both layers publish. A global marker value that crossed while the per-book
/// override stayed home would be worse than syncing nothing: the second device
/// would draw markers on exactly the book where the user turned them off.
///
/// The book-source list is the third exception, and it is the font argument
/// again: a site the reader tracked down and typed in is something they
/// acquired. Nobody wants to curate the same seven links twice, and the list
/// is per-user by construction — it names places, not screens.
///
/// Conversation-routing choices are the fourth exception. They express how
/// one reader separates discussions, and changing devices should not change
/// whether a newly quoted passage opens or resumes a conversation.
///
/// So the gate is a key whitelist, not a table. The writer (which decides
/// whether to emit at all), the reader (`apply_setting_set`), and `dump_state`
/// (which selects the rows a snapshot carries) all consult it. So do
/// `validate_tombstone_id` and `cascade_delete`, because a `setting` tombstone's
/// id is a bare `settings.key` and that table also holds every local-only
/// preference — the whitelist is the only thing standing between a peer's
/// tombstone list and a row it has no business naming.
pub fn is_syncable_setting(per_book: bool, key: &str) -> bool {
    if MARKER_VISIBILITY_KEYS.contains(&key) {
        return true;
    }
    if per_book {
        key == "font"
    } else {
        key == "font_family" || key == BOOK_SOURCES_KEY || AI_CHAT_ROUTING_KEYS.contains(&key)
    }
}

/// The book-source list: one JSON array of `{id, name, url, kind}` under one
/// key. Two properties of that shape are worth knowing before touching it.
///
/// **It is last-write-wins over the whole list, not per source.** Two devices
/// that each add a different site inside the same sync window converge on one
/// of the two lists; the loser's addition is gone, not merged. That is a real
/// defect and it is accepted rather than unnoticed. Per-source granularity
/// would mean a new synced entity with its own ids and its own tombstones, for
/// a configuration list a person edits a handful of times ever — the cost is
/// paid on every future change to the sync layer, and the benefit only shows
/// up in a window measured in seconds. If book sources ever become something
/// people edit often, that is the fix; this paragraph is the record that the
/// current behaviour was chosen and not overlooked.
///
/// **It has no companion "already seeded" flag.** The frontend used to write
/// `book_sources_seeded` next to it, and that flag is now gone rather than
/// whitelisted — deliberately, because syncing it would not have worked. The
/// argument is written out where the decision lives, in
/// `src/components/book-sources.ts` above `resolveBookSources`; the one-line
/// version is that a fresh device now *renders* the built-in defaults without
/// *writing* them, so it has nothing stamped with its own clock to beat an
/// older peer's curated list in the LWW compare.
const BOOK_SOURCES_KEY: &str = "book_sources";

/// Conversation boundaries describe how this reader wants related questions
/// grouped, so they follow the person rather than the screen they were set on.
const AI_CHAT_ROUTING_KEYS: &[&str] = &[
    "ai_new_passage_new_chat",
    "ai_new_passage_new_chat_while_open",
    "ai_resume_chat_at_same_passage",
];

/// The four marker toggles, spelled the same in `settings` and `book_settings`
/// — global and per-book live in different tables, so one name serves both.
const MARKER_VISIBILITY_KEYS: &[&str] = &[
    "show_lookup_markers",
    "show_new_vocab_markers",
    "show_learning_markers",
    "show_mastered_markers",
];

/// Canonical form shared by commands, event validation, and stable marker IDs.
pub fn normalize_learning_term(value: &str) -> String {
    value
        .trim_matches(|character: char| !character.is_alphanumeric() && character != '\'')
        .to_lowercase()
}

/// Domain-separation tags for the deterministic ids below. These are wire
/// format: `validation.rs` recomputes every incoming id from these bytes and
/// rejects the peer's *entire* log — or an entire snapshot — on the first
/// mismatch. Any event already written with a different tag is unreadable to
/// a peer running this build, so changing them is a breaking format change,
/// not a rename. Done once, deliberately, at the Quill→Lantern cut.
///
/// Local rows carrying an older tag's id are repaired on startup by
/// `Db::repair_noncanonical_marker_ids`. Peer logs are not repairable —
/// they are somebody else's append-only file.
const RULE_ID_TAG: &[u8] = b"lantern-word-mark-rule-v1\0";
const EXCEPTION_ID_TAG: &[u8] = b"lantern-word-mark-exception-v1\0";
const LOOKUP_OCCURRENCE_ID_TAG: &[u8] = b"lantern-lookup-occurrence-mark-v1\0";
const AUTO_HIGHLIGHT_DISMISSAL_ID_TAG: &[u8] = b"lantern-auto-highlight-dismissal-v1\0";

/// A word-marker rule is one logical entity across every device. Deriving its
/// id from the natural key prevents concurrent first-lookups from minting two
/// UUIDs for the same `(book, word, match_mode)` row.
pub fn word_mark_rule_id(book_id: &str, normalized_word: &str, match_mode: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(RULE_ID_TAG);
    hasher.update(book_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(normalized_word.as_bytes());
    hasher.update(b"\0");
    hasher.update(match_mode.as_bytes());
    format!("word-mark-{:x}", hasher.finalize())
}

/// Stable identity for one location excluded from an automatic word rule.
/// A deterministic id makes concurrent exclusions of the same occurrence
/// converge to one LWW row instead of creating duplicates on different Macs.
pub fn word_mark_exception_id(rule_id: &str, location: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(EXCEPTION_ID_TAG);
    hasher.update(rule_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(location.as_bytes());
    format!("word-mark-exception-{:x}", hasher.finalize())
}

/// Stable identity for one automatic lookup mark at a concrete location.
pub fn lookup_occurrence_mark_id(book_id: &str, location: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(LOOKUP_OCCURRENCE_ID_TAG);
    hasher.update(book_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(location.as_bytes());
    format!("lookup-occurrence-mark-{:x}", hasher.finalize())
}

/// Stable identity for "do not show me this derived highlight again". Two
/// devices dismissing the same anchor must converge on one LWW row, and the
/// anchor is already the natural key, so the id is derived from it rather than
/// minted.
pub fn auto_highlight_dismissal_id(book_id: &str, anchor: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(AUTO_HIGHLIGHT_DISMISSAL_ID_TAG);
    hasher.update(book_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(anchor.as_bytes());
    format!("auto-highlight-dismissal-{:x}", hasher.finalize())
}

/// Stable identity for one pregloss verdict. The (lemma, sense) pair is the
/// natural key — a word marked known on one device and looked up on another
/// must converge on one LWW row — so the snapshot key is derived from it.
pub fn pregloss_feedback_id(lemma: &str, sense: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"pregloss-feedback\0");
    hasher.update(lemma.as_bytes());
    hasher.update(b"\0");
    hasher.update(sense.as_bytes());
    format!("pregloss-feedback-{:x}", hasher.finalize())
}

/// One log line. Fields after `v` come from the tagged body and any unknown
/// future fields land in `extra`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Event {
    pub id: String,
    pub ts: i64,
    pub device: String,
    pub v: u32,
    #[serde(flatten)]
    pub body: EventBody,
    #[serde(flatten, default, skip_serializing_if = "Map::is_empty")]
    pub extra: Map<String, Value>,
}

impl Event {
    /// `min_reader` from the envelope (`compat`); `None` means equal to `v`.
    /// Kept in `extra` rather than as a field: it is one more top-level key,
    /// and readers before G1 already carry unknown keys there.
    pub fn min_reader(&self) -> Option<u32> {
        self.extra
            .get(super::compat::MIN_READER_KEY)
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
    }

    /// Schema version of the build that wrote the event, when it says.
    #[cfg(test)]
    pub fn writer_v(&self) -> Option<u32> {
        self.extra
            .get(super::compat::WRITER_V_KEY)
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
    }
}

/// One variant per mutating command. The tag name on the wire is the
/// dotted string in `#[serde(rename = "...")]` — it must match the names
/// iOS and future clients will write, so don't change them casually.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum EventBody {
    #[serde(rename = "book.import")]
    BookImport(BookImportPayload),
    #[serde(rename = "book.delete")]
    BookDelete { id: String },
    #[serde(rename = "book.asset.publish")]
    BookAssetPublish(BookAssetPayload),
    #[serde(rename = "book.asset.delete")]
    BookAssetDelete { id: String },
    #[serde(rename = "book.progress.set")]
    BookProgressSet {
        book: String,
        progress: i32,
        cfi: Option<String>,
    },
    #[serde(rename = "book.status.set")]
    BookStatusSet { book: String, status: String },
    #[serde(rename = "book.metadata.set")]
    BookMetadataSet {
        book: String,
        field: String,
        value: Value,
    },

    #[serde(rename = "highlight.add")]
    HighlightAdd(HighlightPayload),
    #[serde(rename = "highlight.delete")]
    HighlightDelete { id: String },
    #[serde(rename = "highlight.color.set")]
    HighlightColorSet { id: String, color: String },
    // Legacy no-op: `highlights.note` was retired in migration 035 — text
    // written about a passage is a `notes` row anchored at the same range.
    // Keep this variant so old peer logs deserialize and replay harmlessly.
    #[serde(rename = "highlight.note.set")]
    HighlightNoteSet { id: String, note: Option<String> },

    // Legacy inbound: migration 065 retired the `bookmarks` table — a bookmark
    // is a `notes` row with `anchor_kind = 'position'`, and new ones publish
    // `note.upsert` / `note.delete`. These two variants stay so old peer logs
    // still deserialize *and* still carry their data across: the merge arms
    // replay them into `notes` using the same derivation the migration used.
    #[serde(rename = "bookmark.add")]
    BookmarkAdd(BookmarkPayload),
    #[serde(rename = "bookmark.delete")]
    BookmarkDelete { id: String },

    #[serde(rename = "vocab.add")]
    VocabAdd(VocabPayload),
    #[serde(rename = "vocab.mastery.set")]
    VocabMasterySet {
        id: String,
        mastery: String,
        next_review_at: Option<i64>,
        /// Absolute completed-review count. Carrying it as an absolute value
        /// (not a delta) keeps replay idempotent — a snapshot rebuild that
        /// re-applies the same event lands on the same number instead of
        /// double-counting.
        review_count: i64,
        #[serde(default)]
        review_interval_days: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_reviewed_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_review_rating: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fsrs_stability: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fsrs_difficulty: Option<f64>,
        #[serde(default = "default_fsrs_version")]
        fsrs_version: i64,
        /// Who decided this tier. Travels with the tier because the two are
        /// one fact: a device that learns the word is now "familiar" but
        /// keeps its own stale "decided automatically" mark would go on
        /// showing an explanation the reader has already overruled.
        #[serde(default = "default_mastery_source")]
        mastery_source: String,
        /// The one-sentence explanation's raw JSON, or absent once a human or
        /// a review decided the tier — at that point there is no automatic
        /// reasoning left to show.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mastery_reason: Option<String>,
    },
    #[serde(rename = "vocab.delete")]
    VocabDelete { id: String },
    // The observation zone (docs/impls/archive/reading-flow-decisions-2026-08-06.md
    // §1): 'watchlist' on first lookup, 'confirmed' once the reader saves it
    // or looks it up a 3rd cumulative time in the same book. Modeled on
    // `HighlightColorSet` — a single-field LWW update, not folded into
    // `VocabMasterySet` because list membership and mastery tier are
    // different facts that change on different triggers.
    #[serde(rename = "vocab.list_status.set")]
    VocabListStatusSet {
        id: String,
        list_status: String,
        // Set only on the watchlist→confirmed transition triggered by an
        // explicit save that brought a card snapshot (migration 067); a
        // lookup-driven promotion never carries one. `default` lets
        // older-client payloads decode; `skip_serializing_if` keeps the
        // wire form compact for the common case where this transition has
        // no snapshot to carry.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        card_snapshot: Option<String>,
    },
    /// A saved word's definition, rewritten in place by the reader pressing
    /// regenerate (`commands::vocab_regloss`). Before this event `definition`
    /// was write-once across every sync path: `vocab.add` creates the row
    /// with `INSERT OR IGNORE` and can never correct one.
    ///
    /// It carries the new definition and nothing else. The text it displaces
    /// is *not* on the wire: the receiving device holds its own copy of the
    /// old definition and runs the same displacement rule against its own row
    /// (`merge::apply_vocab_definition`), so each device keeps its own text
    /// and the payload stays one short line. Definitions are book-derived
    /// text that `vocab.add` already transmits, so this adds no new class of
    /// data to the shared container.
    #[serde(rename = "vocab.definition.set")]
    VocabDefinitionSet { id: String, definition: String },
    /// A saved word's whole learning card, regenerated and rewritten in place.
    ///
    /// Sibling of `vocab.definition.set`, not a replacement for it: that event
    /// says "one sentence changed and the receiving device works out what the
    /// old sentence displaces"; this one says "there is a new card, and here
    /// are all three columns it produced". A plain definition regenerate has
    /// nothing to put in the other two columns, which is why it stays on the
    /// lighter event instead.
    ///
    /// # Why not reuse an existing event
    ///
    /// `vocab.definition.set` carries one column and runs the displacement rule
    /// on the receiver. Sending a regenerated card through it would lose the
    /// snapshot entirely and would let the receiver's displacement overwrite the
    /// `context_explanation` the new card explicitly produced.
    ///
    /// `vocab.list_status.set` does carry a `card_snapshot`, but it also asserts
    /// a list status, and the only status it ever asserts is `'confirmed'`.
    /// Publishing a regeneration through it would tell every peer that a word
    /// still in the observation zone had been explicitly saved — a promotion the
    /// reader never performed. An event that lies about one fact to move
    /// another is worse than a new variant.
    ///
    /// # Null is "nothing new", never "erase it"
    ///
    /// Both optional columns are applied with `COALESCE`, the same rule
    /// `apply_vocab_list_status` uses for the snapshot it carries. A card whose
    /// module set produced no context paragraph, or whose snapshot exceeded the
    /// 64 KiB cap and was clamped away by the writer, must not take the
    /// reader's existing text down with it — absence here is the absence of a
    /// replacement, not an instruction to blank the column.
    #[serde(rename = "vocab.card.set")]
    VocabCardSet {
        id: String,
        definition: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_explanation: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        card_snapshot: Option<String>,
    },
    /// One completed SRS review, appended to `vocab_review_log`.
    ///
    /// The first append-only event in this enum, and the only one that
    /// arbitrates nothing. Every sibling here describes *current state*, so
    /// two devices editing the same row have to be reconciled by comparing
    /// `(updated_at, updated_by_device)` and letting one write lose. A review
    /// is not state — it is something that happened, at a time, on a device,
    /// under a freshly-minted id no other device can mint. There is no
    /// conflict to resolve, so `merge::apply_vocab_review_append` is a plain
    /// `INSERT OR IGNORE`: applying the same event twice is a no-op instead of
    /// a double count, and two devices reviewing the same word simply keep
    /// both rows, which is the truth.
    ///
    /// Nothing reads this table yet. It exists so that the ordered
    /// `(reviewed_at, rating)` sequence an FSRS parameter optimizer needs
    /// starts accumulating now — see migration 061 for why none of it can be
    /// reconstructed after the fact.
    #[serde(rename = "vocab.review.append")]
    VocabReviewAppend(VocabReviewLogPayload),

    #[serde(rename = "note.upsert")]
    NoteUpsert(NotePayload),
    #[serde(rename = "note.delete")]
    NoteDelete { id: String },

    #[serde(rename = "word_mark.upsert")]
    WordMarkUpsert(WordMarkPayload),
    #[serde(rename = "word_mark.delete")]
    WordMarkDelete { id: String },
    #[serde(rename = "word_mark.exception.set")]
    WordMarkExceptionSet(WordMarkExceptionPayload),
    #[serde(rename = "lookup_occurrence_mark.set")]
    LookupOccurrenceMarkSet(LookupOccurrenceMarkPayload),
    #[serde(rename = "auto_highlight.dismissal.set")]
    AutoHighlightDismissalSet(AutoHighlightDismissalPayload),
    #[serde(rename = "pregloss.feedback.set")]
    PreglossFeedbackSet(PreglossFeedbackPayload),

    #[serde(rename = "book_summary.upsert")]
    BookSummaryUpsert(BookSummaryPayload),

    // Legacy no-op: saved translations were removed in #263. Keep these
    // variants so old peer logs deserialize and replay harmlessly.
    #[serde(rename = "translation.add")]
    TranslationAdd(TranslationPayload),
    #[serde(rename = "translation.delete")]
    TranslationDelete { id: String },

    #[serde(rename = "collection.create")]
    CollectionCreate {
        id: String,
        name: String,
        sort_order: i32,
    },
    #[serde(rename = "collection.rename")]
    CollectionRename { id: String, name: String },
    #[serde(rename = "collection.reorder")]
    CollectionReorder { id: String, sort_order: i32 },
    #[serde(rename = "collection.delete")]
    CollectionDelete { id: String },
    #[serde(rename = "collection.book.add")]
    CollectionBookAdd { collection: String, book: String },
    #[serde(rename = "collection.book.remove")]
    CollectionBookRemove { collection: String, book: String },

    #[serde(rename = "chat.create")]
    ChatCreate {
        id: String,
        book: String,
        title: String,
        model: Option<String>,
    },
    #[serde(rename = "chat.rename")]
    ChatRename { id: String, title: String },
    #[serde(rename = "chat.delete")]
    ChatDelete { id: String },
    #[serde(rename = "chat.message.add")]
    ChatMessageAdd(ChatMessagePayload),
    #[serde(rename = "chat.message.replace")]
    ChatMessageReplace(ChatMessagePayload),

    // Only the catalog row travels here. The font bytes replicate as a plain
    // file under `imported-fonts/` in the shared directory, because a font
    // routinely exceeds the 256 KiB log-line cap and can approach the 16 MiB
    // per-file cap on its own.
    #[serde(rename = "custom_font.upsert")]
    CustomFontUpsert(CustomFontPayload),
    #[serde(rename = "custom_font.delete")]
    CustomFontDelete { id: String },

    /// A single setting. Only a whitelist of keys is ever emitted or applied --
    /// see `settings::is_syncable_setting`. `book` is `None` for a global
    /// setting and the book id for a per-book override.
    #[serde(rename = "setting.set")]
    SettingSet(SettingPayload),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CustomFontPayload {
    pub id: String,
    pub family_name: String,
    pub file_name: String,
    pub format: String,
    pub file_size: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub book: Option<String>,
    pub key: String,
    /// `Some` upserts the setting; `None` deletes it. Keeping both operations
    /// under `setting.set` preserves one LWW stream for the same natural key.
    pub value: Option<String>,
}

fn default_fsrs_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BookImportPayload {
    pub id: String,
    pub title: String,
    pub author: String,
    pub description: Option<String>,
    pub cover_path: Option<String>,
    pub file_path: String,
    pub format: String,
    #[serde(default)]
    pub source_format: Option<String>,
    #[serde(default)]
    pub render_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_sha256: Option<String>,
    #[serde(default)]
    pub conversion_version: i32,
    pub genre: Option<String>,
    pub pages: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BookAssetPayload {
    pub id: String,
    pub book_id: String,
    pub role: String,
    pub format: String,
    pub relative_path: String,
    pub content_sha256: String,
    pub byte_size: i64,
    pub source_sha256: String,
    pub pipeline: String,
    pub pipeline_version: Option<String>,
    pub language_profile: String,
    pub quality_profile: String,
    pub page_count: i32,
    pub supersedes_asset_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub updated_by_device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HighlightPayload {
    pub id: String,
    pub book_id: String,
    pub cfi_range: String,
    pub color: String,
    pub text_content: Option<String>,
}

/// Wire form of a pre-065 bookmark. Read-only now — see `EventBody::BookmarkAdd`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BookmarkPayload {
    pub id: String,
    pub book_id: String,
    pub cfi: String,
    pub label: Option<String>,
}

/// The wire form of one `vocab_review_log` row — see
/// `EventBody::VocabReviewAppend`.
///
/// `created_at` and `updated_by_device` are deliberately absent: they come
/// from the event envelope (`event.ts`, `event.device`), which already says
/// when this row was written and by whom. Duplicating them in the payload
/// would create two answers to one question.
///
/// Every field after `rating` is optional because a card's first-ever review
/// genuinely has no prior state to report, not because older clients might
/// omit them — no client older than schema version 13 sends this event at all.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VocabReviewLogPayload {
    pub id: String,
    pub vocab_word_id: String,
    pub reviewed_at: i64,
    /// 'again' | 'hard' | 'good' | 'easy'. Kept as the same string the
    /// column's CHECK constraint enforces rather than an enum, so a payload
    /// carrying an unknown value fails at the database rather than silently
    /// decoding to a neighbouring variant.
    pub rating: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stability_before: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub difficulty_before: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_days: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_days: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fsrs_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VocabPayload {
    pub id: String,
    // None for a word saved outside any book (词卷 — see migration 074).
    // `default` lets every historical payload decode: they all carry a book.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub book_id: Option<String>,
    pub word: String,
    pub definition: String,
    pub context_sentence: Option<String>,
    pub cfi: Option<String>,
    pub mastery: String,
    pub review_count: i64,
    pub next_review_at: Option<i64>,
    /// Full review state is carried by add events as well. This matters for
    /// imported backups: an add and a mastery update emitted with the same
    /// logical timestamp would otherwise make the latter lose its LWW tie.
    /// Defaults retain compatibility with logs written before SRS support.
    #[serde(default)]
    pub review_interval_days: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reviewed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_review_rating: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fsrs_stability: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fsrs_difficulty: Option<f64>,
    #[serde(default = "default_fsrs_version")]
    pub fsrs_version: i64,
    /// Normally identical to the event timestamp. Backup import retains the
    /// original creation time while keeping `updated_at` on the import event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    // Added in #214: AI's in-context analysis, persisted separately from the
    // dictionary-style definition. `default` lets older-client payloads decode;
    // `skip_serializing_if` keeps the wire form compact for senders that never
    // populate it (legacy rows, iOS clients pre-update).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_explanation: Option<String>,
    // Added for the reading-driven mastery engine: 'auto' when the tier was
    // decided by the exposure engine, 'manual' otherwise. `default` lets
    // older-client payloads decode; the column itself defaults to 'manual'.
    #[serde(default = "default_mastery_source")]
    pub mastery_source: String,
    // The facts the word-detail page's explanation sentence is rendered
    // from (see migration 038). JSON text, or None when no automatic
    // decision has been made — omitted from the wire form in that case.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mastery_reason: Option<String>,
    // The observation zone (see `EventBody::VocabListStatusSet`). Defaults to
    // 'confirmed' so payloads from before this field existed — every word
    // saved before migration 044 — decode as a word the reader consciously
    // saved, which is exactly what they all are.
    #[serde(default = "default_list_status")]
    pub list_status: String,
    // Added for the learning card's captured modules (see migration 067):
    // the serialised `LearningCardResult` JSON, or None when the card was
    // not saved with one, or its serialised size exceeded the guard.
    // `default` lets older-client payloads decode; `skip_serializing_if`
    // keeps the wire form compact for senders that never populate it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_snapshot: Option<String>,
    // Where the word was saved from (migration 074): 'book' or 'quiz'.
    // Historical payloads have no such field and all came from a book, which
    // is exactly what the default says.
    #[serde(default = "default_source")]
    pub source: String,
    // Display text for a non-book source, e.g. "8/14 今日词卷".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
}

fn default_mastery_source() -> String {
    "manual".to_string()
}

fn default_list_status() -> String {
    "confirmed".to_string()
}

fn default_source() -> String {
    "book".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NotePayload {
    pub id: String,
    pub book_id: Option<String>,
    pub anchor_kind: String,
    pub normalized_word: Option<String>,
    pub scope: String,
    pub location: Option<String>,
    pub selected_text: Option<String>,
    pub content: String,
    pub content_format: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WordMarkPayload {
    pub id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub display_word: String,
    pub match_mode: String,
    pub color: String,
    pub enabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WordMarkExceptionPayload {
    pub id: String,
    pub rule_id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub location: String,
    pub excluded: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LookupOccurrenceMarkPayload {
    pub id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub display_word: String,
    pub location: String,
    pub enabled: bool,
    pub created_at: i64,
}

/// `anchor` is the derived highlight's identity, not a location — two lookups
/// of different words in the same sentence are two anchors, and dismissing one
/// must not hide the other.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AutoHighlightDismissalPayload {
    pub id: String,
    pub book_id: String,
    pub anchor: String,
    pub dismissed: bool,
    pub created_at: i64,
}

/// The reader's verdict on one sense of a word in the English pregloss:
/// `known` from 「这个我会」, unknown from 详细讲讲 or a lookup. Library-wide,
/// so no book id travels — which book it happened in is local trivia.
/// `difficulty` is the log-rank the verdict was scored against, carried so
/// every device replays the same evidence into the same vocabulary estimate.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PreglossFeedbackPayload {
    pub lemma: String,
    /// "" for the plain word, "rare" for an uncommon sense, "idiom"; or
    /// "sentence" for a sentence translation, with `lemma` the sentence's key
    /// (`commands::sentence_gloss::sentence_key`).
    pub sense: String,
    pub known: bool,
    /// "know_button" or "lookup".
    pub source: String,
    pub difficulty: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TranslationPayload {
    pub id: String,
    pub book_id: String,
    pub source_text: String,
    pub translated_text: String,
    pub target_language: String,
    pub cfi: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BookSummaryPayload {
    pub id: String,
    pub book_id: String,
    pub scope: String,
    pub section_index: Option<i64>,
    pub section_title: Option<String>,
    pub content: String,
    pub language: String,
    pub model: Option<String>,
    pub source_sha256: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub user_edited: bool,
    #[serde(default)]
    pub updated_by_device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatMessagePayload {
    pub id: String,
    pub chat_id: String,
    pub role: String,
    pub content: String,
    pub context: Option<String>,
    pub metadata: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mk(body: EventBody) -> Event {
        Event {
            id: "01HYZX0000000000000000EVT1".to_string(),
            ts: 1_714_770_000_000,
            device: "11111111-2222-3333-4444-555555555555".to_string(),
            v: EVENT_SCHEMA_VERSION,
            body,
            extra: Map::new(),
        }
    }

    fn roundtrip(ev: &Event) {
        let json = serde_json::to_string(ev).unwrap();
        let back: Event = serde_json::from_str(&json).unwrap();
        assert_eq!(ev, &back, "roundtrip mismatch; wire form was: {json}");
    }

    #[test]
    fn roundtrip_book_events() {
        roundtrip(&mk(EventBody::BookImport(BookImportPayload {
            id: "b1".into(),
            title: "War and Peace".into(),
            author: "Tolstoy".into(),
            description: Some("long".into()),
            cover_path: Some("covers/b1.png".into()),
            file_path: "books/b1.epub".into(),
            format: "epub".into(),
            source_format: None,
            render_format: None,
            source_file_path: None,
            source_sha256: None,
            conversion_version: 0,
            genre: None,
            pages: Some(1225),
        })));
        roundtrip(&mk(EventBody::BookDelete { id: "b1".into() }));
        roundtrip(&mk(EventBody::BookAssetPublish(BookAssetPayload {
            id: "asset-1".into(),
            book_id: "b1".into(),
            role: "ocr_pdf".into(),
            format: "pdf".into(),
            relative_path: "books/b1.ocr.asset-1.pdf".into(),
            content_sha256: "ab".repeat(32),
            byte_size: 42,
            source_sha256: "cd".repeat(32),
            pipeline: "ocrmypdf".into(),
            pipeline_version: Some("17.8.1".into()),
            language_profile: "chi_sim+eng".into(),
            quality_profile: "fast".into(),
            page_count: 3,
            supersedes_asset_id: None,
            created_at: 1_714_770_000_000,
            updated_at: 1_714_770_000_000,
            updated_by_device: "11111111-2222-3333-4444-555555555555".into(),
        })));
        roundtrip(&mk(EventBody::BookAssetDelete {
            id: "asset-1".into(),
        }));
        roundtrip(&mk(EventBody::BookProgressSet {
            book: "b1".into(),
            progress: 42,
            cfi: Some("epubcfi(/6/4!/2[c01])".into()),
        }));
        roundtrip(&mk(EventBody::BookStatusSet {
            book: "b1".into(),
            status: "finished".into(),
        }));
        roundtrip(&mk(EventBody::BookMetadataSet {
            book: "b1".into(),
            field: "author".into(),
            value: json!("Leo Tolstoy"),
        }));
    }

    #[test]
    fn roundtrip_highlight_events() {
        roundtrip(&mk(EventBody::HighlightAdd(HighlightPayload {
            id: "h1".into(),
            book_id: "b1".into(),
            cfi_range: "epubcfi(/6/4!/2,/1:10,/1:20)".into(),
            color: "yellow".into(),
            text_content: Some("All happy families".into()),
        })));
        roundtrip(&mk(EventBody::HighlightDelete { id: "h1".into() }));
        roundtrip(&mk(EventBody::HighlightColorSet {
            id: "h1".into(),
            color: "pink".into(),
        }));
        roundtrip(&mk(EventBody::HighlightNoteSet {
            id: "h1".into(),
            note: None,
        }));
    }

    #[test]
    fn roundtrip_bookmark_events() {
        roundtrip(&mk(EventBody::BookmarkAdd(BookmarkPayload {
            id: "bm1".into(),
            book_id: "b1".into(),
            cfi: "epubcfi(/6/4!)".into(),
            label: Some("Chapter 1".into()),
        })));
        roundtrip(&mk(EventBody::BookmarkDelete { id: "bm1".into() }));
    }

    #[test]
    fn roundtrip_vocab_events() {
        roundtrip(&mk(EventBody::VocabAdd(VocabPayload {
            id: "v1".into(),
            book_id: Some("b1".into()),
            word: "serendipity".into(),
            definition: "a fortunate accident".into(),
            context_sentence: Some("What serendipity!".into()),
            cfi: None,
            mastery: "new".into(),
            review_count: 0,
            next_review_at: Some(1_714_856_400_000),
            review_interval_days: 0,
            last_reviewed_at: None,
            last_review_rating: None,
            fsrs_stability: None,
            fsrs_difficulty: None,
            fsrs_version: 1,
            created_at: None,
            context_explanation: Some("Used to mean an unexpectedly happy turn.".into()),
            mastery_source: "manual".into(),
            mastery_reason: None,
            list_status: "confirmed".into(),
            card_snapshot: None,
            source: "book".into(),
            source_label: None,
        })));
        roundtrip(&mk(EventBody::VocabListStatusSet {
            id: "v1".into(),
            list_status: "watchlist".into(),
            card_snapshot: None,
        }));
        roundtrip(&mk(EventBody::VocabMasterySet {
            id: "v1".into(),
            mastery: "learning".into(),
            next_review_at: Some(1_714_942_800_000),
            review_count: 3,
            review_interval_days: 7,
            last_reviewed_at: Some(1_714_770_000_000),
            last_review_rating: Some("good".into()),
            fsrs_stability: None,
            fsrs_difficulty: None,
            fsrs_version: 1,
            mastery_source: "manual".into(),
            mastery_reason: None,
        }));
        roundtrip(&mk(EventBody::VocabDefinitionSet {
            id: "v1".into(),
            definition: "an unexpectedly happy turn".into(),
        }));
        roundtrip(&mk(EventBody::VocabCardSet {
            id: "v1".into(),
            definition: "an unexpectedly happy turn".into(),
            context_explanation: Some("Here it lands on the narrator, not the ship.".into()),
            card_snapshot: Some(
                r#"{"modules":{"word_info":{"summary":"a fortunate accident"}}}"#.into(),
            ),
        }));
        // A regeneration whose card produced neither a context paragraph nor a
        // storable snapshot. Both keys drop off the wire, and the decoder has
        // to rebuild the `None`s instead of failing on the missing keys — the
        // difference between "no replacement" and "erase it" is decided by the
        // merge rule, so the wire form must be able to say the former at all.
        roundtrip(&mk(EventBody::VocabCardSet {
            id: "v1".into(),
            definition: "an unexpectedly happy turn".into(),
            context_explanation: None,
            card_snapshot: None,
        }));
        roundtrip(&mk(EventBody::VocabReviewAppend(VocabReviewLogPayload {
            id: "rev-1".into(),
            vocab_word_id: "v1".into(),
            reviewed_at: 1_714_770_000_000,
            rating: "good".into(),
            state_before: Some("review".into()),
            stability_before: Some(4.5),
            difficulty_before: Some(6.25),
            elapsed_days: Some(3),
            scheduled_days: Some(9),
            fsrs_version: Some(1),
        })));
        // A first-ever review: every optional field absent. Worth its own
        // roundtrip because `skip_serializing_if` drops all of them from the
        // wire form, and the decoder has to rebuild the same `None`s rather
        // than fail on the missing keys.
        roundtrip(&mk(EventBody::VocabReviewAppend(VocabReviewLogPayload {
            id: "rev-2".into(),
            vocab_word_id: "v1".into(),
            reviewed_at: 1_714_770_000_001,
            rating: "again".into(),
            state_before: None,
            stability_before: None,
            difficulty_before: None,
            elapsed_days: None,
            scheduled_days: None,
            fsrs_version: None,
        })));
        roundtrip(&mk(EventBody::VocabDelete { id: "v1".into() }));
    }

    #[test]
    fn roundtrip_learning_tool_events() {
        roundtrip(&mk(EventBody::NoteUpsert(NotePayload {
            id: "note-1".into(),
            book_id: Some("b1".into()),
            anchor_kind: "word".into(),
            normalized_word: Some("serendipity".into()),
            scope: "global".into(),
            location: Some("epubcfi(/6/4!)".into()),
            selected_text: Some("serendipity".into()),
            content: "Remember the positive connotation.".into(),
            content_format: "plain_text".into(),
            created_at: 1_714_770_000_000,
        })));
        roundtrip(&mk(EventBody::NoteDelete {
            id: "note-1".into(),
        }));

        let normalized = normalize_learning_term("Serendipity");
        let marker_id = word_mark_rule_id("b1", &normalized, "exact");
        roundtrip(&mk(EventBody::WordMarkUpsert(WordMarkPayload {
            id: marker_id.clone(),
            book_id: "b1".into(),
            normalized_word: normalized,
            display_word: "Serendipity".into(),
            match_mode: "exact".into(),
            color: "lookup".into(),
            enabled: true,
            created_at: 1_714_770_000_000,
        })));
        let exception_id = word_mark_exception_id(&marker_id, "epubcfi(/6/4!)");
        roundtrip(&mk(EventBody::WordMarkExceptionSet(
            WordMarkExceptionPayload {
                id: exception_id,
                rule_id: marker_id.clone(),
                book_id: "b1".into(),
                normalized_word: "serendipity".into(),
                location: "epubcfi(/6/4!)".into(),
                excluded: true,
                created_at: 1_714_770_000_000,
            },
        )));
        roundtrip(&mk(EventBody::WordMarkDelete { id: marker_id }));

        let anchor = "lookup:record-1";
        roundtrip(&mk(EventBody::AutoHighlightDismissalSet(
            AutoHighlightDismissalPayload {
                id: auto_highlight_dismissal_id("b1", anchor),
                book_id: "b1".into(),
                anchor: anchor.into(),
                dismissed: true,
                created_at: 1_714_770_000_000,
            },
        )));
    }

    #[test]
    fn pregloss_feedback_roundtrips() {
        roundtrip(&mk(EventBody::PreglossFeedbackSet(
            PreglossFeedbackPayload {
                lemma: "gaunt".into(),
                sense: String::new(),
                known: true,
                source: "know_button".into(),
                difficulty: 9.5,
            },
        )));
        assert_ne!(
            pregloss_feedback_id("spring", ""),
            pregloss_feedback_id("spring", "rare")
        );
    }

    #[test]
    fn auto_highlight_dismissal_ids_separate_anchors_and_books() {
        assert_eq!(
            auto_highlight_dismissal_id("book-1", "lookup:r1"),
            auto_highlight_dismissal_id("book-1", "lookup:r1")
        );
        // Two lookups inside one sentence are two anchors, not one.
        assert_ne!(
            auto_highlight_dismissal_id("book-1", "lookup:r1"),
            auto_highlight_dismissal_id("book-1", "lookup:r2")
        );
        assert_ne!(
            auto_highlight_dismissal_id("book-1", "lookup:r1"),
            auto_highlight_dismissal_id("book-2", "lookup:r1")
        );
    }

    #[test]
    fn word_mark_ids_are_stable_for_the_natural_key() {
        let normalized = normalize_learning_term("  Interfaces, ");
        assert_eq!(normalized, "interfaces");
        assert_eq!(
            word_mark_rule_id("book-1", &normalized, "exact"),
            word_mark_rule_id("book-1", "interfaces", "exact")
        );
        assert_ne!(
            word_mark_rule_id("book-1", "interfaces", "exact"),
            word_mark_rule_id("book-2", "interfaces", "exact")
        );
    }

    #[test]
    fn vocab_payload_decodes_without_context_explanation() {
        // Older clients (pre-#214) emit payloads without this field. Make sure
        // they decode and re-serialize without injecting a null key.
        let src = json!({
            "id": "01HYZX0000000000000000EVT1",
            "ts": 1_714_770_000_000_i64,
            "device": "dev-a",
            "v": 1,
            "type": "vocab.add",
            "payload": {
                "id": "v1",
                "book_id": "b1",
                "word": "serendipity",
                "definition": "a fortunate accident",
                "context_sentence": null,
                "cfi": null,
                "mastery": "new",
                "review_count": 0,
                "next_review_at": null
            }
        });
        let ev: Event = serde_json::from_value(src).unwrap();
        let EventBody::VocabAdd(p) = &ev.body else {
            panic!("expected VocabAdd");
        };
        assert_eq!(p.context_explanation, None);
        assert_eq!(p.mastery_source, "manual");
        assert_eq!(p.mastery_reason, None);
        assert_eq!(p.list_status, "confirmed");
        assert_eq!(p.review_interval_days, 0);
        assert_eq!(p.fsrs_version, 1);
        assert_eq!(p.created_at, None);
        let wire: Value = serde_json::to_value(&ev).unwrap();
        assert!(
            wire["payload"].get("context_explanation").is_none(),
            "context_explanation should be omitted when None: {wire}"
        );
        assert!(
            wire["payload"].get("mastery_reason").is_none(),
            "mastery_reason should be omitted when None: {wire}"
        );
    }

    #[test]
    fn roundtrip_translation_events() {
        roundtrip(&mk(EventBody::TranslationAdd(TranslationPayload {
            id: "t1".into(),
            book_id: "b1".into(),
            source_text: "hello".into(),
            translated_text: "你好".into(),
            target_language: "zh".into(),
            cfi: None,
        })));
        roundtrip(&mk(EventBody::TranslationDelete { id: "t1".into() }));
    }

    #[test]
    fn roundtrip_book_summary_events() {
        roundtrip(&mk(EventBody::BookSummaryUpsert(BookSummaryPayload {
            id: "summary-1".into(),
            book_id: "b1".into(),
            scope: "book".into(),
            section_index: None,
            section_title: None,
            content: "A concise overview.".into(),
            language: "en".into(),
            model: Some("model".into()),
            source_sha256: "hash".into(),
            created_at: 1,
            updated_at: 2,
            user_edited: true,
            updated_by_device: "dev-A".into(),
        })));
    }

    #[test]
    fn roundtrip_collection_events() {
        roundtrip(&mk(EventBody::CollectionCreate {
            id: "c1".into(),
            name: "Favorites".into(),
            sort_order: 0,
        }));
        roundtrip(&mk(EventBody::CollectionRename {
            id: "c1".into(),
            name: "Top Reads".into(),
        }));
        roundtrip(&mk(EventBody::CollectionReorder {
            id: "c1".into(),
            sort_order: 3,
        }));
        roundtrip(&mk(EventBody::CollectionDelete { id: "c1".into() }));
        roundtrip(&mk(EventBody::CollectionBookAdd {
            collection: "c1".into(),
            book: "b1".into(),
        }));
        roundtrip(&mk(EventBody::CollectionBookRemove {
            collection: "c1".into(),
            book: "b1".into(),
        }));
    }

    #[test]
    fn roundtrip_chat_events() {
        roundtrip(&mk(EventBody::ChatCreate {
            id: "ch1".into(),
            book: "b1".into(),
            title: "New chat".into(),
            model: Some("claude-opus-4-6".into()),
        }));
        roundtrip(&mk(EventBody::ChatRename {
            id: "ch1".into(),
            title: "About Tolstoy".into(),
        }));
        roundtrip(&mk(EventBody::ChatDelete { id: "ch1".into() }));
        roundtrip(&mk(EventBody::ChatMessageAdd(ChatMessagePayload {
            id: "m1".into(),
            chat_id: "ch1".into(),
            role: "user".into(),
            content: "hi".into(),
            context: None,
            metadata: None,
        })));
        roundtrip(&mk(EventBody::ChatMessageReplace(ChatMessagePayload {
            id: "m1".into(),
            chat_id: "ch1".into(),
            role: "assistant".into(),
            content: "replaced".into(),
            context: None,
            metadata: Some("{}".into()),
        })));
    }

    #[test]
    fn wire_format_matches_spec() {
        // Frozen wire format — if someone changes this, iOS parsers break.
        let ev = mk(EventBody::BookDelete { id: "b1".into() });
        let v: Value = serde_json::from_str(&serde_json::to_string(&ev).unwrap()).unwrap();
        assert_eq!(v["type"], "book.delete");
        assert_eq!(v["payload"]["id"], "b1");
        assert_eq!(v["v"], EVENT_SCHEMA_VERSION);
        assert_eq!(v["ts"], 1_714_770_000_000_i64);
    }

    #[test]
    fn unknown_top_level_fields_preserved() {
        // Forward-compat: a future client writes an extra top-level field.
        // We read it, hold it in `extra`, and write it back verbatim.
        let src = json!({
            "id": "01HYZX0000000000000000EVT1",
            "ts": 1_714_770_000_000_i64,
            "device": "dev-a",
            "v": 2,
            "type": "book.delete",
            "payload": { "id": "b1" },
            "future_flag": "keep-me",
            "future_obj": { "nested": true }
        });
        let ev: Event = serde_json::from_value(src.clone()).unwrap();
        assert!(matches!(ev.body, EventBody::BookDelete { .. }));
        assert_eq!(ev.extra.get("future_flag"), Some(&json!("keep-me")));
        assert_eq!(ev.extra.get("future_obj"), Some(&json!({ "nested": true })));
        let reserialized: Value = serde_json::to_value(&ev).unwrap();
        assert_eq!(reserialized["future_flag"], "keep-me");
        assert_eq!(reserialized["future_obj"]["nested"], true);
    }

    #[test]
    fn empty_extra_is_omitted_from_wire() {
        let ev = mk(EventBody::BookDelete { id: "b1".into() });
        let json = serde_json::to_string(&ev).unwrap();
        // No stray fields past the tagged body + envelope.
        let v: Value = serde_json::from_str(&json).unwrap();
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        let expected: std::collections::HashSet<&str> =
            ["id", "ts", "device", "v", "type", "payload"]
                .into_iter()
                .collect();
        for k in keys {
            assert!(
                expected.contains(k.as_str()),
                "unexpected key in wire form: {k}"
            );
        }
    }

    /// The whitelist is the single gate ten call sites derive from, so its
    /// membership is worth stating outright rather than inferring from the
    /// behaviour tests in `merge.rs`. Both directions matter: what crosses,
    /// and — for a table that also holds AI credential pointers — what does
    /// not.
    #[test]
    fn the_settings_whitelist_admits_exactly_the_keys_that_earned_it() {
        for key in [
            "font_family",
            "book_sources",
            "show_lookup_markers",
            "show_new_vocab_markers",
            "show_learning_markers",
            "show_mastered_markers",
            "ai_new_passage_new_chat",
            "ai_new_passage_new_chat_while_open",
            "ai_resume_chat_at_same_passage",
        ] {
            assert!(
                is_syncable_setting(false, key),
                "expected the global key {key} to sync"
            );
        }
        for key in [
            "font",
            "show_lookup_markers",
            "show_new_vocab_markers",
            "show_learning_markers",
            "show_mastered_markers",
        ] {
            assert!(
                is_syncable_setting(true, key),
                "expected the per-book key {key} to sync"
            );
        }

        // Ordinary per-screen preferences, plus the keys that are whitelisted
        // in the *other* table: `font` is per-book only, `font_family` and
        // `book_sources` global only. Naming the wrong layer must not open the
        // gate — a per-book `book_sources` row would be a book carrying its own
        // catalog of websites, which is not a thing.
        for key in ["reader_theme", "font_size", "ai_active_profile", "font", ""] {
            assert!(
                !is_syncable_setting(false, key),
                "the global key {key} must stay on this device"
            );
        }
        for key in [
            "reader_theme",
            "font_size",
            "font_family",
            "book_sources",
            "ai_new_passage_new_chat",
            "ai_new_passage_new_chat_while_open",
            "ai_resume_chat_at_same_passage",
        ] {
            assert!(
                !is_syncable_setting(true, key),
                "the per-book key {key} must stay on this device"
            );
        }

        // A regression guard with no current caller, which is the point. The
        // frontend's old `book_sources_seeded` flag is gone (see
        // `src/components/book-sources.ts`); if anyone brings a
        // "has this device been initialised" flag back, syncing it would tell
        // a fresh device it had already seeded — a per-device fact wearing a
        // per-user key's clothes.
        assert!(!is_syncable_setting(false, "book_sources_seeded"));
        assert!(!is_syncable_setting(true, "book_sources_seeded"));
    }
}
