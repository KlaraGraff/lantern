//! Which pregloss candidates to draw, decided locally and without AI.
//!
//! One number, θ, is the reader's vocabulary edge on a log-rank scale. A
//! candidate's difficulty `b` is the log of its frequency rank, or — for an
//! uncommon sense or an idiom, where the plain word's rank says nothing — the
//! rank that the model's CEFR level for that sense maps to. The chance the
//! reader knows it is `σ(k·(θ − b))`; below one half it is drawn.
//!
//! Evidence moves θ: "I know this" up, "I don't know this" and a lookup of an
//! unglossed word down. Per-word feedback beats the model outright — a word
//! marked known is never glossed again in any book, and an uncommon sense is
//! remembered separately from the common one.
//!
//! The declared level (`settings.cefr_level`) only seeds θ. Nothing here ever
//! writes it.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::pregloss::{PreglossItem, PreglossKind, PROMPT_VERSION};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::word_frequency::{lookup_with, FormIndex};

const LANGUAGE: &str = "en";
const SLOPE: f64 = 1.5;
const MIN_THETA: f64 = 5.0; // ≈ rank 150
const MAX_THETA: f64 = 11.0; // ≈ rank 60 000
/// The first chapters gloss a little more than the estimate says: an extra
/// gloss costs one tap on "I know this", a missing one costs a stalled
/// sentence. Fades out over the first pieces of evidence.
const COLD_START_BIAS: f64 = 0.4;
const COLD_START_EVIDENCE: i64 = 12;

/// Rank at which a reader of this level knows a word about half the time.
fn level_rank(level: &str) -> f64 {
    match level {
        "A1" => 700.0,
        "A2" => 2_000.0,
        "B1" => 4_000.0,
        "B2" => 10_000.0,
        "C1" => 25_000.0,
        _ => 50_000.0,
    }
}

/// What one sense of a word is remembered under. A plain new word is the
/// word; an uncommon sense is its own entry so "I know *spring*" does not
/// hide *spring* the verb meaning "leap".
pub fn sense_key(kind: PreglossKind) -> &'static str {
    match kind {
        PreglossKind::NewWord => "",
        PreglossKind::RareSense => "rare",
        PreglossKind::Idiom => "idiom",
    }
}

