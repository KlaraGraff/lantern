//! Chinese-book weave (中文书里换英文词): a few Chinese words drawn as English.
//!
//! Same pipeline as `commands::pregloss`, pointed the other way: one chapter
//! at a time, cut with the same chunker, each chunk sent once to the reader's
//! own model and cached on this device by content hash and prompt version.
//! The model returns a superset — Chinese words that one English word could
//! stand in for, with how easy each is to guess from the sentence — and
//! `commands::weave_select` picks the few to draw, locally, so feedback and a
//! new vocabulary word are a re-filter, never another call.
//!
//! Every item must quote Chinese text that is really in its chunk; anything
//! else is dropped before it reaches the cache. That is also how the page
//! finds the word again, so no Chinese word segmenter is needed.

use std::collections::HashSet;
use std::future::Future;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime, State};

use crate::ai::grounding::extract::SectionText;
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss::{
    chunk_section, chunks_in_window, clean, parse_level, strip_code_fence, PreglossChunk,
};
use crate::commands::weave_select::{visible_for, VisibleWeave};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// Auto-analysis job id and `ai_usage_records.feature` tag. Ships off.
pub const JOB_ID: &str = "weave";
/// Bump whenever the prompt or the item schema changes.
pub const PROMPT_VERSION: i64 = 1;
/// In `estimate_tokens` units, where one Hanzi counts one: about 2 000
/// characters, small enough that the superset (roughly one item per ten
/// words) fits the output cap with room to spare.
pub const CHUNK_TOKEN_BUDGET: usize = 2_000;
const MAX_OUTPUT_TOKENS: u32 = 4_000;
const MAX_QUOTE_CHARS: usize = 8;
const MAX_ENGLISH_CHARS: usize = 30;
const MAX_ENGLISH_WORDS: usize = 3;
/// How many of the reader's vocabulary words the prompt names as worth
/// weaving in. A hint only: the cache does not key on it.
const VOCAB_HINT_LIMIT: usize = 150;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WeaveItem {
    /// Exact Chinese text in the chunk: what the English stands in for.
    pub quote: String,
    /// What is drawn in its place, in the form that fits the sentence.
    pub english: String,
    /// English dictionary form, lowercase: the vocabulary and feedback key.
    pub lemma: String,
    /// CEFR level of this sense: A1..C2.
    pub level: String,
    /// How easy the English is to guess from the Chinese around it: 1 easy,
    /// 2 medium, 3 hard.
    pub guess: u8,
}

pub fn is_han(ch: char) -> bool {
    matches!(ch as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// Whether the section's letters are mostly Hanzi (a Chinese book).
pub fn mostly_han(chunks: &[PreglossChunk]) -> bool {
    let (mut han, mut letters) = (0usize, 0usize);
    for ch in chunks.iter().flat_map(|chunk| chunk.text.chars()) {
        if ch.is_alphabetic() {
            letters += 1;
            if is_han(ch) {
                han += 1;
            }
        }
    }
    letters > 0 && han * 10 >= letters * 6
}

pub fn prompt(chunk: &PreglossChunk, vocab_hint: &[String]) -> Vec<ChatMessage> {
    let mut system = String::from(
        "You help a Chinese adult who is learning English (around B1) by swapping a few \
        words of a Chinese book for English while they read. From the passage, list Chinese \
        words that one English word could replace while the reader still follows the sentence \
        from the Chinese around it. Be generous, about one in ten words: the app picks a few \
        of them later. Good candidates are concrete nouns, verbs and adjectives whose English is \
        one common or intermediate word (A2 to C1). Skip chengyu and other fixed expressions, \
        classical Chinese, names of people and places, measure words, function words, pronouns, \
        numbers, and the word a sentence's key information rests on. Use the same English for \
        the same Chinese word every time. Give the English in the form that sits naturally in \
        the Chinese sentence, usually the base form (他 hesitate 了一下). Respond with only a \
        JSON object, no prose, no markdown fences: {\"items\": [[<the Chinese word exactly as \
        it appears in the passage, copied character for character>, <the English to put in \
        its place>, <its English dictionary form>, <CEFR level of this sense, A1-C2>, <how \
        easy it is to guess from the sentence: 1 easy, 2 medium, 3 hard>]]}. List each \
        Chinese word once.",
    );
    if !vocab_hint.is_empty() {
        system.push_str(
            " The reader is learning these English words; wherever the passage has a Chinese \
            word that means one of them, include it with that English: ",
        );
        system.push_str(&vocab_hint.join(", "));
        system.push('.');
    }
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: system,
        },
        ChatMessage {
            role: "user".to_string(),
            content: chunk.text.clone(),
        },
    ]
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawItem {
    Row(Vec<serde_json::Value>),
    Object {
        #[serde(default)]
        quote: Option<String>,
        #[serde(default)]
        english: Option<String>,
        #[serde(default)]
        lemma: Option<String>,
        #[serde(default)]
        level: Option<String>,
        #[serde(default)]
        guess: Option<serde_json::Value>,
    },
}

#[derive(Deserialize)]
struct RawEnvelope {
    #[serde(default)]
    items: Vec<serde_json::Value>,
}

type Fields = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<serde_json::Value>,
);

