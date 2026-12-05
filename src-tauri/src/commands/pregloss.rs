//! English-book preglossing: words Lantern annotates ahead of time.
//!
//! One chapter at a time, split into a few-thousand-token chunks, each chunk
//! sent once to the reader's own model and cached on this device keyed by the
//! chunk's content hash and the prompt version. The model returns a superset
//! — every candidate that might be worth a gloss, tagged with why — and the
//! reader-side filter (frequency prior + the reader's own "I know this"
//! feedback) picks what to draw. So a change of level or a tap on "I know
//! this" is a local re-filter, never another call.
//!
//! The model only answers what word frequency cannot: the meaning *in this
//! sentence*, uncommon senses of common words, and idioms. Whether a plain
//! word is hard is the local prior's job (see docs/impls/archive/mixed-reading-pregloss.md).
//!
//! Every item must quote text that is really in its chunk; anything the
//! model invents is dropped before it reaches the cache.

use std::collections::HashSet;
use std::future::Future;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime, State};

use crate::ai::grounding::chunk::estimate_tokens;
use crate::ai::grounding::extract::{BlockText, SectionText};
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss_select::{visible_for, VisiblePregloss};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// Auto-analysis job id and `ai_usage_records.feature` tag. Ships off; the
/// reader turns it on with the pregloss switch.
pub const JOB_ID: &str = "pregloss";
/// Bump whenever the prompt or the item schema changes: old rows stop
/// matching and are regenerated on the next read instead of being replayed.
pub const PROMPT_VERSION: i64 = 1;
/// Small enough to stay far below the long-prompt price step and to show the
/// first glosses quickly; large enough that the fixed prompt is a minor cost.
pub const CHUNK_TOKEN_BUDGET: usize = 2_500;
const MAX_OUTPUT_TOKENS: u32 = 4_000;
/// Longest gloss kept, in chars. The prompt asks for at most eight 汉字; a
/// little slack, then drop rather than truncate mid-word.
const MAX_GLOSS_CHARS: usize = 12;
const MAX_QUOTE_CHARS: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreglossChunk {
    pub text: String,
    pub hash: String,
    pub char_start: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreglossKind {
    /// A word the reader probably has not met.
    NewWord,
    /// A common word used in an uncommon sense here.
    RareSense,
    /// An idiom or phrasal verb whose parts do not add up to its meaning.
    Idiom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreglossItem {
    /// Exact text in the chunk, used to place the gloss on the page.
    pub quote: String,
    pub lemma: String,
    pub kind: PreglossKind,
    /// CEFR level this sense needs: A1..C2.
    pub level: String,
    /// Whether the sentence is hard to follow without it.
    pub key: bool,
    /// Short Chinese meaning in this sentence.
    pub gloss: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreglossChunkResult {
    pub char_start: Option<i64>,
    pub items: Vec<PreglossItem>,
}

fn chunk_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Splits a section's blocks into chunks in reading order. Blocks are never
/// split; a block larger than the budget gets a chunk of its own.
pub fn chunk_section(blocks: &[BlockText], budget: usize) -> Vec<PreglossChunk> {
    let mut chunks = Vec::new();
    let mut text = String::new();
    let mut start: Option<i64> = None;
    let mut used = 0usize;
    let mut flush = |text: &mut String, start: &mut Option<i64>, used: &mut usize| {
        if !text.trim().is_empty() {
            chunks.push(PreglossChunk {
                hash: chunk_hash(text),
                text: std::mem::take(text),
                char_start: start.take(),
            });
        }
        text.clear();
        *start = None;
        *used = 0;
    };
    for block in blocks {
        let trimmed = block.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let size = estimate_tokens(trimmed);
        if !text.is_empty() && used.saturating_add(size) > budget {
            flush(&mut text, &mut start, &mut used);
        }
        if text.is_empty() {
            start = block.char_start;
        } else {
            text.push_str("\n\n");
        }
        text.push_str(trimmed);
        used = used.saturating_add(size);
    }
    flush(&mut text, &mut start, &mut used);
    chunks
}

pub fn prompt(chunk: &PreglossChunk) -> Vec<ChatMessage> {
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: "You prepare reading glosses for a Chinese adult reading an English book. \
                From the passage, list every word or phrase that a B1-level reader might not \
                understand in this sentence, and be generous: the app filters your list against \
                the reader's own level later, so include anything at B2 or above. Skip proper \
                names. Also include common words used in an uncommon sense here, and idioms or \
                phrasal verbs whose meaning is not the sum of their parts; skip common words used \
                in their common sense. Respond with only a JSON object, no prose, no markdown \
                fences: {\"items\": [{\"quote\": <the exact text as it appears in the passage, \
                copied character for character>, \"lemma\": <dictionary form>, \"kind\": \
                \"new_word\" | \"rare_sense\" | \"idiom\", \"level\": <CEFR level this sense \
                needs, A1-C2>, \"key\": <true if the sentence is hard to follow without it>, \
                \"gloss\": <its meaning in this sentence in Simplified Chinese, at most 8 \
                characters>}]}. List each quote once, the first time it appears."
                .to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: chunk.text.clone(),
        },
    ]
}

pub(crate) fn strip_code_fence(text: &str) -> &str {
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
    quote: Option<String>,
    #[serde(default)]
    lemma: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    key: Option<bool>,
    #[serde(default)]
    gloss: Option<String>,
}

#[derive(Deserialize)]
struct RawEnvelope {
    #[serde(default)]
    items: Vec<RawItem>,
}

pub(crate) fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|value| !value.is_empty())
}

