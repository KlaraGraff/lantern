use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::events::{
    lookup_occurrence_mark_id, normalize_learning_term, word_mark_exception_id, word_mark_rule_id,
    EventBody, LookupOccurrenceMarkPayload, WordMarkExceptionPayload, WordMarkPayload,
};
use crate::sync::merge;
use crate::sync::validation::{
    validate_entity_id, validate_lookup_occurrence_mark_fields,
    validate_word_mark_exception_fields, validate_word_mark_fields,
};
use crate::sync::writer::SyncWriter;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WordMarkRule {
    pub id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub display_word: String,
    pub match_mode: String,
    pub color: String,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The rule now in force for the looked-up word, plus whether ensuring it
/// wrote anything. `changed = false` means the word was already covered — by
/// its own rule or, with form matching on, by another form's rule — so the
/// caller can skip the repaint that a real change needs.
#[derive(Debug, Clone, Serialize)]
pub struct EnsuredWordMarkRule {
    #[serde(flatten)]
    pub rule: WordMarkRule,
    pub changed: bool,
}

impl EnsuredWordMarkRule {
    fn changed(rule: WordMarkRule) -> Self {
        Self {
            rule,
            changed: true,
        }
    }

    fn unchanged(rule: WordMarkRule) -> Self {
        Self {
            rule,
            changed: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WordMarkException {
    pub id: String,
    pub rule_id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub location: String,
    pub excluded: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// How much of a lookup occurrence mark's original depth is still warranted,
/// derived at read time from how many times the reader has since met the
/// word on their own — without the lookup panel open. It is never stored: a
/// mark's row carries no fade column, so every reader of the same data
/// recomputes the same answer from `reading_word_exposures`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LookupMarkFade {
    Full,
    Faded,
    Gone,
}

impl LookupMarkFade {
    fn from_unaided_encounters(unaided: i64) -> Self {
        match unaided {
            0..=1 => LookupMarkFade::Full,
            2..=3 => LookupMarkFade::Faded,
            _ => LookupMarkFade::Gone,
        }
    }
}

/// Sums, across every chapter of `book_id`, the encounters of
/// `normalized_word` that happened with the lookup panel closed — i.e. the
/// reader met the word on their own, unaided by having just looked it up.
/// `MAX(encounter_count - encounters_on_lookup_active_screen, 0)` guards the
/// same defensive floor `PendingRow::unscored` uses in
/// `src/mastery/store.rs`, since the lookup-active count is a subset of the
/// total but SQLite cannot enforce that invariant for us.
fn lookup_mark_fade(
    conn: &rusqlite::Connection,
    book_id: &str,
    normalized_word: &str,
) -> rusqlite::Result<LookupMarkFade> {
    let unaided: i64 = conn.query_row(
        "SELECT COALESCE(SUM(MAX(encounter_count - encounters_on_lookup_active_screen, 0)), 0)
         FROM reading_word_exposures
         WHERE book_id = ?1 AND normalized_word = ?2",
        params![book_id, normalized_word],
        |row| row.get(0),
    )?;
    Ok(LookupMarkFade::from_unaided_encounters(unaided))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookupOccurrenceMark {
    pub id: String,
    pub book_id: String,
    pub normalized_word: String,
    pub display_word: String,
    pub location: String,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub fade: LookupMarkFade,
}

#[derive(Debug, Serialize)]
pub struct WordFormsEntry {
    pub normalized_word: String,
    pub display_word: String,
    pub forms: Vec<String>,
    pub source: Option<String>,
    pub created_at: i64,
    pub updated_at: Option<i64>,
}

fn normalized_forms(word: &str, forms: Vec<String>) -> Vec<String> {
    let normalized_word = normalize_learning_term(word);
    let mut values = forms
        .into_iter()
        .map(|value| normalize_learning_term(&value))
        .filter(|value| !value.is_empty() && value != &normalized_word)
        .collect::<Vec<_>>();
    values.sort();
    values.dedup();
    values
}

pub(crate) fn query_word_forms(db: &Db) -> AppResult<Vec<WordFormsEntry>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT r.normalized_word, MAX(r.display_word) AS display_word, f.forms, f.source,
                MAX(r.created_at) AS created_at, f.updated_at
         FROM word_mark_rules r
         LEFT JOIN word_forms f ON f.normalized_word = r.normalized_word
         WHERE r.enabled = 1
         GROUP BY r.normalized_word
         ORDER BY CASE WHEN f.normalized_word IS NULL THEN 0 ELSE 1 END,
                  MAX(r.created_at) DESC",
    )?;
    let values = statement
        .query_map([], |row| {
            let forms_json: Option<String> = row.get("forms")?;
            Ok(WordFormsEntry {
                normalized_word: row.get("normalized_word")?,
                display_word: row.get("display_word")?,
                forms: forms_json
                    .and_then(|value| serde_json::from_str(&value).ok())
                    .unwrap_or_default(),
                source: row.get("source")?,
                created_at: row.get("created_at")?,
                updated_at: row.get("updated_at")?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(values)
}

#[tauri::command]
pub fn list_word_forms(db: State<'_, Db>) -> AppResult<Vec<WordFormsEntry>> {
    query_word_forms(&db)
}

#[tauri::command]
pub fn set_word_forms(
    word: String,
    forms: Vec<String>,
    source: Option<String>,
    db: State<'_, Db>,
) -> AppResult<Vec<String>> {
    set_word_forms_inner(&word, forms, source, &db)
}

pub(crate) fn set_word_forms_inner(
    word: &str,
    forms: Vec<String>,
    source: Option<String>,
    db: &Db,
) -> AppResult<Vec<String>> {
    let normalized_word = normalize_learning_term(word);
    if normalized_word.is_empty() || normalized_word.chars().count() > 256 {
        return Err(AppError::Other("WORD_FORMS_WORD_INVALID".to_string()));
    }
    let forms = normalized_forms(&normalized_word, forms);
    let forms_json =
        serde_json::to_string(&forms).map_err(|error| AppError::Other(error.to_string()))?;
    let source = if source.as_deref() == Some("model") {
        "model"
    } else {
        "user"
    };
    let timestamp = chrono::Utc::now().timestamp_millis();
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO word_forms(normalized_word, forms, source, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(normalized_word) DO UPDATE SET
           forms=excluded.forms, source=excluded.source, updated_at=excluded.updated_at",
        params![normalized_word, forms_json, source, timestamp],
    )?;
    Ok(forms)
}

pub(crate) fn delete_word_forms_inner(words: &[String], db: &Db) -> AppResult<usize> {
    let normalized = words
        .iter()
        .map(|word| normalize_learning_term(word))
        .collect::<Vec<_>>();
    if normalized.iter().any(|word| word.is_empty()) {
        return Err(AppError::Other("WORD_FORMS_WORD_INVALID".to_string()));
    }
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let transaction = conn.transaction()?;
    let mut deleted = 0;
    for word in normalized {
        deleted += transaction.execute(
            "DELETE FROM word_forms WHERE normalized_word = ?1",
            params![word],
        )?;
    }
    transaction.commit()?;
    Ok(deleted)
}

pub(crate) fn query_word_forms_for(db: &Db, words: Vec<String>) -> AppResult<Vec<WordFormsEntry>> {
    let conn = db.reader();
    let mut result = Vec::new();
    for word in words.into_iter().map(|word| normalize_learning_term(&word)) {
        let row = conn.query_row(
            // `display_word` and `created_at` have no columns of their own here;
            // they take the same values the row already carries. The select list
            // used to name both columns twice to line up with positional reads —
            // named lookup makes the duplicates pointless.
            "SELECT normalized_word, forms, source, updated_at
             FROM word_forms WHERE normalized_word = ?1",
            params![word],
            |row| {
                let forms_json: String = row.get("forms")?;
                Ok(WordFormsEntry {
                    normalized_word: row.get("normalized_word")?,
                    display_word: row.get("normalized_word")?,
                    forms: serde_json::from_str(&forms_json).unwrap_or_default(),
                    source: row.get("source")?,
                    created_at: row.get("updated_at")?,
                    updated_at: row.get("updated_at")?,
                })
            },
        );
        if let Ok(entry) = row {
            result.push(entry);
        }
    }
    Ok(result)
}

#[tauri::command]
pub fn get_word_forms(words: Vec<String>, db: State<'_, Db>) -> AppResult<Vec<WordFormsEntry>> {
    query_word_forms_for(&db, words)
}

/// The enabled rule that marks `normalized_word` in this book, if any.
///
/// A rule covers a word when it is a rule on that exact word, or — only while
/// the reader's word-match scope is set to forms — when the word is one of the
/// stored forms of the rule's word. Forms come from the same `word_forms` rows
/// `get_word_forms` reads, so backend and reader agree on what counts as the
/// same word; they are filled in asynchronously after a lookup, which makes a
/// miss here mean "not covered yet", never "not a form".
///
/// The exact rule wins when both could match, so the answer is stable no matter
/// which rule was created first.
fn find_covering_rule(
    conn: &rusqlite::Connection,
    book_id: &str,
    normalized_word: &str,
    match_forms: bool,
) -> AppResult<Option<WordMarkRule>> {
    let exact = conn
        .query_row(
            &format!(
                "SELECT {RULE_COLUMNS} FROM word_mark_rules
                 WHERE book_id = ?1 AND normalized_word = ?2
                   AND match_mode = 'exact' AND enabled = 1"
            ),
            params![book_id, normalized_word],
            row_to_rule,
        )
        .optional()?;
    if exact.is_some() || !match_forms {
        return Ok(exact);
    }

    let mut statement = conn.prepare(
        "SELECT r.id, r.book_id, r.normalized_word, r.display_word, r.match_mode,
                r.color, r.enabled, r.created_at, r.updated_at, f.forms
         FROM word_mark_rules r
         JOIN word_forms f ON f.normalized_word = r.normalized_word
         WHERE r.book_id = ?1 AND r.match_mode = 'exact' AND r.enabled = 1
         ORDER BY r.created_at ASC, r.id ASC",
    )?;
    let mut rows = statement.query(params![book_id])?;
    while let Some(row) = rows.next()? {
        let forms_json: String = row.get("forms")?;
        let forms: Vec<String> = serde_json::from_str(&forms_json).unwrap_or_default();
        if forms
            .iter()
            .any(|form| normalize_learning_term(form) == normalized_word)
        {
            return Ok(Some(row_to_rule(row)?));
        }
    }
    Ok(None)
}

/// Answers "is this word already marked in this book?" for the reader, which
/// cannot resolve forms itself. `match_forms` comes from the frontend because
/// the scope lives in `marker_style_config`, which the backend never sees.
#[tauri::command]
pub fn find_covering_word_mark_rule(
    book_id: String,
    word: String,
    match_forms: bool,
    db: State<'_, Db>,
) -> AppResult<Option<WordMarkRule>> {
    validate_entity_id(&book_id)?;
    let conn = db.reader();
    find_covering_rule(
        &conn,
        &book_id,
        &normalize_learning_term(&word),
        match_forms,
    )
}

fn row_to_rule(row: &rusqlite::Row<'_>) -> rusqlite::Result<WordMarkRule> {
    Ok(WordMarkRule {
        id: row.get("id")?,
        book_id: row.get("book_id")?,
        normalized_word: row.get("normalized_word")?,
        display_word: row.get("display_word")?,
        match_mode: row.get("match_mode")?,
        color: row.get("color")?,
        enabled: row.get::<_, i64>("enabled")? != 0,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

const RULE_COLUMNS: &str = "id, book_id, normalized_word, display_word, match_mode, color, enabled, created_at, updated_at";

fn require_book(tx: &rusqlite::Transaction<'_>, book_id: &str) -> AppResult<()> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
        params![book_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(AppError::Other("WORD_MARK_BOOK_NOT_FOUND".to_string()));
    }
    Ok(())
}

fn prepare_rule(
    book_id: &str,
    word: &str,
    color: Option<&str>,
) -> AppResult<(String, String, String, String, String)> {
    validate_entity_id(book_id)?;
    let normalized_word = normalize_learning_term(word);
    let display_word = word.trim().to_string();
    let match_mode = "exact".to_string();
    let color = color.unwrap_or("lookup").to_string();
    let id = word_mark_rule_id(book_id, &normalized_word, &match_mode);
    validate_word_mark_fields(
        &id,
        book_id,
        &normalized_word,
        &display_word,
        &match_mode,
        &color,
    )?;
    Ok((id, normalized_word, display_word, match_mode, color))
}

pub(crate) fn ensure_word_mark_rule_inner(
    book_id: &str,
    word: &str,
    color: Option<&str>,
    match_forms: bool,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<EnsuredWordMarkRule> {
    let (id, normalized_word, display_word, match_mode, color) =
        prepare_rule(book_id, word, color)?;
    let timestamp = sync.next_logical_timestamp();
    let device = sync.self_device().to_string();

    sync.with_tx(db, timestamp, |tx, events| {
        require_book(tx, book_id)?;
        let existing = tx
            .query_row(
                &format!(
                    "SELECT {RULE_COLUMNS} FROM word_mark_rules
                     WHERE book_id = ?1 AND normalized_word = ?2 AND match_mode = ?3"
                ),
                params![book_id, normalized_word, match_mode],
                row_to_rule,
            )
            .optional()?;

        if let Some(existing) = existing {
            // Migration builds briefly used random UUIDs. Canonicalize that id
            // without changing the user's enabled choice; normal ensure calls
            // on an already-canonical row remain true no-ops.
            if existing.id == id {
                return Ok(EnsuredWordMarkRule::unchanged(existing));
            }
            tx.execute(
                "UPDATE word_mark_rules SET id = ?1, updated_at = ?2, updated_by_device = ?3
                 WHERE book_id = ?4 AND normalized_word = ?5 AND match_mode = ?6",
                params![id, timestamp, device, book_id, normalized_word, match_mode],
            )?;
            let preserved_exceptions = merge::reconcile_legacy_word_mark_exceptions(
                tx,
                &existing.id,
                &id,
                book_id,
                &normalized_word,
                timestamp,
                &device,
                true,
            )?;
            let canonical = WordMarkRule {
                id: id.clone(),
                updated_at: timestamp,
                ..existing
            };
            events.push(EventBody::WordMarkUpsert(WordMarkPayload {
                id: canonical.id.clone(),
                book_id: canonical.book_id.clone(),
                normalized_word: canonical.normalized_word.clone(),
                display_word: canonical.display_word.clone(),
                match_mode: canonical.match_mode.clone(),
                color: canonical.color.clone(),
                enabled: canonical.enabled,
                created_at: canonical.created_at,
            }));
            // The canonicalizing upsert is a reset barrier on peers. Republish
            // the migrated exclusions at that same tuple so an identity-only
            // repair does not silently clear the user's per-location choices.
            events.extend(
                preserved_exceptions
                    .into_iter()
                    .map(EventBody::WordMarkExceptionSet),
            );
            return Ok(EnsuredWordMarkRule::changed(canonical));
        }

        // A lookup of another form of an already-marked word must not mint a
        // second, overlapping rule. The reader forgets which form it first
        // looked up, so this is the ordinary path, not an edge case.
        if let Some(covering) = find_covering_rule(tx, book_id, &normalized_word, match_forms)? {
            return Ok(EnsuredWordMarkRule::unchanged(covering));
        }

        tx.execute(
            "INSERT INTO word_mark_rules
             (id, book_id, normalized_word, display_word, match_mode, color, enabled,
              created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?7, ?8)",
            params![
                id,
                book_id,
                normalized_word,
                display_word,
                match_mode,
                color,
                timestamp,
                device
            ],
        )?;
        events.push(EventBody::WordMarkUpsert(WordMarkPayload {
            id: id.clone(),
            book_id: book_id.to_string(),
            normalized_word: normalized_word.clone(),
            display_word: display_word.clone(),
            match_mode: match_mode.clone(),
            color: color.clone(),
            enabled: true,
            created_at: timestamp,
        }));
        Ok(EnsuredWordMarkRule::changed(WordMarkRule {
            id,
            book_id: book_id.to_string(),
            normalized_word,
            display_word,
            match_mode,
            color,
            enabled: true,
            created_at: timestamp,
            updated_at: timestamp,
        }))
    })
}

pub(crate) fn set_word_mark_rule_enabled_inner(
    book_id: &str,
    word: &str,
    enabled: bool,
    color: Option<&str>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<WordMarkRule> {
    let (id, normalized_word, display_word, match_mode, requested_color) =
        prepare_rule(book_id, word, color)?;
    let timestamp = sync.next_logical_timestamp();
    let device = sync.self_device().to_string();

    sync.with_tx(db, timestamp, |tx, events| {
        require_book(tx, book_id)?;
        let existing = tx
            .query_row(
                &format!(
                    "SELECT {RULE_COLUMNS} FROM word_mark_rules
                     WHERE book_id = ?1 AND normalized_word = ?2 AND match_mode = ?3"
                ),
                params![book_id, normalized_word, match_mode],
                row_to_rule,
            )
            .optional()?;
        let created_at = existing
            .as_ref()
            .map(|rule| rule.created_at)
            .unwrap_or(timestamp);
        let color = color
            .map(str::to_string)
            .or_else(|| existing.as_ref().map(|rule| rule.color.clone()))
            .unwrap_or(requested_color);

        let occurrence_resets = if enabled {
            Vec::new()
        } else {
            let mut statement = tx.prepare(
                "SELECT id, display_word, location, created_at
                 FROM lookup_occurrence_marks
                 WHERE book_id = ?1 AND normalized_word = ?2 AND enabled = 1",
            )?;
            let rows = statement
                .query_map(params![book_id, normalized_word], |row| {
                    Ok(LookupOccurrenceMarkPayload {
                        id: row.get("id")?,
                        book_id: book_id.to_string(),
                        normalized_word: normalized_word.clone(),
                        display_word: row.get("display_word")?,
                        location: row.get("location")?,
                        enabled: false,
                        created_at: row.get("created_at")?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        tx.execute(
            "INSERT INTO word_mark_rules
             (id, book_id, normalized_word, display_word, match_mode, color, enabled,
              created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(book_id, normalized_word, match_mode) DO UPDATE SET
               id = excluded.id, display_word = excluded.display_word,
               color = excluded.color, enabled = excluded.enabled,
               updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
            params![
                id,
                book_id,
                normalized_word,
                display_word,
                match_mode,
                color,
                enabled as i64,
                created_at,
                timestamp,
                device
            ],
        )?;
        if let Some(existing) = existing.as_ref().filter(|rule| rule.id != id) {
            merge::reconcile_legacy_word_mark_exceptions(
                tx,
                &existing.id,
                &id,
                book_id,
                &normalized_word,
                timestamp,
                &device,
                false,
            )?;
        }
        // Any explicit rule toggle starts a new whole-book marking baseline.
        // The WordMarkUpsert event applies the same reset on peers, so a
        // separate event per exception would only duplicate that state.
        tx.execute(
            "UPDATE word_mark_exceptions
             SET excluded = 0, updated_at = ?2, updated_by_device = ?3
             WHERE rule_id = ?1
               AND (updated_at < ?2 OR (updated_at = ?2 AND updated_by_device < ?3))",
            params![id, timestamp, device],
        )?;
        if !enabled {
            tx.execute(
                "UPDATE lookup_occurrence_marks
                 SET enabled = 0, updated_at = ?3, updated_by_device = ?4
                 WHERE book_id = ?1 AND normalized_word = ?2 AND enabled = 1",
                params![book_id, normalized_word, timestamp, device],
            )?;
        }
        events.push(EventBody::WordMarkUpsert(WordMarkPayload {
            id: id.clone(),
            book_id: book_id.to_string(),
            normalized_word: normalized_word.clone(),
            display_word: display_word.clone(),
            match_mode: match_mode.clone(),
            color: color.clone(),
            enabled,
            created_at,
        }));
        events.extend(
            occurrence_resets
                .into_iter()
                .map(EventBody::LookupOccurrenceMarkSet),
        );
        Ok(WordMarkRule {
            id,
            book_id: book_id.to_string(),
            normalized_word,
            display_word,
            match_mode,
            color,
            enabled,
            created_at,
            updated_at: timestamp,
        })
    })
}

/// Insert the rule only when it has never been seen. In particular, a lookup
/// must not turn a rule back on after the user explicitly disabled it.
#[tauri::command]
pub fn ensure_word_mark_rule(
    book_id: String,
    word: String,
    color: Option<String>,
    match_forms: bool,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<EnsuredWordMarkRule> {
    ensure_word_mark_rule_inner(&book_id, &word, color.as_deref(), match_forms, &db, &sync)
}

#[tauri::command]
pub fn set_word_mark_rule_enabled(
    book_id: String,
    word: String,
    enabled: bool,
    color: Option<String>,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<WordMarkRule> {
    set_word_mark_rule_enabled_inner(&book_id, &word, enabled, color.as_deref(), &db, &sync)
}

/// Compatibility wrapper. Cancellation now persists an enabled=false rule so
/// subsequent lookups do not recreate it.
#[tauri::command]
pub fn remove_word_mark(
    book_id: String,
    word: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    set_word_mark_rule_enabled_inner(&book_id, &word, false, None, &db, &sync)?;
    Ok(())
}

pub(crate) fn query_word_marks(db: &Db, book_id: &str) -> AppResult<Vec<WordMarkRule>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, book_id, normalized_word, display_word, match_mode, color, enabled, created_at, updated_at
         FROM word_mark_rules WHERE book_id = ?1 AND enabled = 1 ORDER BY created_at ASC",
    )?;
    let rules = statement
        .query_map(params![book_id], row_to_rule)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(rules)
}

#[tauri::command]
pub fn list_word_marks(book_id: String, db: State<'_, Db>) -> AppResult<Vec<WordMarkRule>> {
    query_word_marks(&db, &book_id)
}

pub(crate) fn set_word_mark_exception_inner(
    book_id: &str,
    word: &str,
    location: &str,
    excluded: bool,
    match_forms: bool,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<WordMarkException> {
    validate_entity_id(book_id)?;
    let normalized_word = normalize_learning_term(word);
    let rule_id = word_mark_rule_id(book_id, &normalized_word, "exact");
    let id = word_mark_exception_id(&rule_id, location);
    validate_word_mark_exception_fields(&id, &rule_id, book_id, &normalized_word, location)?;
    let timestamp = sync.next_logical_timestamp();
    let device = sync.self_device().to_string();
    let mut created_at = timestamp;
    sync.with_tx(db, timestamp, |tx, events| {
        require_book(tx, book_id)?;
        // The occurrence may be painted by another form's rule, so ask the
        // covering rule rather than this word's own. The row itself stays keyed
        // by the word on the page: that is what the reader matches an exclusion
        // against when it decides whether to paint a given occurrence.
        if find_covering_rule(tx, book_id, &normalized_word, match_forms)?.is_none() {
            return Err(AppError::Other("WORD_MARK_RULE_NOT_ACTIVE".to_string()));
        }
        created_at = tx
            .query_row(
                "SELECT created_at FROM word_mark_exceptions
                 WHERE rule_id = ?1 AND location = ?2",
                params![rule_id, location],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(timestamp);
        tx.execute(
            "INSERT INTO word_mark_exceptions
             (id, rule_id, book_id, normalized_word, location, excluded,
              created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(rule_id, location) DO UPDATE SET
               id=excluded.id, book_id=excluded.book_id,
               normalized_word=excluded.normalized_word,
               excluded=excluded.excluded, updated_at=excluded.updated_at,
               updated_by_device=excluded.updated_by_device",
            params![
                id,
                rule_id,
                book_id,
                normalized_word,
                location,
                excluded as i64,
                created_at,
                timestamp,
                device,
            ],
        )?;
        events.push(EventBody::WordMarkExceptionSet(WordMarkExceptionPayload {
            id: id.clone(),
            rule_id: rule_id.clone(),
            book_id: book_id.to_string(),
            normalized_word: normalized_word.clone(),
            location: location.to_string(),
            excluded,
            created_at,
        }));
        Ok(())
    })?;
    Ok(WordMarkException {
        id,
        rule_id,
        book_id: book_id.to_string(),
        normalized_word,
        location: location.to_string(),
        excluded,
        created_at,
        updated_at: timestamp,
    })
}

#[tauri::command]
pub fn set_word_mark_exception(
    book_id: String,
    word: String,
    location: String,
    excluded: bool,
    match_forms: bool,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<WordMarkException> {
    set_word_mark_exception_inner(
        &book_id,
        &word,
        &location,
        excluded,
        match_forms,
        &db,
        &sync,
    )
}

pub(crate) fn query_word_mark_exceptions(
    db: &Db,
    book_id: &str,
) -> AppResult<Vec<WordMarkException>> {
    validate_entity_id(book_id)?;
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, rule_id, book_id, normalized_word, location, excluded,
                created_at, updated_at
         FROM word_mark_exceptions e
         WHERE e.book_id = ?1 AND e.excluded = 1
         ORDER BY created_at ASC, id ASC",
    )?;
    let candidates = statement
        .query_map(params![book_id], |row| {
            Ok(WordMarkException {
                id: row.get("id")?,
                rule_id: row.get("rule_id")?,
                book_id: row.get("book_id")?,
                normalized_word: row.get("normalized_word")?,
                location: row.get("location")?,
                excluded: row.get::<_, i64>("excluded")? != 0,
                created_at: row.get("created_at")?,
                updated_at: row.get("updated_at")?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    // An exclusion is live while some enabled rule still marks its word. For a
    // form-matched occurrence that rule is another form's, so the row's own
    // `rule_id` names no stored rule — the schema allows exactly this orphan.
    // Forms are always consulted here: with the scope set to exact matching a
    // form-only exclusion is inert anyway, because nothing paints that word.
    let mut covered: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    let mut exceptions = Vec::with_capacity(candidates.len());
    for exception in candidates {
        let live = match covered.get(&exception.normalized_word) {
            Some(value) => *value,
            None => {
                let value =
                    find_covering_rule(&conn, book_id, &exception.normalized_word, true)?.is_some();
                covered.insert(exception.normalized_word.clone(), value);
                value
            }
        };
        if live {
            exceptions.push(exception);
        }
    }
    Ok(exceptions)
}

#[tauri::command]
pub fn list_word_mark_exceptions(
    book_id: String,
    db: State<'_, Db>,
) -> AppResult<Vec<WordMarkException>> {
    query_word_mark_exceptions(&db, &book_id)
}

pub(crate) fn set_lookup_occurrence_mark_inner(
    book_id: &str,
    word: &str,
    location: &str,
    enabled: bool,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<LookupOccurrenceMark> {
    validate_entity_id(book_id)?;
    let normalized_word = normalize_learning_term(word);
    let display_word = word.trim().to_string();
    let id = lookup_occurrence_mark_id(book_id, location);
    validate_lookup_occurrence_mark_fields(
        &id,
        book_id,
        &normalized_word,
        &display_word,
        location,
    )?;
    let timestamp = sync.next_logical_timestamp();
    let device = sync.self_device().to_string();
    let mut created_at = timestamp;
    sync.with_tx(db, timestamp, |tx, events| {
        require_book(tx, book_id)?;
        created_at = tx
            .query_row(
                "SELECT created_at FROM lookup_occurrence_marks
                 WHERE book_id = ?1 AND location = ?2",
                params![book_id, location],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(timestamp);
        tx.execute(
            "INSERT INTO lookup_occurrence_marks
             (id, book_id, normalized_word, display_word, location, enabled,
              created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(book_id, location) DO UPDATE SET
               id=excluded.id, normalized_word=excluded.normalized_word,
               display_word=excluded.display_word, enabled=excluded.enabled,
               updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device",
            params![
                id,
                book_id,
                normalized_word,
                display_word,
                location,
                enabled as i64,
                created_at,
                timestamp,
                device,
            ],
        )?;
        events.push(EventBody::LookupOccurrenceMarkSet(
            LookupOccurrenceMarkPayload {
                id: id.clone(),
                book_id: book_id.to_string(),
                normalized_word: normalized_word.clone(),
                display_word: display_word.clone(),
                location: location.to_string(),
                enabled,
                created_at,
            },
        ));
        Ok(())
    })?;
    let fade = lookup_mark_fade(&db.reader(), book_id, &normalized_word)?;
    Ok(LookupOccurrenceMark {
        id,
        book_id: book_id.to_string(),
        normalized_word,
        display_word,
        location: location.to_string(),
        enabled,
        created_at,
        updated_at: timestamp,
        fade,
    })
}

pub(crate) fn ensure_lookup_occurrence_mark_inner(
    book_id: &str,
    word: &str,
    location: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<LookupOccurrenceMark> {
    validate_entity_id(book_id)?;
    let existing = {
        let conn = db.reader();
        let row = conn
            .query_row(
                "SELECT id, book_id, normalized_word, display_word, location, enabled,
                        created_at, updated_at
                 FROM lookup_occurrence_marks
                 WHERE book_id = ?1 AND location = ?2",
                params![book_id, location],
                |row| {
                    Ok((
                        row.get::<_, String>("id")?,
                        row.get::<_, String>("book_id")?,
                        row.get::<_, String>("normalized_word")?,
                        row.get::<_, String>("display_word")?,
                        row.get::<_, String>("location")?,
                        row.get::<_, i64>("enabled")? != 0,
                        row.get::<_, i64>("created_at")?,
                        row.get::<_, i64>("updated_at")?,
                    ))
                },
            )
            .optional()?;
        match row {
            Some((
                id,
                book_id,
                normalized_word,
                display_word,
                location,
                enabled,
                created_at,
                updated_at,
            )) => {
                let fade = lookup_mark_fade(&conn, &book_id, &normalized_word)?;
                Some(LookupOccurrenceMark {
                    id,
                    book_id,
                    normalized_word,
                    display_word,
                    location,
                    enabled,
                    created_at,
                    updated_at,
                    fade,
                })
            }
            None => None,
        }
    };
    if let Some(existing) = existing {
        return Ok(existing);
    }
    set_lookup_occurrence_mark_inner(book_id, word, location, true, db, sync)
}

/// Creates an automatic mark only when this occurrence has never been seen.
/// A successful lookup must not silently restore a mark the user removed.
#[tauri::command]
pub fn ensure_lookup_occurrence_mark(
    book_id: String,
    word: String,
    location: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<LookupOccurrenceMark> {
    ensure_lookup_occurrence_mark_inner(&book_id, &word, &location, &db, &sync)
}

#[tauri::command]
pub fn set_lookup_occurrence_mark_enabled(
    book_id: String,
    word: String,
    location: String,
    enabled: bool,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<LookupOccurrenceMark> {
    set_lookup_occurrence_mark_inner(&book_id, &word, &location, enabled, &db, &sync)
}

/// Unaided encounters per marked word in one book; see
/// `list_lookup_occurrence_marks_inner`.
pub(crate) const MARKED_WORD_UNAIDED_SQL: &str = "SELECT normalized_word,
        SUM(MAX(encounter_count - encounters_on_lookup_active_screen, 0)) AS unaided
     FROM reading_word_exposures
     WHERE book_id = ?1
       AND normalized_word IN (
           SELECT normalized_word FROM lookup_occurrence_marks
           WHERE book_id = ?1 AND enabled = 1
       )
     GROUP BY normalized_word";

#[tauri::command]
pub fn list_lookup_occurrence_marks(
    book_id: String,
    db: State<'_, Db>,
) -> AppResult<Vec<LookupOccurrenceMark>> {
    validate_entity_id(&book_id)?;
    let conn = db.reader();
    list_lookup_occurrence_marks_inner(&conn, &book_id)
}

pub(crate) fn list_lookup_occurrence_marks_inner(
    conn: &rusqlite::Connection,
    book_id: &str,
) -> AppResult<Vec<LookupOccurrenceMark>> {
    // One pass over this book's exposure rows instead of one query per mark:
    // a book can carry hundreds of marks, and each would otherwise repeat the
    // same per-chapter SUM that `lookup_mark_fade` runs for a single word.
    // Only the marked words are summed: a long novel holds tens of thousands
    // of exposure rows, nearly all for words that carry no mark, and this
    // runs on every book open and every lookup. The `(book_id,
    // normalized_word)` index turns the IN list into one seek per word.
    let mut unaided_by_word: std::collections::HashMap<String, i64> =
        std::collections::HashMap::new();
    {
        let mut exposure_statement = conn.prepare(MARKED_WORD_UNAIDED_SQL)?;
        let mut exposure_rows = exposure_statement.query(params![book_id])?;
        while let Some(row) = exposure_rows.next()? {
            let word: String = row.get("normalized_word")?;
            let unaided: i64 = row.get("unaided")?;
            unaided_by_word.insert(word, unaided);
        }
    }

    let mut statement = conn.prepare(
        "SELECT id, book_id, normalized_word, display_word, location, enabled,
                created_at, updated_at
         FROM lookup_occurrence_marks
         WHERE book_id = ?1 AND enabled = 1
         ORDER BY created_at, id",
    )?;
    let rows = statement
        .query_map(params![book_id], |row| {
            let normalized_word: String = row.get("normalized_word")?;
            let unaided = unaided_by_word.get(&normalized_word).copied().unwrap_or(0);
            let fade = LookupMarkFade::from_unaided_encounters(unaided);
            Ok(LookupOccurrenceMark {
                id: row.get("id")?,
                book_id: row.get("book_id")?,
                normalized_word,
                display_word: row.get("display_word")?,
                location: row.get("location")?,
                enabled: row.get::<_, i64>("enabled")? != 0,
                created_at: row.get("created_at")?,
                updated_at: row.get("updated_at")?,
                fade,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn clear_lookup_marks_for_book_inner(
    book_id: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<()> {
    validate_entity_id(book_id)?;
    let timestamp = sync.next_logical_timestamp();
    let device = sync.self_device().to_string();
    sync.with_tx(db, timestamp, |tx, events| {
        require_book(tx, book_id)?;
        let legacy_disabled_rule_resets = {
            let mut statement = tx.prepare(&format!(
                "SELECT {RULE_COLUMNS} FROM word_mark_rules WHERE book_id = ?1"
            ))?;
            let rows = statement
                .query_map(params![book_id], row_to_rule)?
                .collect::<Result<Vec<_>, _>>()?;
            drop(statement);

            let mut disabled = Vec::new();
            for rule in rows {
                let canonical_id =
                    word_mark_rule_id(book_id, &rule.normalized_word, &rule.match_mode);
                if rule.id == canonical_id {
                    continue;
                }
                tx.execute(
                    "UPDATE word_mark_rules
                     SET id = ?1, updated_at = ?2, updated_by_device = ?3
                     WHERE id = ?4",
                    params![canonical_id, timestamp, device, rule.id],
                )?;
                merge::reconcile_legacy_word_mark_exceptions(
                    tx,
                    &rule.id,
                    &canonical_id,
                    book_id,
                    &rule.normalized_word,
                    timestamp,
                    &device,
                    false,
                )?;
                if !rule.enabled {
                    disabled.push(WordMarkPayload {
                        id: canonical_id,
                        book_id: book_id.to_string(),
                        normalized_word: rule.normalized_word,
                        display_word: rule.display_word,
                        match_mode: rule.match_mode,
                        color: rule.color,
                        enabled: false,
                        created_at: rule.created_at,
                    });
                }
            }
            disabled
        };
        let rules = {
            let mut statement = tx.prepare(
                "SELECT id, normalized_word, display_word, match_mode, color, created_at
                 FROM word_mark_rules WHERE book_id = ?1 AND enabled = 1",
            )?;
            let rows = statement
                .query_map(params![book_id], |row| {
                    Ok(WordMarkPayload {
                        id: row.get("id")?,
                        book_id: book_id.to_string(),
                        normalized_word: row.get("normalized_word")?,
                        display_word: row.get("display_word")?,
                        match_mode: row.get("match_mode")?,
                        color: row.get("color")?,
                        enabled: false,
                        created_at: row.get("created_at")?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let occurrences = {
            let mut statement = tx.prepare(
                "SELECT id, normalized_word, display_word, location, created_at
                 FROM lookup_occurrence_marks WHERE book_id = ?1 AND enabled = 1",
            )?;
            let rows = statement
                .query_map(params![book_id], |row| {
                    Ok(LookupOccurrenceMarkPayload {
                        id: row.get("id")?,
                        book_id: book_id.to_string(),
                        normalized_word: row.get("normalized_word")?,
                        display_word: row.get("display_word")?,
                        location: row.get("location")?,
                        enabled: false,
                        created_at: row.get("created_at")?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let orphan_exception_resets = {
            let mut statement = tx.prepare(
                "SELECT e.id, e.rule_id, e.normalized_word, e.location, e.created_at
                 FROM word_mark_exceptions e
                 WHERE e.book_id = ?1 AND e.excluded = 1
                   AND NOT EXISTS(
                     SELECT 1 FROM word_mark_rules r
                     WHERE r.id = e.rule_id AND r.enabled = 1
                   )",
            )?;
            let rows = statement
                .query_map(params![book_id], |row| {
                    Ok(WordMarkExceptionPayload {
                        id: row.get("id")?,
                        rule_id: row.get("rule_id")?,
                        book_id: book_id.to_string(),
                        normalized_word: row.get("normalized_word")?,
                        location: row.get("location")?,
                        excluded: false,
                        created_at: row.get("created_at")?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        tx.execute(
            "UPDATE word_mark_rules SET enabled = 0, updated_at = ?2, updated_by_device = ?3
             WHERE book_id = ?1 AND enabled = 1",
            params![book_id, timestamp, device],
        )?;
        tx.execute(
            "UPDATE word_mark_exceptions SET excluded = 0, updated_at = ?2, updated_by_device = ?3
             WHERE book_id = ?1",
            params![book_id, timestamp, device],
        )?;
        tx.execute(
            "UPDATE lookup_occurrence_marks SET enabled = 0, updated_at = ?2, updated_by_device = ?3
             WHERE book_id = ?1 AND enabled = 1",
            params![book_id, timestamp, device],
        )?;
        events.extend(
            legacy_disabled_rule_resets
                .into_iter()
                .map(EventBody::WordMarkUpsert),
        );
        events.extend(rules.into_iter().map(EventBody::WordMarkUpsert));
        events.extend(
            occurrences
                .into_iter()
                .map(EventBody::LookupOccurrenceMarkSet),
        );
        // Active parent rules act as reset barriers for their exceptions.
        // Orphaned exceptions have no parent event, so publish their disabled
        // state explicitly to keep a book-wide clear convergent on peers.
        events.extend(
            orphan_exception_resets
                .into_iter()
                .map(EventBody::WordMarkExceptionSet),
        );
        Ok(())
    })
}

#[tauri::command]
pub fn clear_lookup_marks_for_book(
    book_id: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    clear_lookup_marks_for_book_inner(&book_id, &db, &sync)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db, SyncWriter) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = SyncWriter::new("dev-A".into());
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, status, progress,
                  created_at, updated_at, updated_by_device)
                 VALUES ('book', 'Book', 'Author', 'books/book.epub', 'epub',
                         'unread', 0, 1, 1, 'dev-A')",
                [],
            )
            .unwrap();
        }
        (dir, db, sync)
    }

    #[test]
    fn exact_word_normalization_is_case_insensitive() {
        assert_eq!(normalize_learning_term("Running"), "running");
        assert_ne!(
            normalize_learning_term("run"),
            normalize_learning_term("running")
        );
        assert_eq!(
            word_mark_rule_id("book", "running", "exact"),
            word_mark_rule_id("book", &normalize_learning_term("Running"), "exact")
        );
    }

    #[test]
    fn rapid_rule_toggles_keep_the_second_action_newer() {
        let (_dir, db, sync) = setup();

        let enabled =
            set_word_mark_rule_enabled_inner("book", "Running", true, Some("lookup"), &db, &sync)
                .unwrap();
        let disabled =
            set_word_mark_rule_enabled_inner("book", "Running", false, None, &db, &sync).unwrap();

        assert!(enabled.enabled);
        assert!(!disabled.enabled);
        assert!(disabled.updated_at > enabled.updated_at);
    }

    #[test]
    fn canonicalizing_a_legacy_rule_preserves_its_canonical_orphan_exception() {
        let (_dir, db, sync) = setup();
        let rule =
            set_word_mark_rule_enabled_inner("book", "Running", true, Some("lookup"), &db, &sync)
                .unwrap();
        let exception = set_word_mark_exception_inner(
            "book",
            "Running",
            "textloc:v2:10:17",
            true,
            false,
            &db,
            &sync,
        )
        .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE word_mark_rules SET id = 'legacy-random-id' WHERE id = ?1",
                params![rule.id],
            )
            .unwrap();
        }
        sync.set_should_queue(true);

        let canonical =
            ensure_word_mark_rule_inner("book", "Running", Some("lookup"), false, &db, &sync)
                .unwrap();

        let conn = db.reader();
        let stored: (String, String, i64) = conn
            .query_row(
                "SELECT id, rule_id, excluded FROM word_mark_exceptions WHERE location = ?1",
                params![exception.location],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            stored.0,
            word_mark_exception_id(&canonical.rule.id, &exception.location)
        );
        assert_eq!(stored.1, canonical.rule.id);
        assert_eq!(stored.2, 1, "identity repair must retain the exclusion");
        let pending: i64 = conn
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            pending, 2,
            "the rule and preserved exception must both publish"
        );
    }

    #[test]
    fn rapid_exception_toggles_keep_the_second_action_newer() {
        let (_dir, db, sync) = setup();
        set_word_mark_rule_enabled_inner("book", "Running", true, Some("lookup"), &db, &sync)
            .unwrap();

        let excluded = set_word_mark_exception_inner(
            "book",
            "Running",
            "epubcfi(/6/4!)",
            true,
            false,
            &db,
            &sync,
        )
        .unwrap();
        let restored = set_word_mark_exception_inner(
            "book",
            "Running",
            "epubcfi(/6/4!)",
            false,
            false,
            &db,
            &sync,
        )
        .unwrap();

        assert!(excluded.excluded);
        assert!(!restored.excluded);
        assert!(restored.updated_at > excluded.updated_at);
        assert_eq!(restored.created_at, excluded.created_at);
    }

    #[test]
    fn lookup_occurrence_ensure_preserves_an_explicit_removal() {
        let (_dir, db, sync) = setup();
        let first =
            ensure_lookup_occurrence_mark_inner("book", "Running", "textloc:v2:10:17", &db, &sync)
                .unwrap();

        let unchanged =
            ensure_lookup_occurrence_mark_inner("book", "Running", "textloc:v2:10:17", &db, &sync)
                .unwrap();
        assert_eq!(unchanged.id, first.id);
        assert_eq!(unchanged.created_at, first.created_at);
        assert_eq!(unchanged.updated_at, first.updated_at);

        let disabled = set_lookup_occurrence_mark_inner(
            "book",
            "Running",
            "textloc:v2:10:17",
            false,
            &db,
            &sync,
        )
        .unwrap();
        assert!(!disabled.enabled);
        assert!(disabled.updated_at > first.updated_at);
        assert_eq!(disabled.created_at, first.created_at);

        let still_disabled =
            ensure_lookup_occurrence_mark_inner("book", "Running", "textloc:v2:10:17", &db, &sync)
                .unwrap();
        assert!(!still_disabled.enabled);
        assert_eq!(still_disabled.updated_at, disabled.updated_at);
        assert_eq!(still_disabled.id, first.id);
        assert_eq!(still_disabled.created_at, first.created_at);
    }

    #[test]
    fn clear_lookup_marks_disables_rules_occurrences_and_exceptions() {
        let (_dir, db, sync) = setup();
        set_word_mark_rule_enabled_inner("book", "Running", true, Some("lookup"), &db, &sync)
            .unwrap();
        set_word_mark_exception_inner(
            "book",
            "Running",
            "textloc:v2:10:17",
            true,
            false,
            &db,
            &sync,
        )
        .unwrap();
        set_lookup_occurrence_mark_inner("book", "Elsewhere", "textloc:v2:30:39", true, &db, &sync)
            .unwrap();
        sync.set_should_queue(true);
        clear_lookup_marks_for_book_inner("book", &db, &sync).unwrap();

        let conn = db.reader();
        for (table, predicate) in [
            ("word_mark_rules", "enabled = 1"),
            ("word_mark_exceptions", "excluded = 1"),
            ("lookup_occurrence_marks", "enabled = 1"),
        ] {
            let count: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE book_id = 'book' AND {predicate}"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 0, "{table} should have no active lookup marks");
        }
        let pending_events: i64 = conn
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(pending_events, 2);
    }

    #[test]
    fn removing_a_whole_book_rule_also_clears_same_term_occurrences() {
        let (_dir, db, sync) = setup();
        set_lookup_occurrence_mark_inner("book", "Running", "textloc:v2:10:17", true, &db, &sync)
            .unwrap();
        set_word_mark_rule_enabled_inner("book", "Running", true, Some("lookup"), &db, &sync)
            .unwrap();

        set_word_mark_rule_enabled_inner("book", "Running", false, None, &db, &sync).unwrap();

        let conn = db.reader();
        let active_occurrences: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM lookup_occurrence_marks
                 WHERE book_id = 'book' AND normalized_word = 'running' AND enabled = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active_occurrences, 0);
    }

    fn store_forms(db: &Db, word: &str, forms: &[&str]) {
        let forms = normalized_forms(word, forms.iter().map(|form| form.to_string()).collect());
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO word_forms(normalized_word, forms, source, updated_at)
             VALUES (?1, ?2, 'model', 1)",
            params![
                normalize_learning_term(word),
                serde_json::to_string(&forms).unwrap()
            ],
        )
        .unwrap();
    }

    #[test]
    fn covering_rule_matches_the_exact_word_whatever_the_scope() {
        let (_dir, db, sync) = setup();
        let rule =
            set_word_mark_rule_enabled_inner("book", "Engage", true, Some("lookup"), &db, &sync)
                .unwrap();

        {
            let conn = db.reader();
            for match_forms in [false, true] {
                let covering = find_covering_rule(&conn, "book", "engage", match_forms)
                    .unwrap()
                    .expect("the word's own rule always covers it");
                assert_eq!(covering.id, rule.id);
            }
        }
        set_word_mark_rule_enabled_inner("book", "Engage", false, None, &db, &sync).unwrap();
        assert!(
            find_covering_rule(&db.reader(), "book", "engage", true)
                .unwrap()
                .is_none(),
            "a disabled rule marks nothing, so it covers nothing"
        );
    }

    #[test]
    fn covering_rule_matches_a_form_only_when_form_matching_is_on() {
        let (_dir, db, sync) = setup();
        let rule =
            set_word_mark_rule_enabled_inner("book", "Engage", true, Some("lookup"), &db, &sync)
                .unwrap();
        store_forms(&db, "engage", &["Engaging", "engaged", "engages"]);

        let conn = db.reader();
        let covering = find_covering_rule(&conn, "book", "engaging", true)
            .unwrap()
            .expect("a stored form is covered by its word's rule");
        assert_eq!(covering.id, rule.id);
        assert_eq!(covering.normalized_word, "engage");
        assert!(
            find_covering_rule(&conn, "book", "engaging", false)
                .unwrap()
                .is_none(),
            "with form matching off nothing but the exact word may match"
        );
        assert!(find_covering_rule(&conn, "book", "engineer", true)
            .unwrap()
            .is_none());
    }

    #[test]
    fn ensuring_a_rule_for_a_known_form_reuses_the_covering_rule() {
        let (_dir, db, sync) = setup();
        let first = ensure_word_mark_rule_inner("book", "engage", Some("lookup"), true, &db, &sync)
            .unwrap();
        assert!(first.changed);
        store_forms(&db, "engage", &["engaging", "engaged"]);

        let again =
            ensure_word_mark_rule_inner("book", "Engaging", Some("lookup"), true, &db, &sync)
                .unwrap();
        assert!(!again.changed, "a covered form must not write anything");
        assert_eq!(again.rule.id, first.rule.id);
        assert_eq!(again.rule.normalized_word, "engage");

        let rules: i64 = db
            .reader()
            .query_row(
                "SELECT COUNT(*) FROM word_mark_rules WHERE book_id = 'book'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rules, 1, "one word, one rule");

        // With form matching off the same lookup is a genuinely new rule.
        let separate =
            ensure_word_mark_rule_inner("book", "Engaging", Some("lookup"), false, &db, &sync)
                .unwrap();
        assert!(separate.changed);
        assert_eq!(separate.rule.normalized_word, "engaging");
    }

    #[test]
    fn excluding_one_occurrence_of_a_form_records_against_the_covering_rule() {
        let (_dir, db, sync) = setup();
        set_word_mark_rule_enabled_inner("book", "engage", true, Some("lookup"), &db, &sync)
            .unwrap();
        store_forms(&db, "engage", &["engaging"]);

        assert!(
            set_word_mark_exception_inner(
                "book",
                "Engaging",
                "textloc:v2:10:18",
                true,
                false,
                &db,
                &sync,
            )
            .is_err(),
            "with form matching off no rule marks this word"
        );

        let exception = set_word_mark_exception_inner(
            "book",
            "Engaging",
            "textloc:v2:10:18",
            true,
            true,
            &db,
            &sync,
        )
        .unwrap();
        // The row stays keyed by the word on the page: that is what the reader
        // compares an occurrence against before painting it.
        assert_eq!(exception.normalized_word, "engaging");
        assert!(exception.excluded);

        let listed = query_word_mark_exceptions(&db, "book").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, exception.id);

        set_word_mark_rule_enabled_inner("book", "engage", false, None, &db, &sync).unwrap();
        assert!(
            query_word_mark_exceptions(&db, "book").unwrap().is_empty(),
            "no rule marks the word any more, so the exclusion is not live"
        );
    }

    /// Inserts one `reading_word_exposures` row for a single chapter. Tests
    /// that need multiple chapters call this more than once with distinct
    /// `chapter` labels — `lookup_mark_fade` sums across all of them.
    fn insert_exposure(
        db: &Db,
        book_id: &str,
        chapter: &str,
        word: &str,
        encounter_count: i64,
        encounters_on_lookup_active_screen: i64,
    ) {
        let normalized_word = normalize_learning_term(word);
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO reading_word_exposures
             (id, book_id, chapter, normalized_word, encounter_count,
              encounters_on_lookup_active_screen, first_seen_at, last_seen_at,
              created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 1, 1, 1)",
            params![
                format!("{book_id}:{chapter}:{normalized_word}"),
                book_id,
                chapter,
                normalized_word,
                encounter_count,
                encounters_on_lookup_active_screen,
            ],
        )
        .unwrap();
    }

    #[test]
    fn listing_occurrence_marks_sums_only_the_marked_words() {
        let (_dir, db, sync) = setup();
        ensure_lookup_occurrence_mark_inner("book", "Running", "textloc:v2:10:17", &db, &sync)
            .unwrap();
        ensure_lookup_occurrence_mark_inner("book", "Quiet", "textloc:v2:40:45", &db, &sync)
            .unwrap();
        ensure_lookup_occurrence_mark_inner("book", "Removed", "textloc:v2:90:97", &db, &sync)
            .unwrap();
        set_lookup_occurrence_mark_inner("book", "Removed", "textloc:v2:90:97", false, &db, &sync)
            .unwrap();
        insert_exposure(&db, "book", "ch1", "Running", 2, 0);
        insert_exposure(&db, "book", "ch2", "Running", 3, 0);
        insert_exposure(&db, "book", "ch1", "Quiet", 4, 1);
        insert_exposure(&db, "book", "ch1", "Removed", 9, 0);
        for word in ["the", "and", "of"] {
            insert_exposure(&db, "book", "ch1", word, 500, 0);
        }

        let marks = list_lookup_occurrence_marks_inner(&db.reader(), "book").unwrap();
        let by_word: Vec<(&str, LookupMarkFade)> = marks
            .iter()
            .map(|mark| (mark.normalized_word.as_str(), mark.fade))
            .collect();
        assert_eq!(
            by_word,
            vec![
                ("running", LookupMarkFade::Gone),
                ("quiet", LookupMarkFade::Faded)
            ],
            "disabled marks stay out, and each fade matches its word's own exposures"
        );
        for mark in &marks {
            assert_eq!(
                lookup_mark_fade(&db.reader(), "book", &mark.normalized_word).unwrap(),
                mark.fade,
                "the batched sum agrees with the single-word query for {}",
                mark.normalized_word
            );
        }

        let plan: Vec<String> = {
            let conn = db.reader();
            let mut statement = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {MARKED_WORD_UNAIDED_SQL}"))
                .unwrap();
            statement
                .query_map(params!["book"], |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert!(
            plan.iter().any(|step| step.contains("reading_word_exposures")
                && step.contains("normalized_word=?")),
            "exposures are read by (book_id, normalized_word) seeks, not a book-wide scan: {plan:?}"
        );
    }

    #[test]
    fn lookup_mark_fade_is_full_at_zero_or_one_unaided_encounter() {
        let (_dir, db, _sync) = setup();
        // Every `db.reader()` here is a temporary on purpose: it guards the
        // same mutex `insert_exposure` takes, so binding one to a `let` and
        // then inserting deadlocks the test against itself.
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Full,
            "no exposure rows at all means zero unaided encounters"
        );

        insert_exposure(&db, "book", "ch1", "Running", 1, 0);
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Full
        );
    }

    #[test]
    fn lookup_mark_fade_is_faded_at_two_or_three_unaided_encounters() {
        let (_dir, db, _sync) = setup();
        insert_exposure(&db, "book", "ch1", "Running", 2, 0);
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Faded,
            "two unaided encounters"
        );

        // A second chapter pushes the total to three, still summed across
        // chapters rather than reset per chapter.
        insert_exposure(&db, "book", "ch2", "Running", 1, 0);
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Faded,
            "three unaided encounters, summed across chapters"
        );
    }

    #[test]
    fn lookup_mark_fade_is_gone_at_four_or_more_unaided_encounters() {
        let (_dir, db, _sync) = setup();
        insert_exposure(&db, "book", "ch1", "Running", 4, 0);
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Gone
        );
    }

    #[test]
    fn lookup_mark_fade_stays_full_when_every_encounter_was_lookup_active() {
        let (_dir, db, _sync) = setup();
        // Ten total encounters, but every one of them happened with the
        // lookup panel open — none was the reader meeting the word unaided,
        // so the mark must not fade at all.
        insert_exposure(&db, "book", "ch1", "Running", 10, 10);
        assert_eq!(
            lookup_mark_fade(&db.reader(), "book", "running").unwrap(),
            LookupMarkFade::Full
        );
    }

    #[test]
    fn word_forms_are_normalized_deduplicated_and_exclude_the_source_word() {
        assert_eq!(
            normalized_forms(
                "Run",
                vec![
                    " Running ".to_string(),
                    "runs".to_string(),
                    "RUNS".to_string(),
                    "run".to_string(),
                    "".to_string(),
                ],
            ),
            vec!["running".to_string(), "runs".to_string()],
        );
    }
}
