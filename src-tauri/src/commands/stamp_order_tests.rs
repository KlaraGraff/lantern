//! Two writers on different threads change the same row at once. Sync keeps
//! the higher timestamp on every peer, so the local row must also end on the
//! write with the higher timestamp — which holds only if commit order and
//! timestamp order agree, i.e. each write takes its timestamp under the
//! write lock (`SyncWriter::with_tx_now`). Book status and progress have the
//! same test in `books::mutate::stamp_order_tests`; these cover vocabulary,
//! notes and highlights.

use std::sync::Arc;

use crate::db::Db;
use crate::sync::events::EventBody;
use crate::sync::writer::SyncWriter;

const ROUNDS: usize = 200;

fn setup() -> (tempfile::TempDir, Db, Arc<SyncWriter>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let sync = Arc::new(SyncWriter::new("dev-A".into()));
    sync.set_should_queue(true);
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO books(id, title, author, file_path, format, status, created_at, updated_at, updated_by_device)
             VALUES ('b1', 'T', 'A', 'books/t.epub', 'epub', 'reading', 1, 1, 'dev-A')",
            [],
        )
        .unwrap();
    (dir, db, sync)
}

/// Run `write(db, sync, thread, round)` on two threads at once.
fn race<F>(db: &Db, sync: &Arc<SyncWriter>, write: F)
where
    F: Fn(&Db, &SyncWriter, usize, usize) + Send + Sync + 'static,
{
    let write = Arc::new(write);
    let threads: Vec<_> = (0..2)
        .map(|thread| {
            let (db, sync, write) = (db.clone(), Arc::clone(sync), Arc::clone(&write));
            std::thread::spawn(move || {
                for round in 0..ROUNDS {
                    write(&db, &sync, thread, round);
                }
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
}

/// The published events in commit order, keeping those `pick` maps to a
/// value. Asserts their timestamps rise strictly, and returns the last
/// one's timestamp and value — what every peer ends on.
fn last_in_commit_order<T>(db: &Db, pick: impl Fn(EventBody) -> Option<T>) -> (i64, T) {
    let conn = db.conn.lock().unwrap();
    let mut statement = conn
        .prepare("SELECT ts, body_json FROM _pending_publish ORDER BY rowid")
        .unwrap();
    let rows: Vec<(i64, String)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let mut last: Option<(i64, T)> = None;
    let mut seen = 0;
    for (ts, body) in rows {
        let Some(value) = pick(serde_json::from_str::<EventBody>(&body).unwrap()) else {
            continue;
        };
        if let Some((before, _)) = &last {
            assert!(
                ts > *before,
                "committed at {ts} after a write stamped {before}"
            );
        }
        last = Some((ts, value));
        seen += 1;
    }
    assert_eq!(seen, 2 * ROUNDS, "every write publishes one event");
    last.unwrap()
}

#[test]
fn concurrent_vocab_writes_end_where_the_highest_timestamp_does() {
    let (_dir, db, sync) = setup();
    let word = crate::commands::vocab::add_vocab_word_inner(
        Some("b1"),
        "lantern",
        "灯笼",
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
    let id = word.id.clone();
    race(&db, &sync, move |db, sync, thread, _| {
        let mastery = if thread == 0 { "learning" } else { "mastered" };
        crate::commands::vocab::update_vocab_mastery_inner(&id, mastery, None, db, sync).unwrap();
    });

    let (ts, mastery) = last_in_commit_order(&db, |event| match event {
        EventBody::VocabMasterySet { mastery, .. } => Some(mastery),
        _ => None,
    });
    let local: (String, i64) = db
        .reader()
        .query_row(
            "SELECT mastery, updated_at FROM vocab_words WHERE id = ?1",
            [&word.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(local, (mastery, ts));
}

#[test]
fn concurrent_note_writes_end_where_the_highest_timestamp_does() {
    let (_dir, db, sync) = setup();
    let id = uuid::Uuid::new_v4().to_string();
    let note_id = id.clone();
    race(&db, &sync, move |db, sync, thread, round| {
        crate::commands::notes::save_note_inner(
            Some(note_id.clone()),
            Some("b1".into()),
            "position",
            None,
            "book",
            Some("epubcfi(/6/4!)".into()),
            None,
            &format!("thread {thread} round {round}"),
            db,
            sync,
        )
        .unwrap();
    });

    let (ts, content) = last_in_commit_order(&db, |event| match event {
        EventBody::NoteUpsert(note) => Some(note.content),
        _ => None,
    });
    let local: (String, i64) = db
        .reader()
        .query_row(
            "SELECT content, updated_at FROM notes WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(local, (content, ts));
}

#[test]
fn concurrent_highlight_writes_end_where_the_highest_timestamp_does() {
    let (_dir, db, sync) = setup();
    let highlight = crate::commands::bookmarks::add_highlight_inner(
        "b1",
        "epubcfi(/6/2!/4/2,/1:0,/1:4)",
        None,
        Some("text".into()),
        &db,
        &sync,
    )
    .unwrap();
    let id = highlight.id.clone();
    race(&db, &sync, move |db, sync, thread, _| {
        let color = if thread == 0 { "yellow" } else { "blue" };
        crate::commands::bookmarks::update_highlight_inner(&id, color, db, sync).unwrap();
    });

    let (ts, color) = last_in_commit_order(&db, |event| match event {
        EventBody::HighlightColorSet { color, .. } => Some(color),
        _ => None,
    });
    let local: (String, i64) = db
        .reader()
        .query_row(
            "SELECT color, updated_at FROM highlights WHERE id = ?1",
            [&highlight.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(local, (color, ts));
}