fn parse_kind(value: &str) -> Option<PreglossKind> {
    match value {
        "new_word" => Some(PreglossKind::NewWord),
        "rare_sense" => Some(PreglossKind::RareSense),
        "idiom" => Some(PreglossKind::Idiom),
        _ => None,
    }
}

pub(crate) fn parse_level(value: &str) -> Option<String> {
    let upper = value.trim().to_ascii_uppercase();
    ["A1", "A2", "B1", "B2", "C1", "C2"]
        .contains(&upper.as_str())
        .then_some(upper)
}

/// Parses one chunk's response. A malformed item is dropped, never the whole
/// response; an item whose quote is not literally in the chunk is dropped
/// because it could not be placed on the page anyway and is a sign the model
/// made it up. Duplicate quotes keep the first.
pub fn parse_items(response: &str, chunk_text: &str) -> Vec<PreglossItem> {
    let Ok(envelope) = serde_json::from_str::<RawEnvelope>(strip_code_fence(response)) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    envelope
        .items
        .into_iter()
        .filter_map(|raw| {
            let quote = clean(raw.quote)?;
            if quote.chars().count() > MAX_QUOTE_CHARS || !chunk_text.contains(&quote) {
                return None;
            }
            let gloss = clean(raw.gloss)?;
            if gloss.chars().count() > MAX_GLOSS_CHARS {
                return None;
            }
            let item = PreglossItem {
                lemma: clean(raw.lemma).unwrap_or_else(|| quote.to_lowercase()),
                kind: parse_kind(raw.kind.as_deref()?.trim())?,
                level: parse_level(raw.level.as_deref()?)?,
                key: raw.key.unwrap_or(false),
                gloss,
                quote,
            };
            seen.insert(item.quote.to_lowercase()).then_some(item)
        })
        .collect()
}

fn cached(
    conn: &rusqlite::Connection,
    book_id: &str,
    section_index: i64,
    hash: &str,
) -> AppResult<Option<Vec<PreglossItem>>> {
    let json: Option<String> = conn
        .query_row(
            "SELECT items_json FROM pregloss_cache
             WHERE book_id = ?1 AND section_index = ?2 AND chunk_hash = ?3 AND prompt_version = ?4",
            params![book_id, section_index, hash, PROMPT_VERSION],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json.and_then(|json| serde_json::from_str(&json).ok()))
}

