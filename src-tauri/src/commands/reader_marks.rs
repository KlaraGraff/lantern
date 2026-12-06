//! What the reader page needs to keep its marks current without re-reading
//! whole lists: the rows that one word can touch, and a cheap stamp that says
//! whether any of the lists the page holds has changed at all.
//!
//! Both commands read through the same query functions as the list commands
//! the page loads at open (`list_highlights`, `list_vocab_words`,
//! `list_lookup_occurrence_marks`, `list_notes` with `anchor_kind =
//! "selection"`, `list_word_marks`, `list_word_mark_exceptions`), so a row
//! returned here is exactly the row the list would hold. See
//! docs/impls/archive/reader-incremental-decorations.md §2 and §7.

use std::collections::BTreeSet;

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tauri::State;

use crate::commands::vocab::{query_vocab_words_including_watchlist, VocabWord};
use crate::commands::word_marks::{
    list_lookup_occurrence_marks_inner, query_word_mark_exceptions, query_word_marks,
    LookupOccurrenceMark, WordMarkException, WordMarkRule, MARKED_WORD_UNAIDED_SQL,
};
use crate::db::Db;
use crate::error::AppResult;
use crate::sync::events::normalize_learning_term;
use crate::sync::validation::validate_entity_id;

/// Every row of the page's lists that a change to `word` can have touched.
///
/// The page drops its own rows for these keys and puts these in their place:
/// vocabulary rows whose `word`, ASCII-lowercased, is in `vocab_keys` (the
/// match the vocabulary writers use — `word COLLATE NOCASE`), and rule,
/// exception and lookup-mark rows whose `normalized_word` is in `keys`.
#[derive(Debug, Serialize)]
pub struct ReaderMarksForWord {
    pub keys: Vec<String>,
    pub vocab_keys: Vec<String>,
    pub vocab: Vec<VocabWord>,
    pub lookup_marks: Vec<LookupOccurrenceMark>,
    pub rules: Vec<WordMarkRule>,
    pub exceptions: Vec<WordMarkException>,
}

/// SQLite's NOCASE folds ASCII only; the page folds the same way.
fn nocase(value: &str) -> String {
    value.to_ascii_lowercase()
}

/// The word, plus every form that shares a `word_forms` row with it in either
/// direction. A rule on "run" with form matching on covers "ran", so an
/// exception on "ran" goes live or dead with the rule.
fn normalized_keys(db: &Db, word: &str) -> AppResult<BTreeSet<String>> {
    let base = normalize_learning_term(word);
    let mut keys = BTreeSet::new();
    if base.is_empty() {
        return Ok(keys);
    }
    keys.insert(base.clone());
    let conn = db.reader();
    let mut statement = conn.prepare("SELECT normalized_word, forms FROM word_forms")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let head: String = row.get(0)?;
        let forms_json: String = row.get(1)?;
        let forms: Vec<String> = serde_json::from_str(&forms_json).unwrap_or_default();
        let head = normalize_learning_term(&head);
        let family: Vec<String> = forms
            .iter()
            .map(|form| normalize_learning_term(form))
            .collect();
        if head == base || family.contains(&base) {
            keys.insert(head);
            keys.extend(family.into_iter().filter(|form| !form.is_empty()));
        }
    }
    Ok(keys)
}

pub(crate) fn reader_marks_for_word_inner(
    db: &Db,
    book_id: &str,
    word: &str,
) -> AppResult<ReaderMarksForWord> {
    validate_entity_id(book_id)?;
    let keys = normalized_keys(db, word)?;
    let vocab_keys: BTreeSet<String> =
        [nocase(word.trim()), nocase(&normalize_learning_term(word))]
            .into_iter()
            .filter(|key| !key.is_empty())
            .collect();
    let vocab = query_vocab_words_including_watchlist(db, book_id)?
        .into_iter()
        .filter(|row| vocab_keys.contains(&nocase(&row.word)))
        .collect();
    let lookup_marks = {
        let conn = db.reader();
        list_lookup_occurrence_marks_inner(&conn, book_id)?
    }
    .into_iter()
    .filter(|mark| keys.contains(&mark.normalized_word))
    .collect();
    let rules = query_word_marks(db, book_id)?
        .into_iter()
        .filter(|rule| keys.contains(&rule.normalized_word))
        .collect();
    let exceptions = query_word_mark_exceptions(db, book_id)?
        .into_iter()
        .filter(|exception| keys.contains(&exception.normalized_word))
        .collect();
    Ok(ReaderMarksForWord {
        keys: keys.into_iter().collect(),
        vocab_keys: vocab_keys.into_iter().collect(),
        vocab,
        lookup_marks,
        rules,
        exceptions,
    })
}

