//! Fills in `source_sha256` for books imported before Lantern kept it
//! (migration 018), so that the same file opened or imported again is found
//! on the shelf for them too (`import::do_import_from_path`), instead of
//! coming in as a second copy.
//!
//! - **EPUB and PDF only.** A book Lantern prepares (a TXT made readable, a
//!   MOBI converted) ties its preparation to this hash, and a changed hash
//!   would start it over; the oldest books are EPUB and PDF anyway (text books
//!   came with migration 020, after the hash).
//! - **The hash nobody else sees change.** It is of the book's own copy of
//!   the file it was imported from (`source_file_path`, else `file_path`),
//!   which is the file the AI index and the difficulty count already hash for
//!   a book without one (`ai::grounding::source`), so neither finds its book
//!   changed.
//! - **No lock held while hashing.** The pending list is read and let go,
//!   each file is hashed with no lock held, and each hash is one short write
//!   that only fills an empty column: a hash that arrived meanwhile stays.
//! - **Only files that are here.** An iCloud file not downloaded, or a book
//!   the cloud drive has not brought down, is skipped, never downloaded for
//!   this (`icloud::file_readability` asks before it reads).
//! - **This device only.** No sync event and no `updated_at` change: every
//!   device hashes its own copy, which is the same bytes, and the shelf's
//!   order does not move. A peer's snapshot that still has no hash empties
//!   the column again; the next launch fills it in again.
//! - **Resumable with no bookkeeping.** The pending set is the books still
//!   without a hash, so a run cut short loses nothing.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::params;

use super::format::source_sha256;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::icloud;

/// How long after launch the run starts. Startup is busy enough (migrations,
/// the library, sync); nothing here is urgent.
const STARTUP_DELAY: Duration = Duration::from_secs(30);

/// Pause between two books, so a large backlog reads as steady background
/// work rather than a burst of disk reads.
const BOOK_PAUSE: Duration = Duration::from_millis(100);

/// One run at a time, process-wide.
static RUNNING: AtomicBool = AtomicBool::new(false);

/// A book without a hash, and its own copy of its file (relative).
struct Pending {
    id: String,
    file: String,
}