fn fields(raw: RawItem) -> Fields {
    match raw {
        RawItem::Row(values) => {
            let text = |index: usize| {
                values
                    .get(index)
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
            };
            (text(0), text(1), text(2), text(3), values.get(4).cloned())
        }
        RawItem::Object {
            quote,
            english,
            lemma,
            level,
            guess,
        } => (quote, english, lemma, level, guess),
    }
}

fn parse_guess(value: Option<serde_json::Value>) -> u8 {
    let number = match value {
        Some(serde_json::Value::Number(number)) => number.as_f64(),
        Some(serde_json::Value::String(text)) => text.trim().parse().ok(),
        _ => None,
    };
    number.map_or(2, |number| number.round().clamp(1.0, 3.0) as u8)
}

fn plain_english(value: &str) -> bool {
    value.chars().count() <= MAX_ENGLISH_CHARS
        && value.split(' ').count() <= MAX_ENGLISH_WORDS
        && value.chars().any(|ch| ch.is_ascii_alphabetic())
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphabetic() || matches!(ch, ' ' | '-' | '\''))
}

/// Parses one chunk's response. A malformed item is dropped, never the whole
/// response. The quote must be literally in the chunk and contain a Hanzi,
/// the English must be plain English: anything else could not be placed or
/// would put something other than English on the page.
pub fn parse_items(response: &str, chunk_text: &str) -> Vec<WeaveItem> {
    let Ok(envelope) = serde_json::from_str::<RawEnvelope>(strip_code_fence(response)) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    envelope
        .items
        .into_iter()
        .filter_map(|value| {
            let (quote, english, lemma, level, guess) =
                fields(serde_json::from_value::<RawItem>(value).ok()?);
            let quote = clean(quote)?;
            if quote.chars().count() > MAX_QUOTE_CHARS
                || !quote.chars().any(is_han)
                || !chunk_text.contains(&quote)
            {
                return None;
            }
            let english = clean(english)?;
            if !plain_english(&english) {
                return None;
            }
            let lemma = clean(lemma)
                .filter(|lemma| plain_english(lemma))
                .unwrap_or_else(|| english.clone())
                .to_lowercase();
            let item = WeaveItem {
                level: parse_level(&level?)?,
                guess: parse_guess(guess),
                quote,
                english,
                lemma,
            };
            seen.insert(item.quote.clone()).then_some(item)
        })
        .collect()
}