pub fn probability_known(theta: f64, difficulty: f64) -> f64 {
    1.0 / (1.0 + (-SLOPE * (theta - difficulty)).exp())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Estimate {
    pub theta: f64,
    pub evidence: i64,
}

impl Estimate {
    pub fn seeded(level: &str) -> Self {
        Self {
            theta: level_rank(level).ln(),
            evidence: 0,
        }
    }

    /// θ as used for drawing: slightly lower while there is little evidence.
    pub fn effective(&self) -> f64 {
        let remaining = (COLD_START_EVIDENCE - self.evidence).max(0) as f64;
        self.theta - COLD_START_BIAS * remaining / COLD_START_EVIDENCE as f64
    }

    /// One step toward the observation. The step shrinks as evidence piles
    /// up: early taps move the estimate quickly, later ones fine-tune it.
    pub fn update(&mut self, difficulty: f64, known: bool, weight: f64) {
        let p = probability_known(self.theta, difficulty);
        let y = if known { 1.0 } else { 0.0 };
        let step = 1.2 / (1.0 + 0.15 * self.evidence as f64);
        self.theta = (self.theta + step * weight * (y - p)).clamp(MIN_THETA, MAX_THETA);
        self.evidence += 1;
    }
}

pub fn item_difficulty(item: &PreglossItem, rank: Option<u32>) -> f64 {
    let by_level = level_rank(&item.level).ln();
    match (item.kind, rank) {
        (PreglossKind::NewWord, Some(rank)) => (rank.max(1) as f64).ln(),
        _ => by_level,
    }
}

fn declared_level(conn: &Connection) -> String {
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'cefr_level'",
        [],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_else(|| "B1".to_string())
}

pub fn load_estimate(conn: &Connection) -> AppResult<Estimate> {
    let stored = conn
        .query_row(
            "SELECT theta, evidence FROM pregloss_estimate WHERE language = ?1",
            params![LANGUAGE],
            |row| {
                Ok(Estimate {
                    theta: row.get(0)?,
                    evidence: row.get(1)?,
                })
            },
        )
        .optional()?;
    Ok(stored.unwrap_or_else(|| Estimate::seeded(&declared_level(conn))))
}

fn save_estimate(conn: &Connection, estimate: &Estimate) -> AppResult<()> {
    conn.execute(
        "INSERT INTO pregloss_estimate (language, theta, evidence, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(language) DO UPDATE SET theta = ?2, evidence = ?3, updated_at = ?4",
        params![
            LANGUAGE,
            estimate.theta,
            estimate.evidence,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    Ok(())
}

fn overrides(conn: &Connection) -> AppResult<HashMap<(String, String), bool>> {
    let mut statement = conn.prepare("SELECT lemma, sense, known FROM pregloss_feedback")?;
    let rows = statement.query_map([], |row| {
        Ok((
            (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
            row.get::<_, i64>(2)? != 0,
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn lemma_key(lemma: &str) -> String {
    lemma.trim().to_lowercase()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisiblePregloss {
    pub quote: String,
    pub lemma: String,
    pub kind: PreglossKind,
    /// CEFR level the model gave; the card sends it back with feedback.
    pub level: String,
    pub gloss: String,
    pub key: bool,
    /// The reader looked this word up (详细讲讲) — drawn as a "查过的" gloss.
    pub looked_up: bool,
    /// Where the chunk this came from starts in the section, for placing it.
    pub chunk_char_start: Option<i64>,
}

/// Decides, for already-generated candidates, which to draw.
pub fn select(
    items: impl IntoIterator<Item = (Option<i64>, PreglossItem)>,
    estimate: &Estimate,
    overrides: &HashMap<(String, String), bool>,
    rank_of: impl Fn(&str) -> Option<u32>,
) -> Vec<VisiblePregloss> {
    let theta = estimate.effective();
    items
        .into_iter()
        .filter_map(|(chunk_char_start, item)| {
            let key = (lemma_key(&item.lemma), sense_key(item.kind).to_string());
            let looked_up = overrides.get(&key) == Some(&false);
            let show = match overrides.get(&key) {
                Some(known) => !known,
                None => {
                    probability_known(theta, item_difficulty(&item, rank_of(&item.lemma))) < 0.5
                }
            };
            show.then_some(VisiblePregloss {
                quote: item.quote,
                lemma: item.lemma,
                kind: item.kind,
                level: item.level,
                gloss: item.gloss,
                key: item.key,
                looked_up,
                chunk_char_start,
            })
        })
        .collect()
}

fn cached_items(
    conn: &Connection,
    book_id: &str,
    section_index: i64,
) -> AppResult<Vec<(Option<i64>, PreglossItem)>> {
    let mut statement = conn.prepare(
        "SELECT chunk_char_start, items_json FROM pregloss_cache
         WHERE book_id = ?1 AND section_index = ?2 AND prompt_version = ?3
         ORDER BY chunk_char_start",
    )?;
    let rows = statement.query_map(params![book_id, section_index, PROMPT_VERSION], |row| {
        Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut items = Vec::new();
    for row in rows {
        let (start, json) = row?;
        let parsed: Vec<PreglossItem> = serde_json::from_str(&json).unwrap_or_default();
        items.extend(parsed.into_iter().map(|item| (start, item)));
    }
    Ok(items)
}

fn visible_for(db: &Db, book_id: &str, section_index: i64) -> AppResult<Vec<VisiblePregloss>> {
    let (items, estimate, overrides) = {
        let conn = db.reader();
        (
            cached_items(&conn, book_id, section_index)?,
            load_estimate(&conn)?,
            overrides(&conn)?,
        )
    };
    let forms = FormIndex::new(db);
    Ok(select(items, &estimate, &overrides, |lemma| {
        lookup_with(&forms, lemma)
            .ok()
            .flatten()
            .map(|entry| entry.rank)
    }))
}

/// The glosses to draw for one section, from the local cache only — never
/// calls a model. Re-run after every piece of feedback.
#[tauri::command]
pub fn pregloss_visible(
    book_id: String,
    section_index: i64,
    db: State<'_, Db>,
) -> AppResult<Vec<VisiblePregloss>> {
    visible_for(&db, &book_id, section_index)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackSource {
    /// "I know this" on a pregloss card. Strong evidence; also a per-word
    /// override.
    KnowButton,
    /// "I don't know this", or a lookup of a word nothing glossed. Strong
    /// evidence the other way; also an override.
    Lookup,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackInput {
    pub lemma: String,
    pub kind: PreglossKind,
    /// CEFR level of the sense, when the feedback is about a pregloss item.
    pub level: Option<String>,
    pub known: bool,
    pub source: FeedbackSource,
    pub book_id: Option<String>,
}

fn record_feedback(db: &Db, input: &FeedbackInput) -> AppResult<Estimate> {
    let lemma = lemma_key(&input.lemma);
    if lemma.is_empty() {
        return Err(AppError::Other("PREGLOSS_EMPTY_LEMMA".to_string()));
    }
    let rank = lookup_with(&FormIndex::new(db), &lemma)
        .ok()
        .flatten()
        .map(|entry| entry.rank);
    let item = PreglossItem {
        quote: lemma.clone(),
        lemma: lemma.clone(),
        kind: input.kind,
        level: input.level.clone().unwrap_or_else(|| "C1".to_string()),
        key: false,
        gloss: String::new(),
    };
    let difficulty = item_difficulty(&item, rank);
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let mut estimate = load_estimate(&conn)?;
    estimate.update(difficulty, input.known, 1.0);
    save_estimate(&conn, &estimate)?;
    let source = match input.source {
        FeedbackSource::KnowButton => "know_button",
        FeedbackSource::Lookup => "lookup",
    };
    conn.execute(
        "INSERT INTO pregloss_feedback (lemma, sense, known, source, book_id, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(lemma, sense) DO UPDATE SET known = ?3, source = ?4, book_id = ?5, updated_at = ?6",
        params![
            lemma,
            sense_key(input.kind),
            input.known as i64,
            source,
            input.book_id,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    Ok(estimate)
}

/// Records "I know this" / "I don't know this". Moves the internal estimate
/// and pins this word (this sense) for every book. Never touches the
/// reader's declared level.
#[tauri::command]
pub fn pregloss_feedback(input: FeedbackInput, db: State<'_, Db>) -> AppResult<()> {
    record_feedback(&db, &input).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn item(lemma: &str, kind: PreglossKind, level: &str) -> PreglossItem {
        PreglossItem {
            quote: lemma.to_string(),
            lemma: lemma.to_string(),
            kind,
            level: level.to_string(),
            key: false,
            gloss: "释义".to_string(),
        }
    }

    fn ranks(lemma: &str) -> Option<u32> {
        match lemma {
            "house" => Some(300),
            "spring" => Some(1_500),
            "gaunt" => Some(14_000),
            "ledger" => Some(9_000),
            _ => None,
        }
    }

    fn settled(level: &str) -> Estimate {
        Estimate {
            evidence: COLD_START_EVIDENCE,
            ..Estimate::seeded(level)
        }
    }

    fn shown(
        items: Vec<PreglossItem>,
        estimate: &Estimate,
        overrides: &HashMap<(String, String), bool>,
    ) -> Vec<String> {
        select(
            items.into_iter().map(|item| (Some(0), item)),
            estimate,
            overrides,
            ranks,
        )
        .into_iter()
        .map(|visible| format!("{}:{}", visible.lemma, sense_key(visible.kind)))
        .collect()
    }

    #[test]
    fn common_words_are_left_alone_and_rare_ones_glossed() {
        let none = HashMap::new();
        let result = shown(
            vec![
                item("house", PreglossKind::NewWord, "A1"),
                item("gaunt", PreglossKind::NewWord, "C1"),
                item("spring", PreglossKind::RareSense, "B2"),
                item("put up with", PreglossKind::Idiom, "B2"),
            ],
            &settled("B1"),
            &none,
        );
        assert_eq!(result, vec!["gaunt:", "spring:rare", "put up with:idiom"]);
    }

    #[test]
    fn frequency_beats_the_models_level_for_plain_words() {
        // The model calls "ledger" C1, but at rank 9 000 a B2 reader knows it.
        let none = HashMap::new();
        assert!(shown(
            vec![item("ledger", PreglossKind::NewWord, "C1")],
            &settled("B2"),
            &none
        )
        .is_empty());
        // A word the table does not know falls back to the model's level.
        assert_eq!(
            shown(
                vec![item("crapulous", PreglossKind::NewWord, "C2")],
                &settled("B2"),
                &none
            ),
            vec!["crapulous:"]
        );
    }

    #[test]
    fn feedback_overrides_per_sense() {
        let mut overrides = HashMap::new();
        overrides.insert(("gaunt".to_string(), String::new()), true);
        overrides.insert(("house".to_string(), String::new()), false);
        let result = shown(
            vec![
                item("gaunt", PreglossKind::NewWord, "C1"),
                item("Gaunt", PreglossKind::RareSense, "C1"),
                item("house", PreglossKind::NewWord, "A1"),
            ],
            &settled("B1"),
            &overrides,
        );
        // Knowing the plain word does not hide its uncommon sense.
        assert_eq!(result, vec!["Gaunt:rare", "house:"]);
    }

    #[test]
    fn cold_start_glosses_a_little_more() {
        let fresh = Estimate::seeded("B1");
        assert!(fresh.effective() < fresh.theta);
        assert_eq!(settled("B1").effective(), settled("B1").theta);
    }

    #[test]
    fn evidence_moves_theta_and_steps_shrink() {
        let mut estimate = settled("B1");
        let start = estimate.theta;
        let hard = (14_000f64).ln();
        estimate.update(hard, true, 1.0);
        let first = estimate.theta - start;
        assert!(first > 0.0);
        let before = estimate.theta;
        estimate.update(hard, true, 1.0);
        assert!(estimate.theta - before < first);
        let before = estimate.theta;
        estimate.update((2_000f64).ln(), false, 1.0);
        assert!(estimate.theta < before);
        for _ in 0..500 {
            estimate.update(0.0, false, 1.0);
        }
        assert_eq!(estimate.theta, MIN_THETA);
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    #[test]
    fn feedback_is_stored_and_never_touches_the_declared_level() {
        let (_dir, db) = setup();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('cefr_level', 'B1')
                 ON CONFLICT(key) DO UPDATE SET value = 'B1'",
                [],
            )
            .unwrap();
        }
        let seeded = load_estimate(&db.reader()).unwrap();
        let input = FeedbackInput {
            lemma: "Gaunt".to_string(),
            kind: PreglossKind::NewWord,
            level: Some("C1".to_string()),
            known: true,
            source: FeedbackSource::KnowButton,
            book_id: None,
        };
        let after = record_feedback(&db, &input).unwrap();
        assert!(after.theta > seeded.theta);
        let conn = db.reader();
        assert_eq!(load_estimate(&conn).unwrap(), after);
        assert_eq!(
            overrides(&conn)
                .unwrap()
                .get(&("gaunt".to_string(), String::new())),
            Some(&true)
        );
        let level: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'cefr_level'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(level, "B1");
    }
}
