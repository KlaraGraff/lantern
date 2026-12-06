use std::path::{Component, Path, PathBuf};

use crate::error::{AppError, AppResult};

use super::events::{
    auto_highlight_dismissal_id, is_supported_event_schema_version, lookup_occurrence_mark_id,
    normalize_learning_term, word_mark_exception_id, word_mark_rule_id,
    AutoHighlightDismissalPayload, BookAssetPayload, BookSummaryPayload, ChatMessagePayload, Event,
    EventBody, LookupOccurrenceMarkPayload, NotePayload, WordMarkExceptionPayload, WordMarkPayload,
};

const BOOK_EXTENSIONS: &[&str] = &[
    "epub", "pdf", "txt", "md", "markdown", "html", "htm", "mobi", "azw", "azw3", "fb2", "fbz",
    "cbz",
];
const COVER_EXTENSIONS: &[&str] = &["img", "jpg", "jpeg", "png", "webp"];
const FONT_EXTENSIONS: &[&str] = &["ttf", "otf", "woff", "woff2"];
/// How far ahead of a reader's clock a timestamp may be before the reader
/// refuses it. The writer stays well inside it (`writer::latest_stamp_allowed`).
pub(crate) const MAX_FUTURE_CLOCK_SKEW_MS: i64 = 24 * 60 * 60 * 1_000;
const MAX_NOTE_CONTENT_BYTES: usize = 100_000;
const MAX_NOTE_SELECTED_TEXT_BYTES: usize = 100_000;
const MAX_NOTE_LOCATION_BYTES: usize = 16 * 1024;
const MAX_AUTO_HIGHLIGHT_ANCHOR_BYTES: usize = 512;
const MAX_PREGLOSS_LEMMA_BYTES: usize = 128;
/// ln of a frequency rank; even rank 10⁸ stays well under this.
const MAX_PREGLOSS_DIFFICULTY: f64 = 20.0;
const MAX_LEARNING_TERM_BYTES: usize = 256;
const MAX_WORD_MARK_DISPLAY_BYTES: usize = 1_024;
const MAX_WORD_MARK_COLOR_BYTES: usize = 64;
const MAX_VOCAB_DEFINITION_BYTES: usize = 16 * 1024;
pub(crate) const MAX_CHAT_MESSAGE_BYTES: usize = 128 * 1024;
const MAX_CHAT_METADATA_BYTES: usize = 256 * 1024;

pub fn validate_entity_id(id: &str) -> AppResult<()> {
    if id.is_empty()
        || id.len() > 128
        || id == "."
        || id == ".."
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AppError::Other("SYNC_ENTITY_ID_INVALID".to_string()));
    }
    Ok(())
}

pub fn validate_tombstone_entity(entity: &str) -> AppResult<()> {
    if matches!(
        entity,
        "book"
            | "highlight"
            // Legacy-inbound only. Migration 065 folded `bookmark` tombstones
            // into `note`, and `merge::insert_tombstone` rewrites the tag on
            // the way in — but an old peer snapshot still spells it this way
            // and must validate before it can be rewritten.
            | "bookmark"
            | "vocab"
            | "note"
            | "word_mark"
            | "word_mark_exception"
            | "lookup_occurrence_mark"
            | "collection"
            | "collection_book"
            | "chat"
            | "chat_message"
            | "translation"
            | "book_asset"
            | "custom_font"
            | "book_setting"
            | "setting"
    ) {
        return Ok(());
    }
    Err(AppError::Other(
        "SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string(),
    ))
}