fn cached(
    conn: &Connection,
    book_id: &str,
    section_index: i64,
    hash: &str,
) -> AppResult<Option<Vec<WeaveItem>>> {
    let json: Option<String> = conn
        .query_row(
            "SELECT items_json FROM weave_cache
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
    items: &[WeaveItem],
) -> AppResult<()> {
    let json = serde_json::to_string(items).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO weave_cache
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

/// Makes sure every chunk has cached items, calling `complete` only for the
/// ones that do not. Returns how many items the chunks hold in all. A failed
/// or empty call is not cached, as in pregloss.
pub async fn ensure_chunks<F, Fut>(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
    vocab_hint: &[String],
    mut complete: F,
) -> AppResult<usize>
where
    F: FnMut(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let mut total = 0;
    for chunk in chunks {
        let hit = {
            let conn = db.reader();
            cached(&conn, book_id, section_index, &chunk.hash)?
        };
        let count = match hit {
            Some(items) => items.len(),
            None => {
                let items = match complete(prompt(chunk, vocab_hint)).await {
                    Ok(text) => parse_items(&text, &chunk.text),
                    Err(error) => {
                        log::warn!(
                            "weave: chunk call failed for {book_id}#{section_index}: {error}"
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
                items.len()
            }
        };
        total += count;
    }
    Ok(total)
}

/// The reader's vocabulary words still being learned, most recent first.
fn vocab_hint(conn: &Connection) -> AppResult<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT lower(trim(word)) FROM vocab_words
         WHERE mastery != 'mastered'
         GROUP BY lower(trim(word))
         ORDER BY max(updated_at) DESC
         LIMIT ?1",
    )?;
    let words = statement
        .query_map(params![VOCAB_HINT_LIMIT as i64], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(words
        .into_iter()
        .filter(|word| plain_english(word))
        .collect())
}

/// Generates and caches weave candidates for one section of a Chinese book,
/// then returns what to draw there (what `weave_visible` would return next),
/// so the reader does not read the section again after asking for it.
/// Refuses to spend anything unless the job is switched on; a section that
/// is not mostly Hanzi costs nothing.
#[tauri::command]
pub async fn weave_section<R: Runtime>(
    app: AppHandle<R>,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    book_id: String,
    section_index: i64,
    from_char: Option<i64>,
    to_char: Option<i64>,
) -> AppResult<Vec<VisibleWeave>> {
    let hint = {
        let conn = db.reader();
        if !crate::commands::auto_analysis::is_enabled(&conn, JOB_ID) {
            return Err(AppError::Other("WEAVE_DISABLED".to_string()));
        }
        vocab_hint(&conn)?
    };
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
    if !mostly_han(&chunks) {
        return visible_for(&db, &book_id, section_index);
    }
    let db_ref: &Db = &db;
    let secrets_ref: &Secrets = &secrets;
    ensure_chunks(
        db_ref,
        &book_id,
        section_index,
        &chunks,
        &hint,
        |messages| {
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
                    "weave",
                    // Must stay exactly `JOB_ID`: the auto-analysis console
                    // totals spend by this tag.
                    JOB_ID,
                    true,
                    None,
                )
                .await
                .map(|completion| completion.text)
            }
        },
    )
    .await?;
    visible_for(db_ref, &book_id, section_index)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::grounding::extract::BlockText;
    use std::cell::Cell;
    use tempfile::TempDir;

    const PASSAGE: &str = "他犹豫了一下，还是推开了那扇沉重的门。屋里很安静。";

    fn chunk(text: &str) -> PreglossChunk {
        chunk_section(
            &[BlockText {
                text: text.to_string(),
                char_start: Some(0),
                char_end: Some(text.chars().count() as i64),
            }],
            CHUNK_TOKEN_BUDGET,
        )
        .remove(0)
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('book1', '测试', '作者', 'books/test.epub', 'reading', 0, 0, 0)",
            [],
        )
        .unwrap();
        drop(conn);
        (dir, db)
    }

    #[test]
    fn parse_takes_rows_and_objects_and_drops_what_cannot_be_placed() {
        let response = r#"```json
        {"items": [
          ["犹豫", "hesitate", "hesitate", "b1", 1],
          {"quote": "沉重", "english": "heavy", "lemma": "Heavy", "level": "A2", "guess": "2"},
          ["安静", "quiet", "quiet", "A2"],
          ["窗户", "window", "window", "A1", 1],
          ["门", "门", "door", "A1", 1],
          ["那扇", "that", "that", "A1", 1],
          ["推开", "push open", "push open", "Q9", 1],
          ["屋里", "in the room inside it", "room", "A1", 1],
          ["犹豫", "waver", "waver", "C1", 2],
          "nonsense"
        ]}
        ```"#;
        let items = parse_items(response, PASSAGE);
        let quotes: Vec<_> = items.iter().map(|item| item.quote.as_str()).collect();
        // 窗户 is not in the passage; 门 has no English; 那扇 is fine as text
        // but kept (the selector, not the parser, judges usefulness); 推开 has
        // a bad level; 屋里's English is four words; the second 犹豫 repeats.
        assert_eq!(quotes, vec!["犹豫", "沉重", "安静", "那扇"]);
        assert_eq!(items[0].level, "B1");
        assert_eq!(items[0].guess, 1);
        assert_eq!(items[1].lemma, "heavy");
        assert_eq!(items[1].guess, 2);
        assert_eq!(items[2].guess, 2);
    }

    #[test]
    fn unparseable_response_is_empty_not_an_error() {
        assert!(parse_items("对不起", PASSAGE).is_empty());
        assert!(parse_items("{\"items\": 3}", PASSAGE).is_empty());
    }

    #[test]
    fn only_chinese_sections_are_sent() {
        assert!(mostly_han(&[chunk(PASSAGE)]));
        assert!(!mostly_han(&[chunk("The ship hove to.")]));
        assert!(!mostly_han(&[]));
    }

    #[test]
    fn the_prompt_names_vocabulary_words_but_the_cache_does_not_key_on_them() {
        let (_dir, db) = setup();
        let chunks = vec![chunk(PASSAGE)];
        let calls = Cell::new(0);
        let answer = r#"{"items":[["犹豫","hesitate","hesitate","B1",1]]}"#;
        let run = |hint: Vec<String>| {
            futures::executor::block_on(ensure_chunks(
                &db,
                "book1",
                2,
                &chunks,
                &hint,
                |messages| {
                    calls.set(calls.get() + 1);
                    assert!(messages[0].content.contains("hesitate"));
                    assert_eq!(messages[1].content, PASSAGE);
                    async move { Ok(answer.to_string()) }
                },
            ))
            .unwrap()
        };
        assert_eq!(run(vec!["hesitate".into()]), 1);
        assert_eq!(run(vec!["something else".into()]), 1);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn a_failed_call_is_not_cached() {
        let (_dir, db) = setup();
        let chunks = vec![chunk(PASSAGE)];
        let calls = Cell::new(0);
        for _ in 0..2 {
            let count =
                futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, &[], |_| {
                    calls.set(calls.get() + 1);
                    async { Err(AppError::Other("offline".to_string())) }
                }))
                .unwrap();
            assert_eq!(count, 0);
        }
        assert_eq!(calls.get(), 2);
    }

    /// On by default since 2026-12-03, off once switched off.
    #[test]
    fn the_job_is_on_until_switched_off() {
        let (_dir, db) = setup();
        assert!(crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
        crate::commands::auto_analysis::set_enabled_inner(&db, JOB_ID, false).unwrap();
        assert!(!crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
    }

    #[test]
    fn vocab_hint_lists_words_still_being_learned() {
        let (_dir, db) = setup();
        {
            let conn = db.conn.lock().unwrap();
            for (id, word, mastery, at) in [
                ("v1", "Hesitate", "learning", "2026-01-02"),
                ("v2", "door", "mastered", "2026-01-03"),
                ("v3", "犹豫", "new", "2026-01-04"),
                ("v4", "gaunt", "new", "2026-01-05"),
            ] {
                conn.execute(
                    "INSERT INTO vocab_words (id, book_id, word, definition, mastery, created_at, updated_at)
                     VALUES (?1, 'book1', ?2, '', ?3, ?4, ?4)",
                    params![id, word, mastery, at],
                )
                .unwrap();
            }
        }
        assert_eq!(vocab_hint(&db.reader()).unwrap(), vec!["gaunt", "hesitate"]);
    }

    fn fixture(name: &str) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/e2e")
            .join(name)
    }

    /// What the stand-in AI service (scripts/e2e-fake-ai.mjs) answers a
    /// passage: the fixture rows whose Chinese word is in it.
    fn fake_answer(passage: &str) -> String {
        let answer: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(fixture("weave-answer.json")).unwrap())
                .unwrap();
        let rows: Vec<_> = answer["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| passage.contains(row[0].as_str().unwrap()))
            .cloned()
            .collect();
        serde_json::json!({ "items": rows }).to_string()
    }

    fn add_vocab_word(conn: &Connection, word: &str, definition: &str) {
        conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, mastery, created_at, updated_at)
             VALUES (?1, NULL, ?1, ?2, 'new', 1, 1)",
            params![word, definition],
        )
        .unwrap();
    }

    /// The real-app check relies on these fixtures weaving enough words on
    /// a fresh library, with one vocabulary word and some first-time hints.
    #[test]
    fn the_e2e_fixture_weaves_words_on_a_fresh_library() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        // The EPUB only: a text book is prepared in the background by the
        // running app first. Both are cut from the same story.
        let sync = crate::sync::writer::SyncWriter::new("e2e".into());
        let books = vec![crate::commands::books::do_import_epub(
            fixture("weave-lamp.epub").to_str().unwrap(),
            &db,
            &sync,
        )
        .unwrap()];
        add_vocab_word(&db.conn.lock().unwrap(), "envelope", "信封");
        for book in &books {
            let source = match resolve_readable_source(&db, &book.id).unwrap() {
                BookSource::Ready(source) => source,
                _ => panic!("{} is not readable", book.id),
            };
            let sections = extract_source_text(&db, &book.id, &source).unwrap();
            let mut drawn = Vec::new();
            for section in &sections {
                let chunks = chunk_section(&section.blocks, CHUNK_TOKEN_BUDGET);
                if !mostly_han(&chunks) {
                    continue;
                }
                futures::executor::block_on(ensure_chunks(
                    &db,
                    &book.id,
                    section.section_index,
                    &chunks,
                    &[],
                    |messages| {
                        let answer = fake_answer(&messages[1].content);
                        async move { Ok(answer) }
                    },
                ))
                .unwrap();
                let visible = crate::commands::weave_select::visible_for(
                    &db,
                    &book.id,
                    section.section_index,
                )
                .unwrap();
                drawn.push((section.section_index, visible));
            }
            let all: Vec<_> = drawn.iter().flat_map(|(_, visible)| visible).collect();
            println!(
                "{} {}: {:?}",
                book.format,
                book.id,
                drawn
                    .iter()
                    .map(|(index, visible)| (
                        index,
                        visible
                            .iter()
                            .map(|item| format!(
                                "{}={}/{}",
                                item.quote, item.english, item.priority
                            ))
                            .collect::<Vec<_>>()
                    ))
                    .collect::<Vec<_>>()
            );
            assert!(drawn.len() >= 2, "{}: two Chinese chapters", book.format);
            assert!(
                drawn.iter().all(|(_, visible)| visible.len() >= 3),
                "{}: at least three words a chapter",
                book.format
            );
            assert!(all
                .iter()
                .any(|item| item.in_vocab && item.english == "envelope"));
            assert!(all.iter().filter(|item| item.needs_anchor).count() >= 3);
        }
    }

    /// Seeds the real-app check (scripts/e2e-weave.mjs, e2e-weave-macos.sh):
    /// a Chinese EPUB and a Chinese plain-text book, a keyless profile that
    /// points at the stand-in AI service, the weave switch on and one word in
    /// the vocabulary book. Run only on a CI runner: it writes into
    /// `LANTERN_E2E_DIR`.
    #[test]
    #[ignore]
    fn e2e_weave_phase() {
        seed_e2e_weave("e2e-simulated-ai", "Simulated AI", "e2e-simulated");
    }

    /// The keyless profile of a real-model run. The drivers
    /// (scripts/e2e-weave-driver.js, e2e-pregloss-driver.js) switch to
    /// structural checks when the background profile has this id.
    const REAL_PROFILE_ID: &str = "e2e-real-relay";

    /// Seeds the real-model run of the macOS check
    /// (`LANTERN_E2E_ANTHROPIC_API_KEY=… scripts/e2e-weave-macos.sh`): as
    /// `e2e_weave_phase`, but the keyless profile points at
    /// scripts/e2e-real-ai-relay.mjs, which alone holds the API key. The
    /// driver tells the two runs apart by this profile's id. Run only on a
    /// test machine: it writes into `LANTERN_E2E_DIR`.
    #[test]
    #[ignore]
    fn e2e_weave_real_phase() {
        seed_e2e_weave(REAL_PROFILE_ID, "Real model (relay)", "e2e-relay");
    }

    fn seed_e2e_weave(profile_id: &str, label: &str, model: &str) {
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
                ("auto_analysis_enabled_weave", "true"),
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
            add_vocab_word(&conn, "envelope", "信封");
            assert!(crate::commands::auto_analysis::is_enabled(&conn, JOB_ID));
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
        println!("e2e: seeded {} and {} with weave on", epub.id, text.id);
    }
}
