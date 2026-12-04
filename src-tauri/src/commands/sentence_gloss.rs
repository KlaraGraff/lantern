//! English-book sentence translations (中英参杂, step three): for the few
//! sentences well past the reader's level, a line of Chinese drawn above the
//! sentence. The English stays; the translation is a crutch for the sentence
//! that would otherwise stall the page.
//!
//! Same pipeline as word pregloss (`commands::pregloss`): one chapter at a
//! time, the same chunks, one call per chunk, cached on this device by the
//! chunk's content hash. What differs is that the model never quotes text
//! back. The chunk is split into numbered sentences here, the model answers
//! with numbers, and the sentence text is taken from our own split — so a
//! translation cannot land on a sentence the model made up.
//!
//! The model rates each sentence's level; which ones get drawn is decided
//! locally against a threshold that starts one CEFR step above the reader's
//! declared level and moves with "这句我懂" (up) and translating an
//! unglossed sentence (down). Feedback rides the synced `pregloss_feedback`
//! table under the sense `sentence`, keyed by a hash of the sentence.

use std::collections::{HashMap, HashSet};
use std::future::Future;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime, State};

use crate::ai::grounding::extract::SectionText;
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss::{
    chunk_section, chunks_in_window, mostly_latin, PreglossChunk, CHUNK_TOKEN_BUDGET,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::events::{EventBody, PreglossFeedbackPayload};
use crate::sync::validation::validate_pregloss_feedback_fields;
use crate::sync::writer::SyncWriter;

/// Auto-analysis job id and `ai_usage_records.feature` tag. Ships off.
pub const JOB_ID: &str = "sentence_gloss";
/// Bump whenever the prompt or the item schema changes.
pub const PROMPT_VERSION: i64 = 1;
/// The `pregloss_feedback.sense` sentence verdicts are stored under.
pub const FEEDBACK_SENSE: &str = "sentence";
const MAX_OUTPUT_TOKENS: u32 = 4_000;
const MAX_TRANSLATION_CHARS: usize = 300;
/// How far one "这句我懂" (up) or one translated unglossed sentence (down)
/// moves the threshold, in CEFR steps: three taps make a whole level.
const THRESHOLD_STEP: f64 = 0.34;
const MIN_THRESHOLD: f64 = 2.0;
const MAX_THRESHOLD: f64 = 6.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SentenceReason {
    /// Long or tangled structure: embedding, inversion, ellipsis.
    Syntax,
    /// Several idioms or figurative phrases at once.
    Idiom,
    /// An allusion or cultural background the words alone do not give.
    Background,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SentenceItem {
    /// The sentence exactly as it is in the chunk (from our own split).
    pub sentence: String,
    /// CEFR level needed to follow it unaided: B2, C1 or C2.
    pub level: String,
    pub reason: SentenceReason,
    /// The whole sentence in Simplified Chinese.
    pub translation: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleSentenceGloss {
    /// Stable id of the sentence: what "这句我懂" is remembered under.
    pub key: String,
    pub sentence: String,
    pub translation: String,
    pub level: String,
    pub reason: SentenceReason,
    /// Where the chunk this came from starts in the section (text books).
    pub chunk_char_start: Option<i64>,
}

const ABBREVIATIONS: &[&str] = &[
    "mr", "mrs", "ms", "dr", "st", "jr", "sr", "prof", "mt", "capt", "col", "gen", "lt", "rev",
    "hon", "sgt", "messrs", "mme", "vs", "etc", "no", "vol", "fig", "ch", "esq", "co", "inc",
    "ltd", "i.e", "e.g", "viz", "cf",
];

fn is_closing(ch: char) -> bool {
    matches!(ch, '"' | '\'' | '”' | '’' | ')' | ']' | '»' | '_')
}

fn is_opening(ch: char) -> bool {
    matches!(ch, '"' | '\'' | '“' | '‘' | '(' | '[' | '«' | '_')
}

/// Whether the word that ends right before a period is an abbreviation or an
/// initial ("Mr.", "J. R."), which does not end a sentence.
fn abbreviation_before(text: &str) -> bool {
    let word: String = text
        .chars()
        .rev()
        .take_while(|ch| ch.is_alphabetic() || *ch == '.')
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let word = word.trim_start_matches('.');
    if word.chars().count() == 1 && word.chars().all(char::is_uppercase) {
        return true;
    }
    ABBREVIATIONS.contains(&word.to_lowercase().as_str())
}

/// Splits a chunk into sentences, each an exact substring of the chunk.
/// Paragraph breaks (the blank lines `chunk_section` joins blocks with)
/// always end a sentence. A sentence ends at `.`/`!`/`?`/`…`, plus any
/// closing quotes or brackets, when whitespace and then a capital, a digit
/// or an opening quote follow; a period after an abbreviation or an initial
/// does not end one. Good enough for prose; a wrong cut only makes a unit a
/// little longer or shorter, never a unit that is not in the text.
pub fn split_sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for paragraph in text.split("\n\n") {
        let chars: Vec<(usize, char)> = paragraph.char_indices().collect();
        let mut start = 0usize;
        let mut index = 0usize;
        while index < chars.len() {
            let (at, ch) = chars[index];
            if matches!(ch, '.' | '!' | '?' | '…') {
                let mut end = index + 1;
                while end < chars.len()
                    && (matches!(chars[end].1, '.' | '!' | '?' | '…') || is_closing(chars[end].1))
                {
                    end += 1;
                }
                let mut next = end;
                while next < chars.len() && chars[next].1.is_whitespace() {
                    next += 1;
                }
                let spaced = next > end;
                let starts_new = next < chars.len()
                    && (chars[next].1.is_uppercase()
                        || chars[next].1.is_ascii_digit()
                        || is_opening(chars[next].1));
                let abbreviated = ch == '.' && abbreviation_before(&paragraph[start..at]);
                if spaced && starts_new && !abbreviated {
                    let cut = chars
                        .get(end)
                        .map(|(byte, _)| *byte)
                        .unwrap_or(paragraph.len());
                    let sentence = paragraph[start..cut].trim();
                    if !sentence.is_empty() {
                        out.push(sentence.to_string());
                    }
                    start = chars[next].0;
                    index = next;
                    continue;
                }
                index = end;
                continue;
            }
            index += 1;
        }
        let rest = paragraph[start..].trim();
        if !rest.is_empty() {
            out.push(rest.to_string());
        }
    }
    out
}

/// What a sentence is remembered under: its words, case- and
/// whitespace-insensitive, hashed. The same sentence in two books is one
/// verdict, like a word.
pub fn sentence_key(sentence: &str) -> String {
    let normal = sentence
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let digest = Sha256::digest(normal.as_bytes());
    digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn prompt(sentences: &[String]) -> Vec<ChatMessage> {
    let numbered = sentences
        .iter()
        .enumerate()
        .map(|(index, sentence)| format!("[{}] {}", index + 1, sentence))
        .collect::<Vec<_>>()
        .join("\n");
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: "You help a Chinese adult read an English book. The user message is a \
                passage split into numbered sentences. Pick only the sentences that a reader \
                who knows most of the words would still struggle to follow: tangled syntax \
                (long embedded clauses, inversion, ellipsis), several idioms or figures of \
                speech at once, or an allusion or cultural background the words do not \
                explain. Skip short and plain sentences, and sentences that are hard only \
                because of one rare word. Respond with only a JSON object, no prose, no \
                markdown fences: {\"items\": [{\"n\": <the sentence number>, \"level\": <CEFR \
                level needed to follow it unaided: \"B2\", \"C1\" or \"C2\">, \"reason\": \
                \"syntax\" | \"idiom\" | \"background\", \"translation\": <a natural, faithful \
                Simplified Chinese translation of the whole sentence>}]}. An empty list is a \
                fine answer."
                .to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: numbered,
        },
    ]
}

fn strip_code_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(after_open) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let after_open = after_open
        .strip_prefix("json")
        .unwrap_or(after_open)
        .trim_start_matches(['\n', '\r']);
    after_open.strip_suffix("```").unwrap_or(after_open).trim()
}