#[tauri::command(async)]
pub fn reader_marks_for_word(
    book_id: String,
    word: String,
    db: State<'_, Db>,
) -> AppResult<ReaderMarksForWord> {
    reader_marks_for_word_inner(&db, &book_id, &word)
}

/// The book's version and the word forms' version (`reader_mark_versions`,
/// migration 087): triggers move them on every insert, update and delete of
/// a row the six lists read, whoever writes it. A sum of `updated_at` used to
/// stand in for them and missed a row added and changed in one millisecond.
pub(crate) fn reader_marks_revision_inner(db: &Db, book_id: &str) -> AppResult<String> {
    validate_entity_id(book_id)?;
    let conn = db.reader();
    let version = |scope: &str| -> AppResult<i64> {
        Ok(conn
            .query_row(
                "SELECT version FROM reader_mark_versions WHERE scope = ?1",
                params![scope],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0))
    };
    let mut parts = vec![
        format!("book:{}", version(book_id)?),
        format!("forms:{}", version("*")?),
    ];
    // A lookup mark's fade has three steps, decided by unaided encounters
    // 0–1, 2–3 and 4+. Capping each word at 4 makes this sum move only when a
    // mark may change step — not on every page the reader turns.
    let fade: i64 = conn.query_row(
        &format!("SELECT COALESCE(SUM(MIN(unaided, 4)), 0) FROM ({MARKED_WORD_UNAIDED_SQL})"),
        params![book_id],
        |row| row.get(0),
    )?;
    parts.push(format!("fade:{fade}"));
    Ok(parts.join("|"))
}

