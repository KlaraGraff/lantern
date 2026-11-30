//! Which weave candidates to draw in a Chinese book, decided locally.
//!
//! The model's superset is cut down by the same internal estimate pregloss
//! uses (θ, `commands::pregloss_select`), the reader's per-word verdicts and
//! the vocabulary book:
//!
//! | priority | what | Chinese hint |
//! | --- | --- | --- |
//! | 0 | a word in the vocabulary book | never: recalling it is the point |
//! | 1 | a word the reader said they don't know | once per book |
//! | 2 | an edge word already used in an earlier chapter | once per book |
//! | 3 | a word at the reader's edge, easy enough to guess | once per book |
//! | 4 | a word the reader said they know | never |
//!
//! "Once per book" is the anchor: the first place the word was drawn keeps
//! the small Chinese hint above it, and nowhere else does. The page decides
//! where that is (it is the one that knows what fits a sentence) and claims it
//! here; first claim wins.
//!
//! One Chinese word maps to one English word for the whole book: the mapping
//! from the earliest chapter the model saw it in wins over later ones.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::pregloss_select::{
    lemma_key, level_rank, load_estimate, overrides, probability_known, Estimate,
};
use crate::commands::weave::{WeaveItem, PROMPT_VERSION};
use crate::db::Db;
use crate::error::AppResult;
use crate::word_frequency::{lookup_with, FormIndex};

/// Below this the reader probably cannot work the word out; above the upper
/// bound it is too easy to be worth the space.
const MIN_KNOWN: f64 = 0.2;
const MAX_KNOWN: f64 = 0.95;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisibleWeave {
    pub quote: String,
    pub english: String,
    pub lemma: String,
    pub level: String,
    pub priority: u8,
    pub guess: u8,
    pub in_vocab: bool,
    /// The anchor is in this section: draw the hint at this occurrence of
    /// `quote` (0-based, among all its occurrences in the section's text).
    pub gloss_ordinal: Option<i64>,
    /// No anchor anywhere yet: the first place the page draws it gets the
    /// hint, and the page claims it.
    pub needs_anchor: bool,
    pub chunk_char_start: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub quote: String,
    pub section_index: i64,
    pub ordinal: i64,
}

/// Everything `select` needs to know about the reader and the book.
pub struct Context<'a> {
    pub estimate: &'a Estimate,
    /// (lemma, sense) → known, from `pregloss_feedback`.
    pub overrides: &'a HashMap<(String, String), bool>,
    /// Lowercased vocabulary-book words.
    pub vocab: &'a HashSet<String>,
    /// Lemmas the book already drew in earlier sections.
    pub used_before: &'a HashSet<String>,
    pub anchors: &'a HashMap<String, Anchor>,
    pub section_index: i64,
}

fn difficulty(item: &WeaveItem, rank: Option<u32>) -> f64 {
    match rank {
        Some(rank) => (rank.max(1) as f64).ln(),
        None => level_rank(&item.level).ln(),
    }
}

fn priority(
    item: &WeaveItem,
    context: &Context<'_>,
    in_vocab: bool,
    rank: Option<u32>,
) -> Option<u8> {
    if in_vocab {
        return Some(0);
    }
    match context.overrides.get(&(item.lemma.clone(), String::new())) {
        Some(false) => return Some(1),
        Some(true) => return Some(4),
        None => {}
    }
    if item.guess >= 3 {
        return None;
    }
    let p = probability_known(context.estimate.effective(), difficulty(item, rank));
    if !(MIN_KNOWN..=MAX_KNOWN).contains(&p) {
        return None;
    }
    Some(if context.used_before.contains(&item.lemma) {
        2
    } else {
        3
    })
}