#[derive(Deserialize)]
struct RawItem {
    #[serde(default)]
    n: Option<serde_json::Value>,
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    translation: Option<String>,
}

#[derive(Deserialize)]
struct RawEnvelope {
    #[serde(default)]
    items: Vec<RawItem>,
}

fn parse_reason(value: &str) -> Option<SentenceReason> {
    match value.trim() {
        "syntax" => Some(SentenceReason::Syntax),
        "idiom" => Some(SentenceReason::Idiom),
        "background" => Some(SentenceReason::Background),
        _ => None,
    }
}

fn level_step(level: &str) -> Option<f64> {
    match level.trim().to_ascii_uppercase().as_str() {
        "A1" => Some(1.0),
        "A2" => Some(2.0),
        "B1" => Some(3.0),
        "B2" => Some(4.0),
        "C1" => Some(5.0),
        "C2" => Some(6.0),
        _ => None,
    }
}

fn has_han(text: &str) -> bool {
    text.chars()
        .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch))
}

/// Parses one chunk's answer. A bad item is dropped, never the whole answer:
/// a number outside the list, a level below B2 (not a hard sentence), an
/// unknown reason, or a translation that is empty, not Chinese, or far
/// longer than any sentence needs. A repeated number keeps the first.
pub fn parse_items(response: &str, sentences: &[String]) -> Vec<SentenceItem> {
    let Ok(envelope) = serde_json::from_str::<RawEnvelope>(strip_code_fence(response)) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    envelope
        .items
        .into_iter()
        .filter_map(|raw| {
            let n = match raw.n? {
                serde_json::Value::Number(number) => number.as_u64()?,
                serde_json::Value::String(text) => text.trim().parse().ok()?,
                _ => return None,
            };
            let sentence = sentences.get((n as usize).checked_sub(1)?)?;
            let level = raw.level?.trim().to_ascii_uppercase();
            if level_step(&level)? < 4.0 {
                return None;
            }
            let translation = raw
                .translation?
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if translation.is_empty()
                || translation.chars().count() > MAX_TRANSLATION_CHARS
                || !has_han(&translation)
            {
                return None;
            }
            let item = SentenceItem {
                sentence: sentence.clone(),
                level,
                reason: parse_reason(raw.reason.as_deref()?)?,
                translation,
            };
            seen.insert(n).then_some(item)
        })
        .collect()
}