#[tauri::command(async)]
pub fn reader_marks_revision(book_id: String, db: State<'_, Db>) -> AppResult<String> {
    reader_marks_revision_inner(&db, &book_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::bookmarks::{
        add_highlight_inner, delete_highlights_inner, query_highlights, update_highlight_inner,
    };
    use crate::commands::lookup_history::{save_lookup_record_inner, LookupInput};
    use crate::commands::notes::{delete_notes_inner, query_notes, save_note_inner};
    use crate::commands::vocab::{
        add_vocab_word_inner, remove_vocab_word_inner, update_vocab_mastery_inner,
    };
    use crate::commands::word_marks::{
        ensure_lookup_occurrence_mark_inner, ensure_word_mark_rule_inner,
        set_lookup_occurrence_mark_inner, set_word_forms_inner, set_word_mark_exception_inner,
        set_word_mark_rule_enabled_inner,
    };
    use crate::sync::writer::SyncWriter;
    use serde_json::Value;
    use std::collections::BTreeMap;
    use tempfile::TempDir;

    const BOOK: &str = "book";

    fn setup() -> (TempDir, Db, SyncWriter) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = SyncWriter::new("dev-A".into());
        {
            let conn = db.conn.lock().unwrap();
            for id in [BOOK, "other"] {
                conn.execute(
                    "INSERT INTO books
                     (id, title, author, file_path, format, status, progress,
                      created_at, updated_at, updated_by_device)
                     VALUES (?1, 'Book', 'Author', 'books/b.epub', 'epub',
                             'unread', 0, 1, 1, 'dev-A')",
                    params![id],
                )
                .unwrap();
            }
        }
        (dir, db, sync)
    }

    /// The six lists the reader page holds, each keyed by row id.
    #[derive(Debug, Clone, PartialEq)]
    struct Lists {
        highlights: BTreeMap<String, Value>,
        notes: BTreeMap<String, Value>,
        vocab: BTreeMap<String, Value>,
        lookup_marks: BTreeMap<String, Value>,
        rules: BTreeMap<String, Value>,
        exceptions: BTreeMap<String, Value>,
    }

    fn keyed<T: Serialize>(rows: Vec<T>) -> BTreeMap<String, Value> {
        rows.into_iter()
            .map(|row| {
                let value = serde_json::to_value(row).unwrap();
                (value["id"].as_str().unwrap().to_string(), value)
            })
            .collect()
    }

    fn lists(db: &Db) -> Lists {
        let notes = query_notes(
            db,
            Some(BOOK),
            Some("selection"),
            None,
            None,
            None,
            None,
            None,
            500,
        )
        .unwrap()
        .notes;
        Lists {
            highlights: keyed(query_highlights(db, BOOK).unwrap()),
            notes: keyed(notes),
            vocab: keyed(query_vocab_words_including_watchlist(db, BOOK).unwrap()),
            lookup_marks: keyed({
                let conn = db.reader();
                list_lookup_occurrence_marks_inner(&conn, BOOK).unwrap()
            }),
            rules: keyed(query_word_marks(db, BOOK).unwrap()),
            exceptions: keyed(query_word_mark_exceptions(db, BOOK).unwrap()),
        }
    }

    fn changed_ids<'a>(
        before: &'a BTreeMap<String, Value>,
        after: &'a BTreeMap<String, Value>,
    ) -> Vec<&'a Value> {
        let mut changed = Vec::new();
        for (id, value) in before {
            if after.get(id) != Some(value) {
                changed.push(value);
            }
        }
        for (id, value) in after {
            if before.get(id) != Some(value) {
                changed.push(value);
            }
        }
        changed
    }

    /// The page replaces its rows for the returned keys with the returned
    /// rows. That must turn `before` into exactly `after`.
    fn assert_word_covers(db: &Db, before: &Lists, word: &str) {
        let after = lists(db);
        let answer = reader_marks_for_word_inner(db, BOOK, word).unwrap();
        assert_eq!(
            before.highlights, after.highlights,
            "a word change touched highlights"
        );
        assert_eq!(before.notes, after.notes, "a word change touched notes");

        let patch =
            |list: &BTreeMap<String, Value>, rows: Vec<Value>, owned: &dyn Fn(&Value) -> bool| {
                let mut patched: BTreeMap<String, Value> = list
                    .iter()
                    .filter(|(_, value)| !owned(value))
                    .map(|(id, value)| (id.clone(), value.clone()))
                    .collect();
                for row in rows {
                    patched.insert(row["id"].as_str().unwrap().to_string(), row);
                }
                patched
            };
        let vocab_owned = |value: &Value| {
            answer
                .vocab_keys
                .contains(&nocase(value["word"].as_str().unwrap()))
        };
        let word_owned = |value: &Value| {
            answer
                .keys
                .contains(&value["normalized_word"].as_str().unwrap().to_string())
        };
        let to_values = |rows: Vec<Value>| rows;
        let vocab_rows = to_values(
            answer
                .vocab
                .iter()
                .map(|row| serde_json::to_value(row).unwrap())
                .collect(),
        );
        let mark_rows = answer
            .lookup_marks
            .iter()
            .map(|row| serde_json::to_value(row).unwrap())
            .collect();
        let rule_rows = answer
            .rules
            .iter()
            .map(|row| serde_json::to_value(row).unwrap())
            .collect();
        let exception_rows = answer
            .exceptions
            .iter()
            .map(|row| serde_json::to_value(row).unwrap())
            .collect();

        for changed in changed_ids(&before.vocab, &after.vocab) {
            assert!(
                vocab_owned(changed),
                "vocab row {changed} changed outside {word:?}"
            );
        }
        assert_eq!(
            patch(&before.vocab, vocab_rows, &vocab_owned),
            after.vocab,
            "vocab after {word:?}"
        );
        assert_eq!(
            patch(&before.lookup_marks, mark_rows, &word_owned),
            after.lookup_marks,
            "lookup marks after {word:?}"
        );
        assert_eq!(
            patch(&before.rules, rule_rows, &word_owned),
            after.rules,
            "rules after {word:?}"
        );
        assert_eq!(
            patch(&before.exceptions, exception_rows, &word_owned),
            after.exceptions,
            "exceptions after {word:?}"
        );
    }

    fn lookup(db: &Db, sync: &SyncWriter, text: &str, cfi: &str) {
        save_lookup_record_inner(
            LookupInput {
                book_id: BOOK.into(),
                lookup_text: text.into(),
                context_sentence: Some(format!("A sentence with {text}.")),
                chapter: Some("One".into()),
                cfi: Some(cfi.into()),
                definition: "a meaning".into(),
                context_explanation: None,
                result_json: None,
                provider_profile_id: None,
                model: None,
            },
            db,
            sync,
        )
        .unwrap();
    }

    /// Every write on the lookup path, followed by the word the page puts in
    /// its notification for it.
    #[test]
    fn the_word_in_a_notification_covers_every_list_change_it_causes() {
        let (_dir, db, sync) = setup();
        set_word_forms_inner("run", vec!["ran".into(), "running".into()], None, &db).unwrap();

        // A first lookup files the word into the observation zone; the second
        // scores it. Case and edge punctuation differ from the stored row.
        for (text, cfi) in [
            ("Running", "epubcfi(/6/4!/4/2,/1:0,/1:7)"),
            ("running", "epubcfi(/6/4!/4/4,/1:0,/1:7)"),
            ("don't", "epubcfi(/6/4!/4/6,/1:0,/1:5)"),
            ("well-known", "epubcfi(/6/4!/4/8,/1:0,/1:10)"),
            ("\u{201c}Hello,", "epubcfi(/6/4!/4/10,/1:1,/1:6)"),
        ] {
            let before = lists(&db);
            lookup(&db, &sync, text, cfi);
            assert_word_covers(&db, &before, text);

            // With "mark matching words" on, the rule in force is what the
            // page names next; under form matching that can be another form.
            let before = lists(&db);
            let ensured =
                ensure_word_mark_rule_inner(BOOK, text, Some("lookup"), true, &db, &sync).unwrap();
            assert_word_covers(&db, &before, &ensured.rule.normalized_word);

            // Otherwise it is one lookup mark at this occurrence.
            let before = lists(&db);
            ensure_lookup_occurrence_mark_inner(BOOK, text, cfi, &db, &sync).unwrap();
            assert_word_covers(&db, &before, text);
        }

        // A dictionary glance can file a word into the observation zone.
        for _ in 0..4 {
            let before = lists(&db);
            crate::commands::dictionary_glance::record_dictionary_glance_inner(
                crate::commands::dictionary_glance::GlanceInput {
                    book_id: BOOK.into(),
                    word: "Glimpse".into(),
                    definition: "a look".into(),
                    context_sentence: None,
                    cfi: Some("epubcfi(/6/4!/4/14,/1:0,/1:7)".into()),
                },
                &db,
                &sync,
            )
            .unwrap();
            assert_word_covers(&db, &before, "Glimpse");
        }

        // Looked up as "ran" while a rule on "run" covers it by form.
        let before = lists(&db);
        let ensured =
            ensure_word_mark_rule_inner(BOOK, "ran", Some("lookup"), true, &db, &sync).unwrap();
        assert_word_covers(&db, &before, &ensured.rule.normalized_word);

        // An exception on a form goes dead with its rule; the rule's word must
        // bring the form's exception along.
        let before = lists(&db);
        set_word_mark_exception_inner(
            BOOK,
            "ran",
            "epubcfi(/6/4!/4/12,/1:0,/1:3)",
            true,
            true,
            &db,
            &sync,
        )
        .unwrap();
        assert_word_covers(&db, &before, "ran");
        let before = lists(&db);
        set_word_mark_rule_enabled_inner(BOOK, "running", false, None, &db, &sync).unwrap();
        assert_word_covers(&db, &before, "running");

        // Collecting a word and changing its tier.
        let before = lists(&db);
        let added = add_vocab_word_inner(
            Some(BOOK),
            "Ran",
            "past of run",
            None,
            None,
            Some("epubcfi(/6/4!/4/12,/1:0,/1:3)".into()),
            None,
            None,
            None,
            &db,
            &sync,
        )
        .unwrap();
        assert_word_covers(&db, &before, "Ran");
        let before = lists(&db);
        update_vocab_mastery_inner(&added.id, "learning", None, &db, &sync).unwrap();
        assert_word_covers(&db, &before, "Ran");
        let before = lists(&db);
        remove_vocab_word_inner(&added.id, &db, &sync).unwrap();
        assert_word_covers(&db, &before, "Ran");
    }

    #[test]
    fn a_word_answer_never_reaches_another_book() {
        let (_dir, db, sync) = setup();
        add_vocab_word_inner(
            Some("other"),
            "alone",
            "x",
            None,
            None,
            None,
            None,
            None,
            None,
            &db,
            &sync,
        )
        .unwrap();
        ensure_word_mark_rule_inner("other", "alone", None, false, &db, &sync).unwrap();
        let answer = reader_marks_for_word_inner(&db, BOOK, "alone").unwrap();
        assert!(answer.vocab.is_empty() && answer.rules.is_empty());
    }

    fn exposure(db: &Db, word: &str, chapter: &str, encounters: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO reading_word_exposures
             (id, book_id, chapter, normalized_word, encounter_count,
              encounters_on_lookup_active_screen, first_seen_at, last_seen_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, 1, 1, 1, 1)",
            params![format!("{word}-{chapter}"), BOOK, chapter, word, encounters],
        )
        .unwrap();
    }

    /// Every change that alters one of the six lists moves the revision, and
    /// it moves for nothing else the page draws from.
    #[test]
    fn the_revision_moves_exactly_when_a_list_does() {
        let (_dir, db, sync) = setup();
        let mut last = (lists(&db), reader_marks_revision_inner(&db, BOOK).unwrap());
        let mut step = |label: &str, change: &dyn Fn()| {
            change();
            let now = (lists(&db), reader_marks_revision_inner(&db, BOOK).unwrap());
            assert_ne!(now.0, last.0, "{label}: the step did not change any list");
            assert_ne!(
                now.1, last.1,
                "{label}: the lists changed but the revision did not"
            );
            last = now;
        };

        let highlight = std::cell::RefCell::new(String::new());
        step("add highlight", &|| {
            *highlight.borrow_mut() =
                add_highlight_inner(BOOK, "epubcfi(/6/4!/4/2,/1:0,/1:4)", None, None, &db, &sync)
                    .unwrap()
                    .id;
        });
        step("recolour highlight", &|| {
            update_highlight_inner(&highlight.borrow(), "green", &db, &sync).unwrap();
        });
        step("delete highlight", &|| {
            delete_highlights_inner(&[highlight.borrow().clone()], &db, &sync).unwrap();
        });

        let note = std::cell::RefCell::new(String::new());
        step("add note", &|| {
            *note.borrow_mut() = save_note_inner(
                None,
                Some(BOOK.into()),
                "selection",
                None,
                "book",
                Some("epubcfi(/6/4!/4/2,/1:0,/1:4)".into()),
                Some("text".into()),
                "a note",
                &db,
                &sync,
            )
            .unwrap()
            .id;
        });
        step("move note", &|| {
            save_note_inner(
                Some(note.borrow().clone()),
                Some(BOOK.into()),
                "selection",
                None,
                "book",
                Some("epubcfi(/6/4!/4/4,/1:0,/1:4)".into()),
                Some("text".into()),
                "a note",
                &db,
                &sync,
            )
            .unwrap();
        });
        step("delete note", &|| {
            delete_notes_inner(&[note.borrow().clone()], &db, &sync).unwrap();
        });

        let word = std::cell::RefCell::new(String::new());
        step("collect word", &|| {
            *word.borrow_mut() = add_vocab_word_inner(
                Some(BOOK),
                "harbour",
                "port",
                None,
                None,
                Some("epubcfi(/6/4!/4/6,/1:0,/1:7)".into()),
                None,
                None,
                None,
                &db,
                &sync,
            )
            .unwrap()
            .id;
        });
        step("change tier", &|| {
            update_vocab_mastery_inner(&word.borrow(), "learning", None, &db, &sync).unwrap();
        });
        step("observe a lookup", &|| {
            lookup(&db, &sync, "quay", "epubcfi(/6/4!/4/8,/1:0,/1:4)")
        });
        step("forget word", &|| {
            remove_vocab_word_inner(&word.borrow(), &db, &sync).unwrap();
        });

        step("lookup mark", &|| {
            ensure_lookup_occurrence_mark_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/8,/1:0,/1:4)",
                &db,
                &sync,
            )
            .unwrap();
        });
        step("lookup mark off", &|| {
            set_lookup_occurrence_mark_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/8,/1:0,/1:4)",
                false,
                &db,
                &sync,
            )
            .unwrap();
        });
        step("lookup mark on", &|| {
            set_lookup_occurrence_mark_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/8,/1:0,/1:4)",
                true,
                &db,
                &sync,
            )
            .unwrap();
        });

        step("rule", &|| {
            ensure_word_mark_rule_inner(BOOK, "quay", Some("lookup"), false, &db, &sync).unwrap();
        });
        step("exception", &|| {
            set_word_mark_exception_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/8,/1:0,/1:4)",
                true,
                false,
                &db,
                &sync,
            )
            .unwrap();
        });
        step("exception lifted", &|| {
            set_word_mark_exception_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/8,/1:0,/1:4)",
                false,
                false,
                &db,
                &sync,
            )
            .unwrap();
        });
        step("rule off", &|| {
            set_word_mark_rule_enabled_inner(BOOK, "quay", false, None, &db, &sync).unwrap();
        });

        step("lookup mark again", &|| {
            ensure_lookup_occurrence_mark_inner(
                BOOK,
                "quay",
                "epubcfi(/6/4!/4/9,/1:0,/1:4)",
                &db,
                &sync,
            )
            .unwrap();
        });

        // Fade: 0–1 unaided encounters draw full, 2–3 faded, 4+ nothing.
        step("fade to faded", &|| exposure(&db, "quay", "One", 2));
        step("fade to gone", &|| exposure(&db, "quay", "Two", 2));

        // Reading on past "gone" changes nothing the page draws.
        let before = reader_marks_revision_inner(&db, BOOK).unwrap();
        exposure(&db, "quay", "Three", 9);
        assert_eq!(reader_marks_revision_inner(&db, BOOK).unwrap(), before);
        // Nor does anything in another book.
        add_highlight_inner(
            "other",
            "epubcfi(/6/4!/4/2,/1:0,/1:4)",
            None,
            None,
            &db,
            &sync,
        )
        .unwrap();
        ensure_word_mark_rule_inner("other", "quay", None, false, &db, &sync).unwrap();
        assert_eq!(reader_marks_revision_inner(&db, BOOK).unwrap(), before);
    }

    /// Each of the seven tables moves its version on insert, update and
    /// delete — written straight in SQL, as sync replay or another process
    /// would, not only through the commands.
    #[test]
    fn every_table_moves_the_revision_on_insert_update_and_delete() {
        let (_dir, db, sync) = setup();
        let cfi = "epubcfi(/6/4!/4/2,/1:0,/1:4)";
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        save_note_inner(
            None,
            Some(BOOK.into()),
            "selection",
            None,
            "book",
            Some(cfi.into()),
            Some("text".into()),
            "a note",
            &db,
            &sync,
        )
        .unwrap();
        add_vocab_word_inner(
            Some(BOOK),
            "harbour",
            "port",
            None,
            None,
            Some(cfi.into()),
            None,
            None,
            None,
            &db,
            &sync,
        )
        .unwrap();
        ensure_lookup_occurrence_mark_inner(BOOK, "quay", cfi, &db, &sync).unwrap();
        ensure_word_mark_rule_inner(BOOK, "quay", Some("lookup"), false, &db, &sync).unwrap();
        set_word_mark_exception_inner(BOOK, "quay", cfi, true, false, &db, &sync).unwrap();
        let tables = [
            "highlights",
            "notes",
            "vocab_words",
            "lookup_occurrence_marks",
            "word_mark_rules",
            "word_mark_exceptions",
        ];
        let write = |sql: &str| {
            db.conn.lock().unwrap().execute(sql, []).unwrap();
        };
        let revision = || reader_marks_revision_inner(&db, BOOK).unwrap();
        for table in tables {
            let before = revision();
            write(&format!(
                "UPDATE {table} SET updated_at = updated_at WHERE book_id = '{BOOK}'"
            ));
            let updated = revision();
            assert_ne!(updated, before, "{table}: update");
            // Take the rows out, then put the very same rows back.
            write(&format!(
                "CREATE TEMP TABLE saved AS SELECT * FROM {table} WHERE book_id = '{BOOK}'"
            ));
            write(&format!("DELETE FROM {table} WHERE book_id = '{BOOK}'"));
            let deleted = revision();
            assert_ne!(deleted, updated, "{table}: delete");
            write(&format!("INSERT INTO {table} SELECT * FROM saved"));
            write("DROP TABLE saved");
            assert_ne!(revision(), deleted, "{table}: insert");
        }
        // Word forms belong to no book, and still move every book's revision.
        let before = revision();
        write(
            "INSERT INTO word_forms (normalized_word, forms, updated_at) VALUES ('run', '[]', 1)",
        );
        let inserted = revision();
        assert_ne!(inserted, before, "word_forms: insert");
        write("UPDATE word_forms SET forms = '[\"ran\"]' WHERE normalized_word = 'run'");
        let updated = revision();
        assert_ne!(updated, inserted, "word_forms: update");
        write("DELETE FROM word_forms WHERE normalized_word = 'run'");
        assert_ne!(revision(), updated, "word_forms: delete");
    }

    /// Reading — screens recorded with their word exposures, progress
    /// written — leaves the book's revision alone, so getting focus back
    /// after reading on re-reads nothing.
    #[test]
    fn reading_a_page_leaves_the_revision_alone() {
        use crate::commands::books::do_update_reading_progress;
        use crate::commands::reading_behavior::{
            record_reading_behavior_batch_inner, ScreenExposureInput,
        };
        let (_dir, db, sync) = setup();
        let cfi = "epubcfi(/6/4!/4/2,/1:0,/1:4)";
        add_vocab_word_inner(
            Some(BOOK),
            "harbour",
            "port",
            None,
            None,
            Some(cfi.into()),
            None,
            None,
            None,
            &db,
            &sync,
        )
        .unwrap();
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        ensure_word_mark_rule_inner(BOOK, "quay", Some("lookup"), false, &db, &sync).unwrap();
        let before = reader_marks_revision_inner(&db, BOOK).unwrap();
        for page in 0..5 {
            record_reading_behavior_batch_inner(
                &[ScreenExposureInput {
                    book_id: BOOK.to_string(),
                    chapter: Some("Chapter 1".to_string()),
                    cfi: Some(format!("epubcfi(/6/4!/4/{})", 2 + page * 2)),
                    started_at: 1_000 + page * 60_000,
                    ended_at: 31_000 + page * 60_000,
                    operation_count: 1,
                    lookup_count: 0,
                    word_count: 3,
                    words: vec!["harbour".into(), "quiet".into(), "dusk".into()],
                    looked_up_words: Vec::new(),
                }],
                &db,
                &sync,
            )
            .unwrap();
            do_update_reading_progress(BOOK, (page as i32 + 1) * 10, Some(cfi), &db, &sync)
                .unwrap();
        }
        let after = reader_marks_revision_inner(&db, BOOK).unwrap();
        assert_eq!(
            after.split('|').next(),
            before.split('|').next(),
            "reading moved the book's version"
        );
    }

    /// A row added and changed within one millisecond keeps its `updated_at`;
    /// the revision moves anyway, and for a write from outside the commands
    /// (sync replay, the `lantern mcp` process) just the same.
    #[test]
    fn the_revision_moves_for_a_change_that_keeps_its_timestamp() {
        let (_dir, db, sync) = setup();
        let id = add_highlight_inner(BOOK, "epubcfi(/6/4!/4/2,/1:0,/1:4)", None, None, &db, &sync)
            .unwrap()
            .id;
        let before = reader_marks_revision_inner(&db, BOOK).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE highlights SET color = 'green' WHERE id = ?1",
                params![id],
            )
            .unwrap();
        let after = reader_marks_revision_inner(&db, BOOK).unwrap();
        assert_ne!(after, before);
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE word_forms SET updated_at = updated_at", [])
            .unwrap();
        // No forms yet: an update touching no row moves nothing.
        assert_eq!(reader_marks_revision_inner(&db, BOOK).unwrap(), after);
    }

    fn version_of(db: &Db, scope: &str) -> Option<i64> {
        db.reader()
            .query_row(
                "SELECT version FROM reader_mark_versions WHERE scope = ?1",
                params![scope],
                |row| row.get(0),
            )
            .optional()
            .unwrap()
    }

    fn import_event(id: &str, n: u32) -> crate::sync::events::Event {
        use crate::sync::events::{BookImportPayload, Event, EventBody, EVENT_SCHEMA_VERSION};
        Event {
            id: format!("01HYZX00000000000000000{n:03}"),
            ts: 1_714_770_000_000 + i64::from(n),
            device: "dev-B".into(),
            v: EVENT_SCHEMA_VERSION,
            body: EventBody::BookImport(BookImportPayload {
                id: id.into(),
                title: "Synced".into(),
                author: "Author".into(),
                description: None,
                cover_path: None,
                file_path: format!("books/{id}.epub"),
                format: "epub".into(),
                source_format: None,
                render_format: None,
                source_file_path: None,
                source_sha256: None,
                conversion_version: 0,
                genre: None,
                pages: None,
            }),
            extra: serde_json::Map::new(),
        }
    }

    /// Every way a book arrives leaves it a version row: books already there
    /// when the migration ran, an import, a replayed sync event and an
    /// applied snapshot. And a mark written for a book without one (none of
    /// the above should allow it) is still written.
    #[test]
    fn every_book_has_a_version_row() {
        use rusqlite::Connection;
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_up_to(&conn, 87).unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('before', 'B', 'A', 'books/b.epub', 'epub', 'unread', 0, 1, 1)",
            [],
        )
        .unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let migrated: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM books WHERE id NOT IN (SELECT scope FROM reader_mark_versions)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            migrated, 0,
            "a book from before the migration has no version row"
        );

        let (dir, db, sync) = setup();
        let source = dir.path().join("imported.txt");
        std::fs::write(&source, "Chapter 1\n\nFirst paragraph.").unwrap();
        let book =
            crate::commands::books::do_import_text(source.to_str().unwrap(), "txt", &db, &sync)
                .unwrap();
        assert_eq!(version_of(&db, &book.id), Some(0), "import");

        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            crate::sync::merge::apply_event(&tx, &import_event("replayed", 1)).unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(version_of(&db, "replayed"), Some(0), "replayed event");

        let snapshot = crate::sync::snapshot::Snapshot::from_events(
            "dev-C",
            &[import_event("snapshotted", 2)],
        )
        .unwrap();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            snapshot.apply_peer(&tx, "dev-C").unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(version_of(&db, "snapshotted"), Some(0), "applied snapshot");

        db.conn
            .lock()
            .unwrap()
            .execute(
                "DELETE FROM reader_mark_versions WHERE scope = ?1",
                params![BOOK],
            )
            .unwrap();
        add_highlight_inner(BOOK, "epubcfi(/6/4!/4/2,/1:0,/1:4)", None, None, &db, &sync)
            .expect("a mark for a book without a version row");
        assert_eq!(version_of(&db, BOOK), None);
    }

    /// A book's version only goes up: writing the book row again (upsert,
    /// INSERT OR REPLACE) keeps it, and so does deleting the book and
    /// importing it again under the same id — a page that remembers an
    /// older revision can never be handed that same revision for new marks.
    #[test]
    fn a_books_version_never_goes_back() {
        let (_dir, db, sync) = setup();
        let cfi = "epubcfi(/6/4!/4/2,/1:0,/1:4)";
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        let version = version_of(&db, BOOK).unwrap();
        assert!(version >= 2);
        let write = |sql: &str| {
            db.conn.lock().unwrap().execute(sql, params![BOOK]).unwrap();
        };
        write(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES (?1, 'Again', 'Author', 'books/b.epub', 'epub', 'unread', 0, 2, 2)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title",
        );
        assert_eq!(version_of(&db, BOOK), Some(version), "upsert");
        write(
            "INSERT OR REPLACE INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES (?1, 'Replaced', 'Author', 'books/b.epub', 'epub', 'unread', 0, 3, 3)",
        );
        assert_eq!(version_of(&db, BOOK), Some(version), "insert or replace");
        let remembered = reader_marks_revision_inner(&db, BOOK).unwrap();
        write("DELETE FROM highlights WHERE book_id = ?1");
        write("DELETE FROM books WHERE id = ?1");
        assert!(
            version_of(&db, BOOK).unwrap() > version,
            "deleting the book's marks moved it"
        );
        write(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES (?1, 'Back', 'Author', 'books/b.epub', 'epub', 'unread', 0, 4, 4)",
        );
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        add_highlight_inner(BOOK, cfi, None, None, &db, &sync).unwrap();
        assert_ne!(
            reader_marks_revision_inner(&db, BOOK).unwrap(),
            remembered,
            "re-import"
        );
    }
}