pub fn select(
    items: impl IntoIterator<Item = (Option<i64>, WeaveItem)>,
    context: &Context<'_>,
    rank_of: impl Fn(&str) -> Option<u32>,
) -> Vec<VisibleWeave> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter_map(|(chunk_char_start, item)| {
            if !seen.insert(item.quote.clone()) {
                return None;
            }
            let in_vocab = context.vocab.contains(&item.lemma)
                || context.vocab.contains(&item.english.to_lowercase());
            let priority = priority(&item, context, in_vocab, rank_of(&item.lemma))?;
            let hinted = !in_vocab && priority != 4;
            let anchor = context.anchors.get(&item.lemma);
            let gloss_ordinal = anchor
                .filter(|anchor| {
                    hinted
                        && anchor.section_index == context.section_index
                        && anchor.quote == item.quote
                })
                .map(|anchor| anchor.ordinal);
            Some(VisibleWeave {
                needs_anchor: hinted && anchor.is_none(),
                gloss_ordinal,
                in_vocab,
                priority,
                guess: item.guess,
                chunk_char_start,
                quote: item.quote,
                english: item.english,
                lemma: item.lemma,
                level: item.level,
            })
        })
        .collect()
}

/// Every cached item of the book, in reading order, tagged with its section
/// and its chunk's start.
fn book_items(conn: &Connection, book_id: &str) -> AppResult<Vec<(i64, Option<i64>, WeaveItem)>> {
    let mut statement = conn.prepare(
        "SELECT section_index, chunk_char_start, items_json FROM weave_cache
         WHERE book_id = ?1 AND prompt_version = ?2
         ORDER BY section_index, chunk_char_start",
    )?;
    let rows = statement.query_map(params![book_id, PROMPT_VERSION], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut items = Vec::new();
    for row in rows {
        let (section, start, json) = row?;
        let parsed: Vec<WeaveItem> = serde_json::from_str(&json).unwrap_or_default();
        items.extend(parsed.into_iter().map(|item| (section, start, item)));
    }
    Ok(items)
}

/// One section's items with the book-wide mapping applied, plus the lemmas
/// earlier sections drew.
pub fn section_items(
    book: Vec<(i64, Option<i64>, WeaveItem)>,
    section_index: i64,
) -> (Vec<(Option<i64>, WeaveItem)>, HashSet<String>) {
    let mut canonical: HashMap<String, WeaveItem> = HashMap::new();
    let mut used_before = HashSet::new();
    let mut here = Vec::new();
    for (section, start, item) in book {
        if section < section_index {
            used_before.insert(item.lemma.clone());
        }
        let mapped = canonical
            .entry(item.quote.clone())
            .or_insert_with(|| item.clone())
            .clone();
        if section == section_index {
            here.push((start, mapped));
        }
    }
    (here, used_before)
}

fn vocab_words(conn: &Connection) -> AppResult<HashSet<String>> {
    let mut statement = conn.prepare("SELECT DISTINCT lower(trim(word)) FROM vocab_words")?;
    let words = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<_, _>>()?;
    Ok(words)
}

fn anchors(conn: &Connection, book_id: &str) -> AppResult<HashMap<String, Anchor>> {
    let mut statement = conn.prepare(
        "SELECT lemma, quote, section_index, ordinal FROM weave_anchor WHERE book_id = ?1",
    )?;
    let rows = statement.query_map(params![book_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            Anchor {
                quote: row.get(1)?,
                section_index: row.get(2)?,
                ordinal: row.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(crate) fn visible_for(
    db: &Db,
    book_id: &str,
    section_index: i64,
) -> AppResult<Vec<VisibleWeave>> {
    let (book, estimate, overrides, vocab, anchors) = {
        let conn = db.reader();
        (
            book_items(&conn, book_id)?,
            load_estimate(&conn)?,
            overrides(&conn)?,
            vocab_words(&conn)?,
            anchors(&conn, book_id)?,
        )
    };
    let (items, used_before) = section_items(book, section_index);
    let context = Context {
        estimate: &estimate,
        overrides: &overrides,
        vocab: &vocab,
        used_before: &used_before,
        anchors: &anchors,
        section_index,
    };
    let forms = FormIndex::new(db);
    Ok(select(items, &context, |lemma| {
        lookup_with(&forms, lemma)
            .ok()
            .flatten()
            .map(|entry| entry.rank)
    }))
}

/// The weave items to draw in one section, from the local cache only —
/// never calls a model. Re-run after feedback or a vocabulary change.
#[tauri::command]
pub fn weave_visible(
    book_id: String,
    section_index: i64,
    db: State<'_, Db>,
) -> AppResult<Vec<VisibleWeave>> {
    visible_for(&db, &book_id, section_index)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorClaim {
    pub lemma: String,
    pub quote: String,
    pub ordinal: i64,
}

fn claim(db: &Db, book_id: &str, section_index: i64, claims: &[AnchorClaim]) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| crate::error::AppError::Other(error.to_string()))?;
    let now = chrono::Utc::now().timestamp_millis();
    for claim in claims {
        let lemma = lemma_key(&claim.lemma);
        if lemma.is_empty() || claim.quote.is_empty() || claim.ordinal < 0 {
            continue;
        }
        conn.execute(
            "INSERT OR IGNORE INTO weave_anchor
             (book_id, lemma, quote, section_index, ordinal, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                book_id,
                lemma,
                claim.quote,
                section_index,
                claim.ordinal,
                now
            ],
        )?;
    }
    Ok(())
}

/// Records where a word's once-per-book Chinese hint lives. First claim wins.
#[tauri::command]
pub fn weave_claim_anchors(
    book_id: String,
    section_index: i64,
    anchors: Vec<AnchorClaim>,
    db: State<'_, Db>,
) -> AppResult<()> {
    claim(&db, &book_id, section_index, &anchors)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn item(quote: &str, lemma: &str, level: &str, guess: u8) -> WeaveItem {
        WeaveItem {
            quote: quote.to_string(),
            english: lemma.to_string(),
            lemma: lemma.to_string(),
            level: level.to_string(),
            guess,
        }
    }

    fn ranks(lemma: &str) -> Option<u32> {
        match lemma {
            "door" => Some(300),
            "hesitate" => Some(3_000),
            "heavy" => Some(1_200),
            "quiet" => Some(1_800),
            "gaunt" => Some(14_000),
            _ => None,
        }
    }

    fn settled() -> Estimate {
        Estimate {
            evidence: 20,
            ..Estimate::seeded("B1")
        }
    }

    struct World {
        estimate: Estimate,
        overrides: HashMap<(String, String), bool>,
        vocab: HashSet<String>,
        used_before: HashSet<String>,
        anchors: HashMap<String, Anchor>,
    }

    impl World {
        fn new() -> Self {
            Self {
                estimate: settled(),
                overrides: HashMap::new(),
                vocab: HashSet::new(),
                used_before: HashSet::new(),
                anchors: HashMap::new(),
            }
        }

        fn run(&self, items: Vec<WeaveItem>, section_index: i64) -> Vec<VisibleWeave> {
            let context = Context {
                estimate: &self.estimate,
                overrides: &self.overrides,
                vocab: &self.vocab,
                used_before: &self.used_before,
                anchors: &self.anchors,
                section_index,
            };
            select(
                items.into_iter().map(|item| (Some(0), item)),
                &context,
                ranks,
            )
        }
    }

    fn summary(visible: &[VisibleWeave]) -> Vec<String> {
        visible
            .iter()
            .map(|item| format!("{}:{}", item.lemma, item.priority))
            .collect()
    }

    #[test]
    fn edge_words_are_woven_and_too_easy_or_too_hard_ones_left_alone() {
        let world = World::new();
        let visible = world.run(
            vec![
                item("门", "door", "A1", 1),
                item("犹豫", "hesitate", "B1", 1),
                item("憔悴", "gaunt", "C1", 1),
                item("沉重", "heavy", "A2", 3),
                item("安静", "quiet", "A2", 2),
            ],
            0,
        );
        assert_eq!(summary(&visible), vec!["hesitate:3", "quiet:3"]);
        assert!(visible
            .iter()
            .all(|item| item.needs_anchor && item.gloss_ordinal.is_none()));
    }

    #[test]
    fn vocabulary_words_always_come_first_and_never_carry_chinese() {
        let mut world = World::new();
        world.vocab.insert("gaunt".into());
        let visible = world.run(vec![item("憔悴", "gaunt", "C1", 3)], 0);
        assert_eq!(summary(&visible), vec!["gaunt:0"]);
        assert!(visible[0].in_vocab);
        assert!(!visible[0].needs_anchor);
        assert_eq!(visible[0].gloss_ordinal, None);
    }

    #[test]
    fn verdicts_and_earlier_chapters_reorder_the_rest() {
        let mut world = World::new();
        world
            .overrides
            .insert(("gaunt".into(), String::new()), false);
        world.overrides.insert(("door".into(), String::new()), true);
        world.used_before.insert("quiet".into());
        let visible = world.run(
            vec![
                item("憔悴", "gaunt", "C1", 3),
                item("门", "door", "A1", 1),
                item("安静", "quiet", "A2", 1),
            ],
            0,
        );
        assert_eq!(summary(&visible), vec!["gaunt:1", "door:4", "quiet:2"]);
        // A word the reader knows is drawn without a hint, so it needs no anchor.
        assert!(!visible[1].needs_anchor);
    }

    #[test]
    fn the_hint_stays_where_it_was_first_drawn() {
        let mut world = World::new();
        world.anchors.insert(
            "hesitate".into(),
            Anchor {
                quote: "犹豫".into(),
                section_index: 2,
                ordinal: 1,
            },
        );
        let here = world.run(vec![item("犹豫", "hesitate", "B1", 1)], 2);
        assert_eq!(here[0].gloss_ordinal, Some(1));
        assert!(!here[0].needs_anchor);
        let later = world.run(vec![item("犹豫", "hesitate", "B1", 1)], 3);
        assert_eq!(later[0].gloss_ordinal, None);
        assert!(!later[0].needs_anchor);
        // Another Chinese word for the same English shares the one hint.
        let synonym = world.run(vec![item("迟疑", "hesitate", "B1", 1)], 2);
        assert_eq!(synonym[0].gloss_ordinal, None);
        assert!(!synonym[0].needs_anchor);
    }

    #[test]
    fn one_chinese_word_keeps_one_english_word_for_the_whole_book() {
        let mut later = item("犹豫", "waver", "C1", 2);
        later.english = "waver".into();
        let book = vec![
            (0, Some(0), item("安静", "quiet", "A2", 1)),
            (1, Some(0), item("犹豫", "hesitate", "B1", 1)),
            (3, Some(0), later),
            (3, Some(500), item("沉重", "heavy", "A2", 1)),
        ];
        let (here, used_before) = section_items(book, 3);
        let english: Vec<_> = here.iter().map(|(_, item)| item.english.as_str()).collect();
        assert_eq!(english, vec!["hesitate", "heavy"]);
        assert_eq!(here[1].0, Some(500));
        assert!(used_before.contains("quiet") && used_before.contains("hesitate"));
        assert!(!used_before.contains("heavy"));
    }

    #[test]
    fn anchors_are_first_come_first_served() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('book1', '测试', '作者', 'books/test.epub', 'reading', 0, 0, 0)",
                [],
            )
            .unwrap();
        let claim_at = |section: i64, ordinal: i64| {
            claim(
                &db,
                "book1",
                section,
                &[AnchorClaim {
                    lemma: "Hesitate".into(),
                    quote: "犹豫".into(),
                    ordinal,
                }],
            )
            .unwrap();
        };
        claim_at(4, 2);
        claim_at(1, 0);
        let stored = anchors(&db.reader(), "book1").unwrap();
        assert_eq!(
            stored.get("hesitate"),
            Some(&Anchor {
                quote: "犹豫".into(),
                section_index: 4,
                ordinal: 2
            })
        );
    }
}