fn cached(
    conn: &Connection,
    book_id: &str,
    section_index: i64,
    hash: &str,
) -> AppResult<Option<Vec<SentenceItem>>> {
    let json: Option<String> = conn
        .query_row(
            "SELECT items_json FROM sentence_gloss_cache
             WHERE book_id = ?1 AND section_index = ?2 AND chunk_hash = ?3 AND prompt_version = ?4",
            params![book_id, section_index, hash, PROMPT_VERSION],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json.and_then(|json| serde_json::from_str(&json).ok()))
}

fn store(
    conn: &Connection,
    book_id: &str,
    section_index: i64,
    chunk: &PreglossChunk,
    items: &[SentenceItem],
) -> AppResult<()> {
    let json = serde_json::to_string(items).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO sentence_gloss_cache
           (book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(book_id, section_index, chunk_hash, prompt_version)
         DO UPDATE SET items_json = ?6, chunk_char_start = ?5, created_at = ?7",
        params![
            book_id,
            section_index,
            chunk.hash,
            PROMPT_VERSION,
            chunk.char_start,
            json,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    Ok(())
}

/// Calls `complete` for every chunk not cached yet and caches what comes
/// back. A failed call is not cached, so a network hiccup is retried on the
/// next open. A successful answer is cached even when it picked nothing: a
/// chapter of plain sentences is a real answer, and asking again would
/// spend the same tokens for the same nothing.
pub async fn ensure_chunks<F, Fut>(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
    mut complete: F,
) -> AppResult<()>
where
    F: FnMut(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    for chunk in chunks {
        let hit = {
            let conn = db.reader();
            cached(&conn, book_id, section_index, &chunk.hash)?
        };
        if hit.is_some() {
            continue;
        }
        let sentences = split_sentences(&chunk.text);
        if sentences.is_empty() {
            continue;
        }
        match complete(prompt(&sentences)).await {
            Ok(text) => {
                let items = parse_items(&text, &sentences);
                let conn = db
                    .conn
                    .lock()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                store(&conn, book_id, section_index, chunk, &items)?;
            }
            Err(error) => {
                log::warn!(
                    "sentence_gloss: chunk call failed for {book_id}#{section_index}: {error}"
                );
            }
        }
    }
    Ok(())
}

/// The threshold a sentence's level must pass to be drawn: one step above
/// the declared level, with every sentence verdict replayed on top, oldest
/// first. Like the word estimate it is not stored, so two devices with the
/// same verdicts agree.
pub fn load_threshold(conn: &Connection) -> AppResult<f64> {
    let declared = crate::commands::pregloss_select::declared_level(conn);
    let mut threshold = level_step(&declared).unwrap_or(3.0) + 1.0;
    let mut statement = conn.prepare(
        "SELECT known FROM pregloss_feedback WHERE sense = ?1
         ORDER BY updated_at, updated_by_device, lemma",
    )?;
    let rows = statement.query_map(params![FEEDBACK_SENSE], |row| row.get::<_, i64>(0))?;
    for row in rows {
        let step = if row? != 0 {
            THRESHOLD_STEP
        } else {
            -THRESHOLD_STEP
        };
        threshold = (threshold + step).clamp(MIN_THRESHOLD, MAX_THRESHOLD);
    }
    Ok(threshold)
}

fn verdicts(conn: &Connection) -> AppResult<HashMap<String, bool>> {
    let mut statement =
        conn.prepare("SELECT lemma, known FROM pregloss_feedback WHERE sense = ?1")?;
    let rows = statement.query_map(params![FEEDBACK_SENSE], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Which cached sentences to draw: above the threshold, unless the reader
/// said they understood that sentence (never drawn again) or translated it
/// themselves (always drawn).
pub fn select(
    items: impl IntoIterator<Item = (Option<i64>, SentenceItem)>,
    threshold: f64,
    verdicts: &HashMap<String, bool>,
) -> Vec<VisibleSentenceGloss> {
    items
        .into_iter()
        .filter_map(|(chunk_char_start, item)| {
            let key = sentence_key(&item.sentence);
            let show = match verdicts.get(&key) {
                Some(known) => !known,
                None => level_step(&item.level).is_some_and(|step| step > threshold),
            };
            show.then_some(VisibleSentenceGloss {
                key,
                sentence: item.sentence,
                translation: item.translation,
                level: item.level,
                reason: item.reason,
                chunk_char_start,
            })
        })
        .collect()
}

fn visible_for(db: &Db, book_id: &str, section_index: i64) -> AppResult<Vec<VisibleSentenceGloss>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT chunk_char_start, items_json FROM sentence_gloss_cache
         WHERE book_id = ?1 AND section_index = ?2 AND prompt_version = ?3
         ORDER BY chunk_char_start",
    )?;
    let rows = statement.query_map(params![book_id, section_index, PROMPT_VERSION], |row| {
        Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut items = Vec::new();
    for row in rows {
        let (start, json) = row?;
        let parsed: Vec<SentenceItem> = serde_json::from_str(&json).unwrap_or_default();
        items.extend(parsed.into_iter().map(|item| (start, item)));
    }
    Ok(select(items, load_threshold(&conn)?, &verdicts(&conn)?))
}

/// The sentence translations to draw for one section, from the local cache
/// only — never calls a model.
#[tauri::command]
pub fn sentence_gloss_visible(
    book_id: String,
    section_index: i64,
    db: State<'_, Db>,
) -> AppResult<Vec<VisibleSentenceGloss>> {
    visible_for(&db, &book_id, section_index)
}

/// Generates and caches whatever one section is missing, then returns what
/// to draw. Refuses to spend anything unless the job is switched on.
/// `from_char`/`to_char` narrow a long text-book section, as for pregloss.
#[tauri::command]
pub async fn sentence_gloss_section<R: Runtime>(
    app: AppHandle<R>,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    book_id: String,
    section_index: i64,
    from_char: Option<i64>,
    to_char: Option<i64>,
) -> AppResult<Vec<VisibleSentenceGloss>> {
    {
        let conn = db.reader();
        if !crate::commands::auto_analysis::is_enabled(&conn, JOB_ID) {
            return Err(AppError::Other("SENTENCE_GLOSS_DISABLED".to_string()));
        }
    }
    let source = match resolve_readable_source(&db, &book_id)? {
        BookSource::Ready(source) => source,
        _ => return visible_for(&db, &book_id, section_index),
    };
    let sections: Vec<SectionText> = extract_source_text(&db, &book_id, &source)?;
    let Some(section) = sections
        .iter()
        .find(|section| section.section_index == section_index)
    else {
        return visible_for(&db, &book_id, section_index);
    };
    let chunks = chunks_in_window(
        chunk_section(&section.blocks, CHUNK_TOKEN_BUDGET),
        from_char,
        to_char,
    );
    if !mostly_latin(&chunks) {
        return visible_for(&db, &book_id, section_index);
    }
    let db_ref: &Db = &db;
    let secrets_ref: &Secrets = &secrets;
    ensure_chunks(db_ref, &book_id, section_index, &chunks, |messages| {
        let app = app.clone();
        async move {
            crate::ai::router::complete_with_failover_cached(
                &app,
                db_ref,
                secrets_ref,
                &messages,
                Some(MAX_OUTPUT_TOKENS),
                crate::ai::router::AiRequestPurpose::BackgroundUtility,
                crate::ai::router::AiRetryMode::Automatic,
                None,
                None,
                "sentence_gloss",
                // Must stay exactly `JOB_ID`: the auto-analysis console
                // totals spend by this tag.
                JOB_ID,
                true,
                None,
            )
            .await
            .map(|completion| completion.text)
        }
    })
    .await?;
    visible_for(db_ref, &book_id, section_index)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentenceFeedbackInput {
    pub sentence: String,
    /// The drawn sentence's level; absent for a sentence nothing drew.
    pub level: Option<String>,
    pub known: bool,
    /// "know_button" (这句我懂) or "lookup" (translated it by hand).
    pub source: String,
    pub book_id: Option<String>,
}

fn record_feedback(db: &Db, sync: &SyncWriter, input: &SentenceFeedbackInput) -> AppResult<()> {
    if input.sentence.trim().is_empty() {
        return Err(AppError::Other("SENTENCE_GLOSS_EMPTY".to_string()));
    }
    let payload = PreglossFeedbackPayload {
        lemma: sentence_key(&input.sentence),
        sense: FEEDBACK_SENSE.to_string(),
        known: input.known,
        source: input.source.clone(),
        difficulty: input.level.as_deref().and_then(level_step).unwrap_or(0.0),
    };
    validate_pregloss_feedback_fields(
        &payload.lemma,
        &payload.sense,
        &payload.source,
        Some(payload.difficulty),
    )?;
    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, timestamp, events| {
        tx.execute(
            "INSERT INTO pregloss_feedback
             (lemma, sense, known, source, book_id, difficulty, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(lemma, sense) DO UPDATE SET
               known = excluded.known, source = excluded.source, book_id = excluded.book_id,
               difficulty = excluded.difficulty, updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
            params![
                payload.lemma,
                payload.sense,
                payload.known as i64,
                payload.source,
                input.book_id,
                payload.difficulty,
                timestamp,
                device
            ],
        )?;
        events.push(EventBody::PreglossFeedbackSet(payload.clone()));
        Ok(())
    })
}

/// "这句我懂" on a sentence translation, or a hand translation of a sentence
/// nothing translated. Pins that sentence for every book on every device and
/// moves the threshold. Never touches the declared level.
#[tauri::command]
pub fn sentence_gloss_feedback(
    input: SentenceFeedbackInput,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    record_feedback(&db, &sync, &input)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::grounding::extract::BlockText;
    use std::cell::Cell;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('book1', 'Test Book', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        drop(conn);
        (dir, db)
    }

    fn item(sentence: &str, level: &str) -> SentenceItem {
        SentenceItem {
            sentence: sentence.to_string(),
            level: level.to_string(),
            reason: SentenceReason::Syntax,
            translation: "译文".to_string(),
        }
    }

    #[test]
    fn splits_prose_into_exact_sentences() {
        let text = "Mr. Darcy bowed. \u{201c}Is it so?\u{201d} she asked. It was 3 o'clock. Then J. R. Hale came in!\n\nA new paragraph without a stop";
        let sentences = split_sentences(text);
        assert_eq!(
            sentences,
            vec![
                "Mr. Darcy bowed.",
                "\u{201c}Is it so?\u{201d} she asked.",
                "It was 3 o'clock.",
                "Then J. R. Hale came in!",
                "A new paragraph without a stop",
            ]
        );
        for sentence in &sentences {
            assert!(text.contains(sentence.as_str()));
        }
    }

    #[test]
    fn a_lowercase_continuation_is_not_a_new_sentence() {
        assert_eq!(
            split_sentences("He said \u{2026} and stopped. Then he went."),
            vec!["He said \u{2026} and stopped.", "Then he went."]
        );
    }

    #[test]
    fn parse_maps_numbers_to_our_own_sentences() {
        let sentences = vec![
            "Short one.".to_string(),
            "Had she known, she would never have come.".to_string(),
            "Plain again.".to_string(),
        ];
        let response = r#"```json
        {"items": [
          {"n": 2, "level": "c1", "reason": "syntax", "translation": "她要是早知道，就绝不会来。"},
          {"n": "2", "level": "C2", "reason": "syntax", "translation": "重复"},
          {"n": 9, "level": "C1", "reason": "syntax", "translation": "越界"},
          {"n": 1, "level": "B1", "reason": "syntax", "translation": "太简单"},
          {"n": 3, "level": "C1", "reason": "vibes", "translation": "未知原因"},
          {"n": 3, "level": "C1", "reason": "idiom", "translation": "not chinese"}
        ]}
        ```"#;
        let items = parse_items(response, &sentences);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].sentence, sentences[1]);
        assert_eq!(items[0].level, "C1");
        assert!(parse_items("no", &sentences).is_empty());
    }

    #[test]
    fn keys_ignore_case_and_spacing() {
        assert_eq!(
            sentence_key("Had she  known,\nshe"),
            sentence_key("had she known, she")
        );
        assert_ne!(sentence_key("a"), sentence_key("b"));
        let key = sentence_key("Had she known");
        assert!(
            validate_pregloss_feedback_fields(&key, FEEDBACK_SENSE, "know_button", Some(5.0))
                .is_ok()
        );
    }

    #[test]
    fn only_sentences_past_the_threshold_are_drawn_and_verdicts_win() {
        let items = || {
            vec![
                (Some(0), item("A B2 sentence.", "B2")),
                (Some(0), item("A C1 sentence.", "C1")),
                (Some(0), item("A C2 sentence.", "C2")),
            ]
        };
        let shown = |threshold: f64, verdicts: &HashMap<String, bool>| {
            select(items(), threshold, verdicts)
                .into_iter()
                .map(|visible| visible.level)
                .collect::<Vec<_>>()
        };
        let none = HashMap::new();
        // A B1 reader starts at 4.0: C1 and C2 only.
        assert_eq!(shown(4.0, &none), vec!["C1", "C2"]);
        let mut verdicts = HashMap::new();
        verdicts.insert(sentence_key("A C1 sentence."), true);
        verdicts.insert(sentence_key("A B2 sentence."), false);
        assert_eq!(shown(4.0, &verdicts), vec!["B2", "C2"]);
    }

    #[test]
    fn feedback_moves_the_threshold_and_skips_the_word_estimate() {
        let (_dir, db) = setup();
        let sync = SyncWriter::new("test".into());
        let base = load_threshold(&db.reader()).unwrap();
        assert_eq!(base, 4.0);
        let word_theta = crate::commands::pregloss_select::load_estimate(&db.reader())
            .unwrap()
            .theta;
        for sentence in ["One hard sentence.", "Another hard one.", "A third."] {
            record_feedback(
                &db,
                &sync,
                &SentenceFeedbackInput {
                    sentence: sentence.into(),
                    level: Some("C1".into()),
                    known: true,
                    source: "know_button".into(),
                    book_id: Some("book1".into()),
                },
            )
            .unwrap();
        }
        let raised = load_threshold(&db.reader()).unwrap();
        assert!((raised - (base + 3.0 * THRESHOLD_STEP)).abs() < 1e-9);
        assert_eq!(
            crate::commands::pregloss_select::load_estimate(&db.reader())
                .unwrap()
                .theta,
            word_theta
        );
        let marked = verdicts(&db.reader()).unwrap();
        assert_eq!(
            marked.get(&sentence_key("one hard  sentence.")),
            Some(&true)
        );
    }

    #[test]
    fn answers_are_cached_even_when_empty_and_failures_are_not() {
        let (_dir, db) = setup();
        let chunks = chunk_section(
            &[BlockText {
                text: "Had she known, she would never have come. He left.".into(),
                char_start: Some(0),
                char_end: Some(52),
            }],
            CHUNK_TOKEN_BUDGET,
        );
        let calls = Cell::new(0);
        for _ in 0..2 {
            futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |_| {
                calls.set(calls.get() + 1);
                async { Err(AppError::Other("offline".into())) }
            }))
            .unwrap();
        }
        assert_eq!(calls.get(), 2);
        for _ in 0..2 {
            futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |messages| {
                calls.set(calls.get() + 1);
                assert!(messages[1].content.starts_with("[1] Had she known"));
                assert!(messages[1].content.contains("\n[2] He left."));
                async { Ok(r#"{"items":[]}"#.to_string()) }
            }))
            .unwrap();
        }
        assert_eq!(calls.get(), 3);
        futures::executor::block_on(ensure_chunks(&db, "book1", 1, &chunks, |_| async {
            Ok(r#"{"items":[{"n":1,"level":"C1","reason":"syntax","translation":"她要是早知道，就绝不会来。"}]}"#.to_string())
        }))
        .unwrap();
        let visible = visible_for(&db, "book1", 1).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(
            visible[0].sentence,
            "Had she known, she would never have come."
        );
        assert_eq!(visible[0].chunk_char_start, Some(0));
    }
}