fn store(
    conn: &rusqlite::Connection,
    book_id: &str,
    section_index: i64,
    chunk: &PreglossChunk,
    items: &[PreglossItem],
) -> AppResult<()> {
    let json = serde_json::to_string(items).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO pregloss_cache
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

/// Returns every chunk's items, calling `complete` only for chunks that are
/// not cached yet. A failed or empty call is not cached — an empty cache row
/// would turn one network hiccup into a chapter that never gets glosses.
pub async fn ensure_chunks<F, Fut>(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
    mut complete: F,
) -> AppResult<Vec<PreglossChunkResult>>
where
    F: FnMut(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let mut results = Vec::with_capacity(chunks.len());
    for chunk in chunks {
        let hit = {
            let conn = db.reader();
            cached(&conn, book_id, section_index, &chunk.hash)?
        };
        let items = match hit {
            Some(items) => items,
            None => {
                let items = match complete(prompt(chunk)).await {
                    Ok(text) => parse_items(&text, &chunk.text),
                    Err(error) => {
                        log::warn!(
                            "pregloss: chunk call failed for {book_id}#{section_index}: {error}"
                        );
                        Vec::new()
                    }
                };
                if !items.is_empty() {
                    let conn = db
                        .conn
                        .lock()
                        .map_err(|error| AppError::Other(error.to_string()))?;
                    store(&conn, book_id, section_index, chunk, &items)?;
                }
                items
            }
        };
        results.push(PreglossChunkResult {
            char_start: chunk.char_start,
            items,
        });
    }
    Ok(results)
}

/// Whether the section's letters are mostly Latin script (an English book).
pub fn mostly_latin(chunks: &[PreglossChunk]) -> bool {
    let (mut latin, mut letters) = (0usize, 0usize);
    for ch in chunks.iter().flat_map(|chunk| chunk.text.chars()) {
        if ch.is_alphabetic() {
            letters += 1;
            if ch.is_ascii_alphabetic() {
                latin += 1;
            }
        }
    }
    letters > 0 && latin * 10 >= letters * 6
}

/// The chunks that overlap `[from, to)` in the book's text, for a caller
/// that only wants part of a long section. A chunk runs from its own start to
/// the next chunk's; a chunk with no known start (EPUB) is always kept, so a
/// window never empties a section it cannot measure. No window keeps all.
pub fn chunks_in_window(
    chunks: Vec<PreglossChunk>,
    from: Option<i64>,
    to: Option<i64>,
) -> Vec<PreglossChunk> {
    if from.is_none() && to.is_none() {
        return chunks;
    }
    let from = from.unwrap_or(i64::MIN);
    let to = to.unwrap_or(i64::MAX);
    let ends: Vec<Option<i64>> = (0..chunks.len())
        .map(|index| chunks.get(index + 1).and_then(|next| next.char_start))
        .collect();
    chunks
        .into_iter()
        .zip(ends)
        .filter(|(chunk, end)| match chunk.char_start {
            None => true,
            Some(start) => start < to && end.unwrap_or(i64::MAX) > from,
        })
        .map(|(chunk, _)| chunk)
        .collect()
}

/// Generates and caches whatever pregloss candidates one section of a book is
/// missing, then returns what to draw there (what `pregloss_visible` would
/// return next), so the reader does not read the section again after asking
/// for it. Refuses to spend anything unless the job is switched on.
///
/// `from_char`/`to_char` narrow a long section to the chunks around where
/// the reader is (plain-text books, where a book without headings is one
/// section). Leaving them out keeps the whole section.
#[tauri::command]
pub async fn pregloss_section<R: Runtime>(
    app: AppHandle<R>,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    book_id: String,
    section_index: i64,
    from_char: Option<i64>,
    to_char: Option<i64>,
) -> AppResult<Vec<VisiblePregloss>> {
    {
        let conn = db.reader();
        if !crate::commands::auto_analysis::is_enabled(&conn, JOB_ID) {
            return Err(AppError::Other("PREGLOSS_DISABLED".to_string()));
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
    // English books only for now; a Chinese chapter would spend tokens and
    // come back empty.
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
                "pregloss",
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tempfile::TempDir;

    fn block(text: &str, start: i64) -> BlockText {
        BlockText {
            text: text.to_string(),
            char_start: Some(start),
            char_end: Some(start + text.chars().count() as i64),
        }
    }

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

    const PASSAGE: &str =
        "His gaunt face was turned toward the window. She would not put up with it.";

    #[test]
    fn chunks_keep_blocks_whole_and_hash_their_text() {
        let blocks = vec![
            block("alpha beta", 0),
            block("   ", 10),
            block("gamma delta", 20),
        ];
        let one = chunk_section(&blocks, 1_000);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].text, "alpha beta\n\ngamma delta");
        assert_eq!(one[0].char_start, Some(0));
        let split = chunk_section(&blocks, 3);
        assert_eq!(split.len(), 2);
        assert_eq!(split[1].char_start, Some(20));
        assert_ne!(split[0].hash, split[1].hash);
        assert_eq!(chunk_section(&blocks, 3)[0].hash, split[0].hash);
    }

    #[test]
    fn parse_keeps_grounded_items_and_drops_inventions() {
        let response = r#"```json
        {"items": [
          {"quote": "gaunt", "lemma": "gaunt", "kind": "new_word", "level": "c1", "key": true, "gloss": "憔悴的"},
          {"quote": "put up with", "lemma": "put up with", "kind": "idiom", "level": "B2", "gloss": "忍受"},
          {"quote": "haggard", "lemma": "haggard", "kind": "new_word", "level": "C1", "gloss": "憔悴"},
          {"quote": "window", "lemma": "window", "kind": "noun", "level": "A1", "gloss": "窗"},
          {"quote": "face", "lemma": "face", "kind": "rare_sense", "level": "Z9", "gloss": "脸"},
          {"quote": "turned", "lemma": "turn", "kind": "rare_sense", "level": "B1", "gloss": "这是一个非常非常长的中文释义"},
          {"quote": "Gaunt", "lemma": "gaunt", "kind": "new_word", "level": "C1", "gloss": "憔悴的"}
        ]}
        ```"#;
        let items = parse_items(response, PASSAGE);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].quote, "gaunt");
        assert_eq!(items[0].level, "C1");
        assert!(items[0].key);
        assert_eq!(items[1].kind, PreglossKind::Idiom);
        assert!(!items[1].key);
    }

    #[test]
    fn unparseable_response_is_empty_not_an_error() {
        assert!(parse_items("sorry, I can't", PASSAGE).is_empty());
        assert!(parse_items("{\"items\": 3}", PASSAGE).is_empty());
    }

    #[test]
    fn second_read_comes_from_the_cache_without_a_call() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Cell::new(0);
        let answer = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","key":true,"gloss":"憔悴的"}]}"#;
        let run = || {
            futures::executor::block_on(ensure_chunks(&db, "book1", 3, &chunks, |messages| {
                calls.set(calls.get() + 1);
                assert_eq!(messages[1].content, PASSAGE);
                async move { Ok(answer.to_string()) }
            }))
            .unwrap()
        };
        let first = run();
        let second = run();
        assert_eq!(calls.get(), 1);
        assert_eq!(first[0].items, second[0].items);
        assert_eq!(second[0].items[0].gloss, "憔悴的");
    }

    #[test]
    fn a_failed_call_is_not_cached() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Cell::new(0);
        for _ in 0..2 {
            let result =
                futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |_| {
                    calls.set(calls.get() + 1);
                    async { Err(AppError::Other("offline".to_string())) }
                }))
                .unwrap();
            assert!(result[0].items.is_empty());
        }
        assert_eq!(calls.get(), 2);
    }

    /// On for a reader who never touched the switch (2026-12-03, reversing
    /// 2026-11-30's "off"), off once they write "false".
    #[test]
    fn the_job_is_on_until_switched_off() {
        let (_dir, db) = setup();
        assert!(crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
        assert!(crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            crate::commands::sentence_gloss::JOB_ID
        ));
        crate::commands::auto_analysis::set_enabled_inner(&db, JOB_ID, false).unwrap();
        assert!(!crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
    }

    /// Seeds the app's data dir for the real-app pregloss check
    /// (`scripts/e2e-pregloss.mjs`, `scripts/e2e-pregloss-macos.sh`): an
    /// English EPUB and an English plain-text book, the first-run card done,
    /// pregloss and sentence translations switched on, a Chinese interface,
    /// reader level B1 (so the stand-in's C2 sentences clear the sentence
    /// threshold), and one keyless LM Studio profile — also the background
    /// profile both run on — pointed at `$LANTERN_E2E_AI_URL`, where the
    /// stand-in AI service answers. No real model or API key.
    #[test]
    #[ignore = "run by scripts/e2e-pregloss.mjs and scripts/e2e-pregloss-macos.sh"]
    fn e2e_pregloss_phase() {
        seed_e2e_pregloss("e2e-simulated-ai", "Simulated AI", "e2e-simulated");
    }

    /// Seeds the real-model run of the macOS check
    /// (`LANTERN_E2E_ANTHROPIC_API_KEY=… scripts/e2e-pregloss-macos.sh`): as
    /// `e2e_pregloss_phase`, but the keyless profile points at
    /// scripts/e2e-real-ai-relay.mjs, which alone holds the API key. The
    /// driver tells the two runs apart by this profile's id (the same as
    /// `weave::tests::REAL_PROFILE_ID`).
    #[test]
    #[ignore = "run by scripts/e2e-pregloss-macos.sh with LANTERN_E2E_ANTHROPIC_API_KEY"]
    fn e2e_pregloss_real_phase() {
        seed_e2e_pregloss("e2e-real-relay", "Real model (relay)", "e2e-relay");
    }

    fn seed_e2e_pregloss(profile_id: &str, label: &str, model: &str) {
        let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
        let dir = std::path::PathBuf::from(env("LANTERN_E2E_DIR"));
        let out = std::path::PathBuf::from(env("LANTERN_E2E_OUT"));
        std::fs::create_dir_all(&out).unwrap();
        let db = Db::init(&dir).unwrap();
        let sync = crate::sync::writer::SyncWriter::new("e2e".into());
        let epub =
            crate::commands::books::do_import_epub(&env("LANTERN_E2E_EPUB"), &db, &sync).unwrap();
        let text =
            crate::commands::books::do_import_text(&env("LANTERN_E2E_TEXT"), "txt", &db, &sync)
                .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("DELETE FROM ai_profiles", []).unwrap();
            conn.execute(
                "INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature, enabled, priority, created_at, updated_at)
                 VALUES (?1, ?2, 'lmstudio', 'api_key', ?3, ?4, 0.3, 1, 0, 0, 0)",
                params![profile_id, label, env("LANTERN_E2E_AI_URL"), model],
            )
            .unwrap();
            crate::commands::e2e_seed::skip_first_run_cards(&conn);
            for (key, value) in [
                ("auto_analysis_enabled_pregloss", "true"),
                ("auto_analysis_enabled_sentence_gloss", "true"),
                ("language", "zh"),
                ("cefr_level", "B1"),
                ("ai_background_profile_id", profile_id),
            ] {
                conn.execute(
                    "INSERT INTO settings (key, value, updated_at, updated_by_device)
                     VALUES (?1, ?2, 0, '')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, value],
                )
                .unwrap();
            }
            assert!(crate::commands::auto_analysis::is_enabled(&conn, JOB_ID));
            assert!(crate::commands::auto_analysis::is_enabled(
                &conn,
                crate::commands::sentence_gloss::JOB_ID
            ));
            let threshold = crate::commands::sentence_gloss::load_threshold(&conn).unwrap();
            assert!(
                threshold < 6.0,
                "C2 must clear the sentence threshold ({threshold})"
            );
        }
        std::fs::write(
            out.join("books.json"),
            serde_json::json!([
                { "id": epub.id, "title": epub.title, "format": epub.format },
                { "id": text.id, "title": text.title, "format": text.format },
            ])
            .to_string(),
        )
        .unwrap();
        println!(
            "e2e: seeded {} and {} with pregloss and sentence translations on",
            epub.id, text.id
        );
    }

    #[test]
    fn a_window_keeps_only_the_chunks_it_overlaps() {
        let blocks = vec![
            block("alpha beta", 0),
            block("gamma delta", 100),
            block("epsilon zeta", 200),
        ];
        let chunks = chunk_section(&blocks, 3);
        assert_eq!(chunks.len(), 3);
        let starts = |kept: Vec<PreglossChunk>| {
            kept.iter()
                .map(|chunk| chunk.char_start)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), None, None)),
            vec![Some(0), Some(100), Some(200)]
        );
        // 150 falls inside the chunk that starts at 100.
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(150), Some(160))),
            vec![Some(100)]
        );
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(100), Some(201))),
            vec![Some(100), Some(200)]
        );
        // The last chunk runs to the end of the section.
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(5_000), None)),
            vec![Some(200)]
        );
        let unplaced = vec![PreglossChunk {
            text: "x".into(),
            hash: String::new(),
            char_start: None,
        }];
        assert_eq!(chunks_in_window(unplaced, Some(0), Some(1)).len(), 1);
    }

    #[test]
    fn only_latin_sections_are_sent() {
        let english = vec![PreglossChunk {
            text: "The ship hove to.".into(),
            hash: String::new(),
            char_start: None,
        }];
        let chinese = vec![PreglossChunk {
            text: "他慢慢地走向门口。".into(),
            hash: String::new(),
            char_start: None,
        }];
        assert!(mostly_latin(&english));
        assert!(!mostly_latin(&chinese));
        assert!(!mostly_latin(&[]));
    }
}