/// The EPUB and PDF books without a hash, oldest first.
fn pending(db: &Db) -> AppResult<Vec<Pending>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, COALESCE(source_file_path, file_path) FROM books
         WHERE source_sha256 IS NULL
           AND LOWER(COALESCE(source_format, format)) IN ('epub', 'pdf')
           AND LOWER(COALESCE(render_format, source_format, format)) IN ('epub', 'pdf')
         ORDER BY created_at, id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(Pending {
            id: row.get(0)?,
            file: row.get(1)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

/// The hash of the book's file, or `None` when it is not here to read.
fn hash_if_here(db: &Db, book: &Pending) -> Option<String> {
    let path = db.resolve_path(&book.file).ok()?;
    if icloud::file_readability(&path) != icloud::FileAvailability::Available {
        return None;
    }
    source_sha256(&path)
        .inspect_err(|error| log::debug!("source hashes: {} not read: {error}", book.id))
        .ok()
}

/// Hashes every pending book whose file is here, `pause` apart, and returns
/// how many it filled in.
pub(crate) fn run(db: &Db, pause: Duration) -> AppResult<usize> {
    let mut filled = 0;
    for (index, book) in pending(db)?.iter().enumerate() {
        if index > 0 {
            std::thread::sleep(pause);
        }
        let Some(sha256) = hash_if_here(db, book) else {
            continue;
        };
        let conn = db.conn.lock().map_err(|error| AppError::Other(error.to_string()))?;
        filled += conn.execute(
            "UPDATE books SET source_sha256 = ?1 WHERE id = ?2 AND source_sha256 IS NULL",
            params![sha256, book.id],
        )?;
    }
    Ok(filled)
}

/// Starts one run in the background, some way into the session. Called from
/// `lib.rs`'s `setup`, unconditionally: there is nothing to spend and nothing
/// for the reader to switch off.
pub fn spawn_on_start(db: Db) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(STARTUP_DELAY);
        match run(&db, BOOK_PAUSE) {
            Ok(0) => {}
            Ok(count) => log::info!("source hashes: filled in {count} older book(s)"),
            Err(error) => log::warn!("source hashes: run stopped: {error}"),
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::books::{do_import_from_path, Imported};
    use crate::sync::writer::SyncWriter;
    use std::fs;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    /// A book as the oldest versions left it: no source columns at all.
    fn insert_old_book(db: &Db, id: &str, format: &str, file_path: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
                 VALUES (?1, 'Book', 'Author', ?2, ?3, 'reading', 10, 1, 7)",
                params![id, file_path, format],
            )
            .unwrap();
    }

    fn stored_hash(db: &Db, id: &str) -> Option<String> {
        db.reader()
            .query_row("SELECT source_sha256 FROM books WHERE id = ?1", params![id], |row| row.get(0))
            .unwrap()
    }

    fn put(dir: &TempDir, relative: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = dir.path().join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn an_old_book_gets_the_hash_of_its_file() {
        let (dir, db) = setup();
        let file = put(&dir, "books/old.epub", b"an old epub");
        insert_old_book(&db, "old", "epub", "books/old.epub");

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 1);
        assert_eq!(stored_hash(&db, "old"), Some(source_sha256(&file).unwrap()));
        // Nothing else moves: not its place on the shelf, not a second run.
        let updated_at: i64 = db
            .reader()
            .query_row("SELECT updated_at FROM books WHERE id = 'old'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(updated_at, 7);
        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
    }

    /// The point of it: the same file opened again finds the old book.
    #[test]
    fn the_same_file_then_finds_the_old_book() {
        let (dir, db) = setup();
        let sync = SyncWriter::new("dev-A".to_string());
        put(&dir, "books/old.pdf", b"%PDF-1.4 an old pdf");
        insert_old_book(&db, "old", "pdf", "books/old.pdf");
        let again = put(&dir, "downloads/old (1).pdf", b"%PDF-1.4 an old pdf");
        run(&db, Duration::ZERO).unwrap();

        match do_import_from_path(again.to_str().unwrap(), &db, &sync).unwrap() {
            Imported::OnShelf(book) => assert_eq!(book.id, "old"),
            Imported::New(book) => panic!("imported a second copy: {}", book.id),
        }
    }

    #[test]
    fn a_book_whose_file_is_not_here_waits() {
        let (dir, db) = setup();
        insert_old_book(&db, "missing", "epub", "books/missing.epub");
        put(&dir, "books/.evicted.epub.icloud", b"placeholder");
        insert_old_book(&db, "evicted", "epub", "books/evicted.epub");

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "missing"), None);
        assert_eq!(stored_hash(&db, "evicted"), None);
    }

    /// A prepared book's preparation is tied to its hash; it is left as it is.
    #[test]
    fn a_book_lantern_prepares_is_left_alone() {
        let (dir, db) = setup();
        put(&dir, "books/old.azw3", b"a mobi");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, source_format, render_format,
                                    source_file_path, status, progress, created_at, updated_at)
                 VALUES ('mobi', 'Book', 'Author', 'books/old.azw3', 'mobi', 'mobi', 'epub',
                         'books/old.azw3', 'reading', 0, 1, 1)",
                [],
            )
            .unwrap();

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "mobi"), None);
    }

    /// A hash that is there already, from the import or another device, stays.
    #[test]
    fn a_hash_already_there_stays() {
        let (dir, db) = setup();
        put(&dir, "books/new.epub", b"a newer epub");
        insert_old_book(&db, "new", "epub", "books/new.epub");
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET source_sha256 = ?1 WHERE id = 'new'", params!["ab".repeat(32)])
            .unwrap();

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "new"), Some("ab".repeat(32)));
    }
}