pub fn validate_tombstone_id(entity: &str, id: &str) -> AppResult<()> {
    validate_tombstone_entity(entity)?;
    if entity == "collection_book" || entity == "book_setting" {
        let Some((left, right)) = id.split_once(':') else {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string(),
            ));
        };
        if right.contains(':') {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string(),
            ));
        }
        validate_entity_id(left)
            .map_err(|_| AppError::Other("SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string()))?;
        validate_entity_id(right)
            .map_err(|_| AppError::Other("SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string()))?;
        if entity == "book_setting" && !super::events::is_syncable_setting(true, right) {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string(),
            ));
        }
        return Ok(());
    }
    validate_entity_id(id)
        .map_err(|_| AppError::Other("SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string()))?;
    // A global setting tombstone's id is a bare `settings.key`, and that table
    // also holds this device's local-only preferences and the AI credential
    // pointers. Refuse any key outside the sync whitelist rather than let a
    // peer's snapshot name one — for `book_setting` the same check exists in
    // the composite branch above.
    if entity == "setting" && !super::events::is_syncable_setting(false, id) {
        return Err(AppError::Other(
            "SYNC_SNAPSHOT_TOMBSTONE_INVALID".to_string(),
        ));
    }
    Ok(())
}

pub fn validate_peer_device(device: &str) -> AppResult<()> {
    if uuid::Uuid::parse_str(device).is_ok() {
        return Ok(());
    }
    #[cfg(test)]
    if device.starts_with("dev-") || device.starts_with("peer-") || device == "self" {
        return Ok(());
    }
    Err(AppError::Other("SYNC_DEVICE_ID_INVALID".to_string()))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_note_fields(
    id: &str,
    book_id: Option<&str>,
    anchor_kind: &str,
    normalized_word: Option<&str>,
    scope: &str,
    location: Option<&str>,
    selected_text: Option<&str>,
    content: &str,
    content_format: &str,
) -> AppResult<()> {
    validate_entity_id(id)?;
    if let Some(book_id) = book_id {
        validate_entity_id(book_id)?;
    }

    let normalized_word_is_valid = normalized_word.is_none_or(|word| {
        !word.is_empty()
            && word.len() <= MAX_LEARNING_TERM_BYTES
            && !word.chars().any(char::is_control)
            && normalize_learning_term(word) == word
    });
    // `position` (migration 065) is the retired `bookmarks` table: a place in
    // one book, plus text the reader may not have written. It is the one
    // anchor with no quoted passage — that absence is what lets a reader note
    // a page without first selecting a sentence on it — so `selected_text`
    // must be empty, and a location it cannot point at is meaningless.
    let position_anchor_is_valid = anchor_kind != "position"
        || (scope == "book" && location.is_some() && selected_text.is_none());
    if !matches!(anchor_kind, "word" | "selection" | "position")
        || !matches!(scope, "book" | "global" | "detached")
        || (scope == "book" && book_id.is_none())
        || (scope == "detached" && book_id.is_some())
        || (anchor_kind == "word" && normalized_word.is_none())
        || (anchor_kind == "position" && normalized_word.is_some())
        || !position_anchor_is_valid
        || !normalized_word_is_valid
        || content.len() > MAX_NOTE_CONTENT_BYTES
        || selected_text.is_some_and(|text| text.len() > MAX_NOTE_SELECTED_TEXT_BYTES)
        || location.is_some_and(|value| value.len() > MAX_NOTE_LOCATION_BYTES)
        || content_format != "plain_text"
    {
        return Err(AppError::Other("SYNC_NOTE_INVALID".to_string()));
    }
    Ok(())
}

pub(crate) fn validate_note_payload(payload: &NotePayload) -> AppResult<()> {
    validate_note_fields(
        &payload.id,
        payload.book_id.as_deref(),
        &payload.anchor_kind,
        payload.normalized_word.as_deref(),
        &payload.scope,
        payload.location.as_deref(),
        payload.selected_text.as_deref(),
        &payload.content,
        &payload.content_format,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_word_mark_fields(
    id: &str,
    book_id: &str,
    normalized_word: &str,
    display_word: &str,
    match_mode: &str,
    color: &str,
) -> AppResult<()> {
    validate_entity_id(id)?;
    validate_entity_id(book_id)?;
    if normalized_word.is_empty()
        || normalized_word.len() > MAX_LEARNING_TERM_BYTES
        || normalized_word.chars().any(char::is_control)
        || normalize_learning_term(normalized_word) != normalized_word
        || display_word.trim().is_empty()
        || display_word.len() > MAX_WORD_MARK_DISPLAY_BYTES
        || display_word.chars().any(char::is_control)
        || match_mode != "exact"
        || color.is_empty()
        || color.len() > MAX_WORD_MARK_COLOR_BYTES
        || color.chars().any(char::is_control)
        || id != word_mark_rule_id(book_id, normalized_word, match_mode)
    {
        return Err(AppError::Other("SYNC_WORD_MARK_INVALID".to_string()));
    }
    Ok(())
}

pub(crate) fn validate_word_mark_payload(payload: &WordMarkPayload) -> AppResult<()> {
    validate_word_mark_fields(
        &payload.id,
        &payload.book_id,
        &payload.normalized_word,
        &payload.display_word,
        &payload.match_mode,
        &payload.color,
    )
}

pub(crate) fn validate_word_mark_exception_fields(
    id: &str,
    rule_id: &str,
    book_id: &str,
    normalized_word: &str,
    location: &str,
) -> AppResult<()> {
    validate_entity_id(id)?;
    validate_entity_id(rule_id)?;
    validate_entity_id(book_id)?;
    if normalized_word.is_empty()
        || normalized_word.len() > MAX_LEARNING_TERM_BYTES
        || normalized_word.chars().any(char::is_control)
        || normalize_learning_term(normalized_word) != normalized_word
        || location.trim().is_empty()
        || location.len() > MAX_NOTE_LOCATION_BYTES
        || location.chars().any(char::is_control)
        || rule_id != word_mark_rule_id(book_id, normalized_word, "exact")
        || id != word_mark_exception_id(rule_id, location)
    {
        return Err(AppError::Other(
            "SYNC_WORD_MARK_EXCEPTION_INVALID".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_word_mark_exception_payload(
    payload: &WordMarkExceptionPayload,
) -> AppResult<()> {
    validate_word_mark_exception_fields(
        &payload.id,
        &payload.rule_id,
        &payload.book_id,
        &payload.normalized_word,
        &payload.location,
    )
}

pub(crate) fn validate_lookup_occurrence_mark_fields(
    id: &str,
    book_id: &str,
    normalized_word: &str,
    display_word: &str,
    location: &str,
) -> AppResult<()> {
    validate_entity_id(id)?;
    validate_entity_id(book_id)?;
    if normalized_word.is_empty()
        || normalized_word.len() > MAX_LEARNING_TERM_BYTES
        || normalized_word.chars().any(char::is_control)
        || normalize_learning_term(normalized_word) != normalized_word
        || display_word.trim().is_empty()
        || display_word.len() > MAX_WORD_MARK_DISPLAY_BYTES
        || display_word.chars().any(char::is_control)
        || location.trim().is_empty()
        || location.len() > MAX_NOTE_LOCATION_BYTES
        || location.chars().any(char::is_control)
        || id != lookup_occurrence_mark_id(book_id, location)
    {
        return Err(AppError::Other(
            "SYNC_LOOKUP_OCCURRENCE_MARK_INVALID".to_string(),
        ));
    }
    Ok(())
}

/// The anchor is opaque to sync — its shape belongs to the deriving code — so
/// this checks only that it is a bounded, single-line string and that the id
/// really is its hash. A peer cannot smuggle a dismissal onto a different
/// anchor than the one it names.
fn validate_auto_highlight_dismissal_payload(
    payload: &AutoHighlightDismissalPayload,
) -> AppResult<()> {
    validate_entity_id(&payload.id)?;
    validate_entity_id(&payload.book_id)?;
    if payload.anchor.trim().is_empty()
        || payload.anchor.len() > MAX_AUTO_HIGHLIGHT_ANCHOR_BYTES
        || payload.anchor.chars().any(char::is_control)
        || payload.id != auto_highlight_dismissal_id(&payload.book_id, &payload.anchor)
    {
        return Err(AppError::Other(
            "SYNC_AUTO_HIGHLIGHT_DISMISSAL_INVALID".to_string(),
        ));
    }
    Ok(())
}

/// A verdict is library-wide and keyed by (lemma, sense), so the lemma must
/// already be in the form the command stores — trimmed and lower-case — or two
/// devices would keep two rows for one word.
pub(crate) fn validate_pregloss_feedback_fields(
    lemma: &str,
    sense: &str,
    source: &str,
    difficulty: Option<f64>,
) -> AppResult<()> {
    let invalid = || AppError::Other("SYNC_PREGLOSS_FEEDBACK_INVALID".to_string());
    if lemma.is_empty()
        || lemma.len() > MAX_PREGLOSS_LEMMA_BYTES
        || lemma.chars().any(char::is_control)
        || lemma.trim() != lemma
        || lemma.to_lowercase() != lemma
        || !matches!(sense, "" | "rare" | "idiom" | "sentence")
        || !matches!(source, "know_button" | "lookup")
    {
        return Err(invalid());
    }
    if let Some(difficulty) = difficulty {
        if !difficulty.is_finite() || !(0.0..=MAX_PREGLOSS_DIFFICULTY).contains(&difficulty) {
            return Err(invalid());
        }
    }
    Ok(())
}

fn validate_lookup_occurrence_mark_payload(payload: &LookupOccurrenceMarkPayload) -> AppResult<()> {
    validate_lookup_occurrence_mark_fields(
        &payload.id,
        &payload.book_id,
        &payload.normalized_word,
        &payload.display_word,
        &payload.location,
    )
}

pub fn validate_event(event: &Event, expected_device: &str) -> AppResult<()> {
    validate_peer_device(expected_device)?;
    if event.device != expected_device {
        return Err(AppError::Other("SYNC_EVENT_DEVICE_MISMATCH".to_string()));
    }
    let ulid = event
        .id
        .parse::<ulid::Ulid>()
        .map_err(|_| AppError::Other("SYNC_EVENT_ENVELOPE_INVALID".to_string()))?;
    if !is_supported_event_schema_version(event.v) {
        return Err(AppError::Other("SYNC_EVENT_ENVELOPE_INVALID".to_string()));
    }
    ensure_not_from_far_future(event.ts, "SYNC_EVENT_TIMESTAMP_INVALID")?;
    ensure_not_from_far_future(
        i64::try_from(ulid.timestamp_ms())
            .map_err(|_| AppError::Other("SYNC_EVENT_ENVELOPE_INVALID".to_string()))?,
        "SYNC_EVENT_ENVELOPE_INVALID",
    )?;
    match &event.body {
        EventBody::BookImport(payload) => {
            validate_entity_id(&payload.id)?;
            validate_book_file_path(&payload.file_path)?;
            if let Some(path) = payload.cover_path.as_deref() {
                validate_cover_path(path)?;
            }
            if let Some(path) = payload.source_file_path.as_deref() {
                validate_book_file_path(path)?;
            }
        }
        EventBody::BookDelete { id } => validate_entity_id(id)?,
        EventBody::BookAssetPublish(payload) => {
            if event.v < 7 {
                return Err(AppError::Other("SYNC_BOOK_ASSET_INVALID".to_string()));
            }
            validate_book_asset_payload(payload)?;
            if payload.updated_by_device != event.device {
                return Err(AppError::Other("SYNC_BOOK_ASSET_INVALID".to_string()));
            }
        }
        EventBody::BookAssetDelete { id } => {
            if event.v < 7 {
                return Err(AppError::Other("SYNC_BOOK_ASSET_INVALID".to_string()));
            }
            validate_entity_id(id)?;
        }
        EventBody::BookMetadataSet { book, field, value } => {
            validate_entity_id(book)?;
            if field == "file_path" {
                validate_book_file_path(
                    value
                        .as_str()
                        .ok_or_else(|| AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()))?,
                )?;
            } else if field == "cover_path" {
                match value.as_str() {
                    Some(path) => validate_cover_path(path)?,
                    None if value.is_null() => {}
                    None => return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string())),
                }
            }
        }
        EventBody::NoteUpsert(payload) => {
            if event.v < 2 {
                return Err(AppError::Other("SYNC_NOTE_INVALID".to_string()));
            }
            validate_note_payload(payload)?;
            ensure_not_from_far_future(payload.created_at, "SYNC_NOTE_INVALID")?;
        }
        EventBody::NoteDelete { id } => {
            if event.v < 2 {
                return Err(AppError::Other("SYNC_NOTE_INVALID".to_string()));
            }
            validate_entity_id(id)?;
        }
        EventBody::WordMarkUpsert(payload) => {
            if event.v < 2 {
                return Err(AppError::Other("SYNC_WORD_MARK_INVALID".to_string()));
            }
            validate_word_mark_payload(payload)?;
            ensure_not_from_far_future(payload.created_at, "SYNC_WORD_MARK_INVALID")?;
        }
        EventBody::WordMarkDelete { id } => {
            if event.v < 2 {
                return Err(AppError::Other("SYNC_WORD_MARK_INVALID".to_string()));
            }
            validate_entity_id(id)?;
        }
        EventBody::WordMarkExceptionSet(payload) => {
            if event.v < 3 {
                return Err(AppError::Other(
                    "SYNC_WORD_MARK_EXCEPTION_INVALID".to_string(),
                ));
            }
            validate_word_mark_exception_payload(payload)?;
            ensure_not_from_far_future(payload.created_at, "SYNC_WORD_MARK_EXCEPTION_INVALID")?;
        }
        EventBody::LookupOccurrenceMarkSet(payload) => {
            if event.v < 3 {
                return Err(AppError::Other(
                    "SYNC_LOOKUP_OCCURRENCE_MARK_INVALID".to_string(),
                ));
            }
            validate_lookup_occurrence_mark_payload(payload)?;
            ensure_not_from_far_future(payload.created_at, "SYNC_LOOKUP_OCCURRENCE_MARK_INVALID")?;
        }
        EventBody::AutoHighlightDismissalSet(payload) => {
            if event.v < 12 {
                return Err(AppError::Other(
                    "SYNC_AUTO_HIGHLIGHT_DISMISSAL_INVALID".to_string(),
                ));
            }
            validate_auto_highlight_dismissal_payload(payload)?;
            ensure_not_from_far_future(
                payload.created_at,
                "SYNC_AUTO_HIGHLIGHT_DISMISSAL_INVALID",
            )?;
        }
        EventBody::PreglossFeedbackSet(payload) => {
            if event.v < 16 {
                return Err(AppError::Other(
                    "SYNC_PREGLOSS_FEEDBACK_INVALID".to_string(),
                ));
            }
            validate_pregloss_feedback_fields(
                &payload.lemma,
                &payload.sense,
                &payload.source,
                Some(payload.difficulty),
            )?;
        }
        EventBody::BookSummaryUpsert(payload) => {
            if event.v < 4 {
                return Err(AppError::Other("SYNC_BOOK_SUMMARY_INVALID".to_string()));
            }
            if event.v < 5 && payload.user_edited {
                return Err(AppError::Other("SYNC_BOOK_SUMMARY_INVALID".to_string()));
            }
            validate_book_summary_payload(payload)?;
        }
        EventBody::ChatMessageReplace(payload) => {
            if event.v < 6 {
                return Err(AppError::Other(
                    "SYNC_CHAT_MESSAGE_REPLACE_INVALID".to_string(),
                ));
            }
            validate_chat_message_replace_payload(payload)?;
        }
        EventBody::VocabDefinitionSet { id, definition } => {
            if event.v < 11 {
                return Err(AppError::Other("SYNC_VOCAB_DEFINITION_INVALID".to_string()));
            }
            validate_entity_id(id)?;
            // A blank definition is what both writers refuse to store locally
            // — a failed gloss, not a gloss of nothing — so it is also what
            // this device refuses to accept from a peer: applying one would
            // blank a row that still has readable text on it. The byte cap is
            // a sanity bound rather than the gloss ceiling (28 display
            // columns, two orders of magnitude below this), deliberately loose
            // because rejecting an event rejects the peer's whole log.
            if definition.trim().is_empty() || definition.len() > MAX_VOCAB_DEFINITION_BYTES {
                return Err(AppError::Other("SYNC_VOCAB_DEFINITION_INVALID".to_string()));
            }
        }
        EventBody::VocabCardSet { id, definition, .. } => {
            if event.v < 14 {
                return Err(AppError::Other("SYNC_VOCAB_CARD_INVALID".to_string()));
            }
            validate_entity_id(id)?;
            // Same refusal as `vocab.definition.set` above, for the same
            // reason: a blank definition is a failed generation, and applying
            // one would blank a row that still has readable text on it.
            if definition.trim().is_empty() || definition.len() > MAX_VOCAB_DEFINITION_BYTES {
                return Err(AppError::Other("SYNC_VOCAB_CARD_INVALID".to_string()));
            }
            // `card_snapshot` and `context_explanation` are deliberately not
            // size-checked here. The writer clamps a snapshot over 64 KiB to
            // `None` before it ever reaches an event, and the log-line cap
            // bounds what a peer can hand us; rejecting on size would reject
            // the peer's *entire* log over one oversized card. This matches
            // `vocab.list_status.set`, which carries the same column under the
            // same silence.
        }
        EventBody::CustomFontUpsert(payload) => {
            validate_custom_font(&payload.id, &payload.file_name)?;
        }
        EventBody::CustomFontDelete { id } => validate_entity_id(id)?,
        _ => {}
    }
    Ok(())
}

/// The one check for a custom font row, on every path that carries one: a
/// peer's `custom_font.upsert`, a peer's snapshot, and the snapshot this
/// device writes. Events and snapshots used to check different things (only
/// the snapshot looked at the file name), so a font row an event let in made
/// every later snapshot of the device that took it unreadable for its peers.
pub fn validate_custom_font(id: &str, file_name: &str) -> AppResult<()> {
    validate_entity_id(id)?;
    validate_font_path(&format!("imported-fonts/{file_name}"))
}

pub(crate) fn validate_book_asset_payload(payload: &BookAssetPayload) -> AppResult<()> {
    validate_entity_id(&payload.id)?;
    validate_entity_id(&payload.book_id)?;
    validate_book_asset_path(&payload.relative_path, &payload.book_id, &payload.id)?;
    if payload.role != "ocr_pdf"
        || payload.format != "pdf"
        || !is_sha256(&payload.content_sha256)
        || !is_sha256(&payload.source_sha256)
        || payload.byte_size < 0
        || payload.pipeline != "ocrmypdf"
        || payload.language_profile != "chi_sim+eng"
        || payload.quality_profile != "fast"
        || payload.page_count < 1
        || payload.updated_at < payload.created_at
    {
        return Err(AppError::Other("SYNC_BOOK_ASSET_INVALID".to_string()));
    }
    if let Some(supersedes) = payload.supersedes_asset_id.as_deref() {
        validate_entity_id(supersedes)?;
        if supersedes == payload.id {
            return Err(AppError::Other("SYNC_BOOK_ASSET_INVALID".to_string()));
        }
    }
    validate_peer_device(&payload.updated_by_device)?;
    ensure_valid_sync_timestamp(payload.created_at, "SYNC_BOOK_ASSET_INVALID")?;
    ensure_valid_sync_timestamp(payload.updated_at, "SYNC_BOOK_ASSET_INVALID")
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn validate_chat_message_replace_payload(payload: &ChatMessagePayload) -> AppResult<()> {
    validate_entity_id(&payload.id)?;
    validate_entity_id(&payload.chat_id)?;
    if payload.role != "assistant"
        || payload.content.trim().is_empty()
        || payload.content.len() > MAX_CHAT_MESSAGE_BYTES
        || payload.context.is_some()
        || payload
            .metadata
            .as_ref()
            .is_some_and(|metadata| metadata.len() > MAX_CHAT_METADATA_BYTES)
    {
        return Err(AppError::Other(
            "SYNC_CHAT_MESSAGE_REPLACE_INVALID".to_string(),
        ));
    }
    Ok(())
}

fn validate_book_summary_payload(payload: &BookSummaryPayload) -> AppResult<()> {
    validate_entity_id(&payload.id)?;
    validate_entity_id(&payload.book_id)?;
    if !matches!(payload.scope.as_str(), "book" | "section")
        || (payload.scope == "book" && payload.section_index.is_some())
        || (payload.scope == "section" && payload.section_index.is_none())
        || payload.content.trim().is_empty()
        || payload.content.len() > 200_000
        || payload.language.is_empty()
        || payload.language.len() > 32
        || payload.source_sha256.is_empty()
    {
        return Err(AppError::Other("SYNC_BOOK_SUMMARY_INVALID".to_string()));
    }
    ensure_valid_sync_timestamp(payload.created_at, "SYNC_BOOK_SUMMARY_INVALID")?;
    ensure_valid_sync_timestamp(payload.updated_at, "SYNC_BOOK_SUMMARY_INVALID")
}

pub fn ensure_not_from_far_future(timestamp_ms: i64, code: &str) -> AppResult<()> {
    let latest = chrono::Utc::now()
        .timestamp_millis()
        .saturating_add(MAX_FUTURE_CLOCK_SKEW_MS);
    if timestamp_ms > latest {
        return Err(AppError::Other(code.to_string()));
    }
    Ok(())
}

pub fn ensure_valid_sync_timestamp(timestamp_ms: i64, code: &str) -> AppResult<()> {
    if timestamp_ms < 0 {
        return Err(AppError::Other(code.to_string()));
    }
    ensure_not_from_far_future(timestamp_ms, code)
}

fn validate_relative_blob_path(path: &str, root: &str, extensions: &[&str]) -> AppResult<()> {
    let path = Path::new(path);
    if path.is_absolute() {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    let components: Vec<_> = path.components().collect();
    if components.len() != 2
        || components[0] != Component::Normal(root.as_ref())
        || !matches!(components[1], Component::Normal(_))
    {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    let filename = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()))?;
    if filename.is_empty() || filename.starts_with('.') || filename.contains(['/', '\\']) {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()))?;
    if !extensions.contains(&extension.as_str()) {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    Ok(())
}

pub fn validate_book_path(path: &str) -> AppResult<()> {
    validate_relative_blob_path(path, "books", BOOK_EXTENSIONS)
}

pub fn validate_book_asset_path(path: &str, book_id: &str, asset_id: &str) -> AppResult<()> {
    validate_book_path(path)?;
    let expected = format!("books/{book_id}.ocr.{asset_id}.pdf");
    if path != expected {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    Ok(())
}

pub fn validate_cover_path(path: &str) -> AppResult<()> {
    if path == "none" {
        return Ok(());
    }
    validate_relative_blob_path(path, "covers", COVER_EXTENSIONS)
}

pub fn validate_source_path(path: &str) -> AppResult<()> {
    validate_relative_blob_path(path, "sources", BOOK_EXTENSIONS)
}

/// Imported font blobs are content-addressed: the importer names every file
/// `<sha256 of the bytes>.<ext>`, so a peer that sends anything else is either
/// broken or hostile. Checking the shape here keeps a crafted `file_name` from
/// steering a download outside `imported-fonts/`.
pub fn validate_font_path(path: &str) -> AppResult<()> {
    validate_relative_blob_path(path, "imported-fonts", FONT_EXTENSIONS)?;
    let file_name = path.trim_start_matches("imported-fonts/");
    let Some((stem, _)) = file_name.rsplit_once('.') else {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    };
    if stem.len() != 64 || !stem.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    Ok(())
}

/// `file_path` and `source_file_path` name a book's blobs by role, not by
/// location: native imports keep one file under `books/` for both roles,
/// while text/converted imports keep the canonical upload under `sources/`
/// (`do_import_text` even points `file_path` there). Either root is valid
/// for either field.
pub fn validate_book_file_path(path: &str) -> AppResult<()> {
    if path.starts_with("sources/") {
        validate_source_path(path)
    } else {
        validate_book_path(path)
    }
}

pub fn resolve_book_path(data_dir: &Path, path: &str) -> AppResult<PathBuf> {
    validate_book_path(path)?;
    Ok(data_dir.join(path))
}

pub fn resolve_cover_path(data_dir: &Path, path: &str) -> AppResult<PathBuf> {
    validate_cover_path(path)?;
    if path == "none" {
        return Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()));
    }
    Ok(data_dir.join(path))
}

pub fn resolve_blob_path(data_dir: &Path, path: &str) -> AppResult<PathBuf> {
    if path.starts_with("books/") {
        resolve_book_path(data_dir, path)
    } else if path.starts_with("covers/") {
        resolve_cover_path(data_dir, path)
    } else if path.starts_with("sources/") {
        validate_source_path(path)?;
        Ok(data_dir.join(path))
    } else if path.starts_with("imported-fonts/") {
        validate_font_path(path)?;
        Ok(data_dir.join(path))
    } else {
        Err(AppError::Other("SYNC_BLOB_PATH_INVALID".to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::events::{BookAssetPayload, BookImportPayload, EVENT_SCHEMA_VERSION};
    use serde_json::Map;

    #[test]
    fn accepts_expected_blob_paths() {
        assert!(validate_book_path("books/example.epub").is_ok());
        assert!(validate_cover_path("covers/id.img").is_ok());
    }

    #[test]
    fn font_path_requires_a_content_addressed_name() {
        let hash = "a".repeat(64);
        for extension in ["ttf", "otf", "woff", "woff2"] {
            assert!(validate_font_path(&format!("imported-fonts/{hash}.{extension}")).is_ok());
        }
        for path in [
            // Traversal and separators must never survive the joiner.
            "imported-fonts/../books/evil.epub",
            &format!("imported-fonts/sub/{hash}.ttf"),
            &format!("/imported-fonts/{hash}.ttf"),
            // A non-hash stem means the name was not produced by our importer.
            "imported-fonts/malware.ttf",
            &format!("imported-fonts/{}.ttf", "a".repeat(63)),
            &format!("imported-fonts/{}.ttf", "z".repeat(64)),
            // Wrong or absent extension.
            &format!("imported-fonts/{hash}.exe"),
            &format!("imported-fonts/{hash}"),
            // Wrong root.
            &format!("covers/{hash}.ttf"),
        ] {
            assert!(
                validate_font_path(path).is_err(),
                "expected {path:?} to be rejected"
            );
        }
    }

    #[test]
    fn font_paths_resolve_through_the_shared_blob_router() {
        let hash = "b".repeat(64);
        let dir = Path::new("/data");
        assert_eq!(
            resolve_blob_path(dir, &format!("imported-fonts/{hash}.woff2")).unwrap(),
            dir.join(format!("imported-fonts/{hash}.woff2"))
        );
        assert!(resolve_blob_path(dir, "imported-fonts/evil.ttf").is_err());
    }

    #[test]
    fn book_asset_path_is_bound_to_book_and_asset_ids() {
        assert!(
            validate_book_asset_path("books/book-1.ocr.asset-1.pdf", "book-1", "asset-1").is_ok()
        );
        for path in [
            "books/book-2.ocr.asset-1.pdf",
            "books/book-1.ocr.asset-2.pdf",
            "books/book-1.ocr.asset-1.epub",
            "books/../books/book-1.ocr.asset-1.pdf",
        ] {
            assert!(
                validate_book_asset_path(path, "book-1", "asset-1").is_err(),
                "accepted {path}"
            );
        }
    }

    fn asset_event() -> Event {
        Event {
            id: "01HYZX0000000000000000EVT4".into(),
            ts: 1_714_770_000_000,
            device: "dev-A".into(),
            v: EVENT_SCHEMA_VERSION,
            body: EventBody::BookAssetPublish(BookAssetPayload {
                id: "asset-1".into(),
                book_id: "book-1".into(),
                role: "ocr_pdf".into(),
                format: "pdf".into(),
                relative_path: "books/book-1.ocr.asset-1.pdf".into(),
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
                updated_by_device: "dev-A".into(),
            }),
            extra: Map::new(),
        }
    }

    #[test]
    fn validates_v7_book_asset_publish() {
        let event = asset_event();
        assert!(validate_event(&event, "dev-A").is_ok());

        let mut old = event.clone();
        old.v = 6;
        assert!(validate_event(&old, "dev-A").is_err());

        let mut wrong_path = event.clone();
        let EventBody::BookAssetPublish(payload) = &mut wrong_path.body else {
            unreachable!()
        };
        payload.relative_path = "books/book-1.ocr.other.pdf".into();
        assert!(validate_event(&wrong_path, "dev-A").is_err());

        let mut bad_hash = event;
        let EventBody::BookAssetPublish(payload) = &mut bad_hash.body else {
            unreachable!()
        };
        payload.content_sha256 = "not-a-hash".into();
        assert!(validate_event(&bad_hash, "dev-A").is_err());
    }

    #[test]
    fn rejects_paths_outside_blob_roots() {
        for path in ["/tmp/book.epub", "books/../../tmp/a.epub", "other/a.epub"] {
            assert!(validate_book_path(path).is_err(), "accepted {path}");
        }
    }

    #[test]
    fn book_file_paths_accept_both_books_and_sources_roots() {
        assert!(validate_book_file_path("books/example.epub").is_ok());
        assert!(validate_book_file_path("books/example.pdf").is_ok());
        assert!(validate_book_file_path("sources/example.txt").is_ok());
        assert!(validate_book_file_path("sources/example.mobi").is_ok());
        for path in [
            "/tmp/book.epub",
            "books/../../tmp/a.epub",
            "sources/../books/a.epub",
            "covers/a.img",
            "other/a.epub",
        ] {
            assert!(validate_book_file_path(path).is_err(), "accepted {path}");
        }
    }

    #[test]
    fn book_import_events_accept_native_and_text_import_shapes() {
        // Native EPUB/PDF imports reuse the render file for both roles
        // (import.rs `do_import_epub`/`do_import_pdf`); text imports point
        // both fields at `sources/` (`do_import_text`). Both shapes must
        // validate — regression for the contract mismatch that made replay
        // reject whole peer logs.
        let native = Event {
            id: "01HYZX0000000000000000EVT3".into(),
            ts: 1_714_770_000_000,
            device: "dev-A".into(),
            v: EVENT_SCHEMA_VERSION,
            body: EventBody::BookImport(BookImportPayload {
                id: "b1".into(),
                title: "Native".into(),
                author: "Author".into(),
                description: None,
                cover_path: None,
                file_path: "books/b1.epub".into(),
                format: "epub".into(),
                source_format: Some("epub".into()),
                render_format: Some("epub".into()),
                source_file_path: Some("books/b1.epub".into()),
                source_sha256: Some("ab".repeat(32)),
                conversion_version: 0,
                genre: None,
                pages: Some(100),
            }),
            extra: Map::new(),
        };
        assert!(validate_event(&native, "dev-A").is_ok());

        let EventBody::BookImport(native_payload) = &native.body else {
            unreachable!()
        };
        let text = Event {
            body: EventBody::BookImport(BookImportPayload {
                file_path: "sources/b1.txt".into(),
                format: "text".into(),
                source_format: Some("txt".into()),
                render_format: Some("text".into()),
                source_file_path: Some("sources/b1.txt".into()),
                ..native_payload.clone()
            }),
            ..native.clone()
        };
        assert!(validate_event(&text, "dev-A").is_ok());

        let escape = Event {
            body: EventBody::BookImport(BookImportPayload {
                source_file_path: Some("sources/../secrets.pdf".into()),
                ..native_payload.clone()
            }),
            ..native.clone()
        };
        assert!(validate_event(&escape, "dev-A").is_err());
    }

    #[test]
    fn rejects_unsafe_entity_ids() {
        for id in ["", "..", "../../tmp", "a/b", "a\\b"] {
            assert!(validate_entity_id(id).is_err(), "accepted {id}");
        }
    }

    #[test]
    fn validates_snapshot_tombstone_entities_and_ids() {
        for entity in [
            "book",
            "highlight",
            "bookmark",
            "vocab",
            "note",
            "word_mark",
            "word_mark_exception",
            "collection",
            "chat",
            "chat_message",
            "translation",
        ] {
            assert!(
                validate_tombstone_id(entity, "entity-1").is_ok(),
                "expected {entity} to be allowed"
            );
        }
        assert!(validate_tombstone_id("collection_book", "c1:b1").is_ok());
        assert!(validate_tombstone_entity("unknown").is_err());
        for (entity, id) in [
            ("book", ""),
            ("book", "../b1"),
            ("book", "b1:extra"),
            ("collection_book", "c1"),
            ("collection_book", ":b1"),
            ("collection_book", "c1:"),
            ("collection_book", "c1:b1:extra"),
        ] {
            assert!(
                validate_tombstone_id(entity, id).is_err(),
                "accepted invalid tombstone id {entity}:{id}"
            );
        }
    }

    /// A global setting tombstone's id is a bare `settings.key`, and that table
    /// also holds this device's local-only preferences and its AI credential
    /// pointers. Only the sync whitelist may be named, or a peer's snapshot
    /// could delete a row it has no business knowing about.
    #[test]
    fn a_global_setting_tombstone_may_only_name_a_synced_key() {
        for key in [
            "font_family",
            "book_sources",
            "show_lookup_markers",
            "show_new_vocab_markers",
            "show_learning_markers",
            "show_mastered_markers",
        ] {
            assert!(
                validate_tombstone_id("setting", key).is_ok(),
                "expected {key} to be a valid setting tombstone"
            );
        }
        for key in [
            "reader_theme",
            "ai_active_profile",
            "book_sources_seeded",
            "font",
            "",
        ] {
            assert!(
                validate_tombstone_id("setting", key).is_err(),
                "accepted a setting tombstone for {key}"
            );
        }
    }

    #[test]
    fn validates_snapshot_tombstone_timestamp_bounds() {
        assert!(ensure_valid_sync_timestamp(0, "test").is_ok());
        assert!(ensure_valid_sync_timestamp(-1, "test").is_err());
        let future = chrono::Utc::now().timestamp_millis() + MAX_FUTURE_CLOCK_SKEW_MS + 1;
        assert!(ensure_valid_sync_timestamp(future, "test").is_err());
    }

    #[test]
    fn validates_learning_entity_invariants() {
        assert!(validate_note_fields(
            "note-1",
            None,
            "word",
            Some("term"),
            "book",
            None,
            Some("term"),
            "content",
            "plain_text",
        )
        .is_err());
        assert!(validate_note_fields(
            "note-detached",
            None,
            "selection",
            None,
            "detached",
            None,
            Some("quoted passage"),
            "content",
            "plain_text",
        )
        .is_ok());
        assert!(validate_note_fields(
            "note-1",
            Some("b1"),
            "word",
            None,
            "book",
            None,
            Some("term"),
            "content",
            "plain_text",
        )
        .is_err());

        let stable_id = word_mark_rule_id("b1", "term", "exact");
        assert!(
            validate_word_mark_fields(&stable_id, "b1", "term", "Term", "exact", "lookup").is_ok()
        );
        assert!(
            validate_word_mark_fields("random-id", "b1", "term", "Term", "exact", "lookup")
                .is_err()
        );

        let exception_id = word_mark_exception_id(&stable_id, "epubcfi(/6/4!)");
        assert!(validate_word_mark_exception_fields(
            &exception_id,
            &stable_id,
            "b1",
            "term",
            "epubcfi(/6/4!)",
        )
        .is_ok());
        assert!(validate_word_mark_exception_fields(
            &exception_id,
            &stable_id,
            "b1",
            "other-term",
            "epubcfi(/6/4!)",
        )
        .is_err());
    }

    #[test]
    fn accepts_legacy_v1_events_but_reserves_learning_events_for_v2() {
        let legacy = Event {
            id: "01HYZX0000000000000000EVT1".into(),
            ts: 1_714_770_000_000,
            device: "dev-A".into(),
            v: 1,
            body: EventBody::BookDelete { id: "b1".into() },
            extra: Map::new(),
        };
        assert!(validate_event(&legacy, "dev-A").is_ok());

        let invalid_v1_learning = Event {
            body: EventBody::NoteUpsert(NotePayload {
                id: "note-1".into(),
                book_id: Some("b1".into()),
                anchor_kind: "word".into(),
                normalized_word: Some("term".into()),
                scope: "book".into(),
                location: None,
                selected_text: Some("term".into()),
                content: "content".into(),
                content_format: "plain_text".into(),
                created_at: 1_714_770_000_000,
            }),
            ..legacy
        };
        assert!(validate_event(&invalid_v1_learning, "dev-A").is_err());
    }

    #[test]
    fn chat_message_replace_requires_v6_and_an_assistant_payload() {
        let event = Event {
            id: "01HYZX0000000000000000EVT2".into(),
            ts: 1_714_770_000_000,
            device: "dev-A".into(),
            v: 6,
            body: EventBody::ChatMessageReplace(ChatMessagePayload {
                id: "message-1".into(),
                chat_id: "chat-1".into(),
                role: "assistant".into(),
                content: "replacement".into(),
                context: None,
                metadata: Some("{}".into()),
            }),
            extra: Map::new(),
        };
        assert!(validate_event(&event, "dev-A").is_ok());
        assert!(validate_event(
            &Event {
                v: 5,
                ..event.clone()
            },
            "dev-A"
        )
        .is_err());
        let EventBody::ChatMessageReplace(mut invalid_payload) = event.body else {
            unreachable!()
        };
        invalid_payload.role = "user".into();
        assert!(validate_event(
            &Event {
                body: EventBody::ChatMessageReplace(invalid_payload),
                ..event
            },
            "dev-A"
        )
        .is_err());
    }

    #[test]
    fn vocab_definition_set_requires_v11_and_a_non_empty_gloss() {
        let event = Event {
            id: "01HYZX0000000000000000EVT3".into(),
            ts: 1_714_770_000_000,
            device: "dev-A".into(),
            v: 11,
            body: EventBody::VocabDefinitionSet {
                id: "v1".into(),
                definition: "到那里".into(),
            },
            extra: Map::new(),
        };
        assert!(validate_event(&event, "dev-A").is_ok());
        // An older envelope claiming an event type that did not exist in its
        // schema is a malformed log, not a forward-compatible one.
        assert!(validate_event(
            &Event {
                v: 10,
                ..event.clone()
            },
            "dev-A"
        )
        .is_err());
        // Blank is what both writers refuse to store locally; it must not
        // become a way to erase a peer's definition either.
        for definition in ["", "   "] {
            assert!(
                validate_event(
                    &Event {
                        body: EventBody::VocabDefinitionSet {
                            id: "v1".into(),
                            definition: definition.into(),
                        },
                        ..event.clone()
                    },
                    "dev-A"
                )
                .is_err(),
                "accepted a blank definition"
            );
        }
        assert!(validate_event(
            &Event {
                body: EventBody::VocabDefinitionSet {
                    id: "v1".into(),
                    definition: "x".repeat(MAX_VOCAB_DEFINITION_BYTES + 1),
                },
                ..event.clone()
            },
            "dev-A"
        )
        .is_err());
        assert!(validate_event(
            &Event {
                body: EventBody::VocabDefinitionSet {
                    id: "../escape".into(),
                    definition: "到那里".into(),
                },
                ..event
            },
            "dev-A"
        )
        .is_err());
    }
}
