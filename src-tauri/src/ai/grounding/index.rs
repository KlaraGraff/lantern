use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::chunk::chunk_sections;
use super::segment::{segment_for_fts, SegmentMode};
use super::source::{extract_source_text, is_readable_format, resolve_grounding_source, BookSource};
use super::INDEX_VERSION;
use crate::background_jobs::{BackgroundJobs, JobKind, Priority};
use crate::commands::books::source_sha256;
use crate::db::Db;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexStatus {
    Ready,
    Building,
    Failed,
    Unsupported,
    Missing,
}

#[derive(Debug, Clone, Serialize)]
pub struct IndexDetails {
    pub status: IndexStatus,
    pub chunk_count: i64,
    pub index_version: Option<i64>,
    pub indexed_at: Option<i64>,
    pub error: Option<String>,
}

impl IndexStatus {
    /// The inverse of `as_db`, and public for the same reason: a caller that
    /// reads `book_index_state.status` as part of a wider query — the
    /// library-wide index scan does, to avoid one round trip per book —
    /// should decode it through this rather than compare string literals.
    pub fn from_db(value: &str) -> Self {
        match value {
            "ready" => Self::Ready,
            "building" => Self::Building,
            "failed" => Self::Failed,
            "unsupported" => Self::Unsupported,
            _ => Self::Missing,
        }
    }

    pub fn as_db(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Building => "building",
            Self::Failed => "failed",
            Self::Unsupported => "unsupported",
            Self::Missing => "missing",
        }
    }
}

pub fn index_status(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    let conn = db.reader();
    let state = conn
        .query_row(
            "SELECT status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(state
        .as_deref()
        .map(IndexStatus::from_db)
        .unwrap_or(IndexStatus::Missing))
}

pub fn index_details(db: &Db, book_id: &str) -> AppResult<IndexDetails> {
    let conn = db.reader();
    let state = conn
        .query_row(
            "SELECT status, chunk_count, index_version, indexed_at, error FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| {
                Ok(IndexDetails {
                    status: IndexStatus::from_db(&row.get::<_, String>("status")?),
                    chunk_count: row.get("chunk_count")?,
                    index_version: row.get("index_version")?,
                    indexed_at: row.get("indexed_at")?,
                    error: row.get("error")?,
                })
            },
        )
        .optional()?;
    Ok(state.unwrap_or(IndexDetails {
        status: IndexStatus::Missing,
        chunk_count: 0,
        index_version: None,
        indexed_at: None,
        error: None,
    }))
}

/// Return the source snapshot that the grounding index should represent.
///
/// PDF books may be transparently served from a verified OCR asset. In that
/// case the asset content hash, rather than the original PDF hash, is the
/// snapshot that protects citations and follow-up scope inheritance.
///
/// A conversion book indexed from the EPUB converted on this device (the
/// reader's switch, see `source::resolve_grounding_source`) is likewise
/// identified by that EPUB's hash, which is what `ensure_index` recorded.
pub fn current_source_sha256(db: &Db, book_id: &str) -> AppResult<Option<String>> {
    let source = {
        let conn = db.reader();
        conn.query_row(
            "SELECT file_path, source_file_path, COALESCE(source_format, format), source_sha256
             FROM books WHERE id = ?1",
            params![book_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?
    };
    let Some((file_path, source_file_path, source_format, stored_sha256)) = source else {
        return Ok(None);
    };

    if source_format.eq_ignore_ascii_case("pdf") {
        let data_dir = db
            .data_dir
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?
            .clone();
        let conn = db.reader();
        let resolved =
            crate::commands::ocr::resolver::resolve_active_asset(&conn, &data_dir, book_id)?;
        if let Some(hash) = resolved
            .content_sha256
            .filter(|hash| !hash.trim().is_empty())
        {
            return Ok(Some(hash));
        }
        if let Ok(hash) = source_sha256(&resolved.absolute_path) {
            if !hash.trim().is_empty() {
                return Ok(Some(hash));
            }
        }
        return Ok(stored_sha256.filter(|hash| !hash.trim().is_empty()));
    }

    if !is_readable_format(&source_format) {
        if let BookSource::Ready(source) = resolve_grounding_source(db, book_id)? {
            return Ok(source.sha256);
        }
    }

    if let Some(hash) = stored_sha256.filter(|hash| !hash.trim().is_empty()) {
        return Ok(Some(hash));
    }
    let path = db.resolve_path(source_file_path.as_deref().unwrap_or(&file_path))?;
    Ok(source_sha256(&path)
        .ok()
        .filter(|hash| !hash.trim().is_empty()))
}

/// Return the hash only when the stored index is ready for the current source.
/// A stale ready row is treated as unavailable until the normal index
/// scheduler rebuilds it.
pub fn ready_source_sha256(db: &Db, book_id: &str) -> AppResult<Option<String>> {
    let current = current_source_sha256(db, book_id)?;
    let state = {
        let conn = db.reader();
        conn.query_row(
            "SELECT source_sha256, status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
    };
    let Some((indexed, status)) = state else {
        return Ok(None);
    };
    if status != IndexStatus::Ready.as_db() {
        return Ok(None);
    }
    let Some(indexed) = indexed.filter(|hash| !hash.trim().is_empty()) else {
        return Ok(None);
    };
    Ok((current.as_deref() == Some(indexed.as_str())).then_some(indexed))
}

fn record_state(
    db: &Db,
    book_id: &str,
    source_sha256: Option<&str>,
    status: IndexStatus,
    chunk_count: i64,
    error: Option<&str>,
) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, error, indexed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(book_id) DO UPDATE SET source_sha256 = excluded.source_sha256,
             index_version = excluded.index_version, chunk_count = excluded.chunk_count,
             status = excluded.status, error = excluded.error, indexed_at = excluded.indexed_at",
        params![book_id, source_sha256, INDEX_VERSION, chunk_count, status.as_db(), error, now],
    )?;
    Ok(())
}

/// Shape of the full-text index, as this build writes it. Bump when the
/// column list or the segmentation changes; `ensure_fts_current` then
/// re-segments every chunk on the next retrieval.
///
/// Distinct from `INDEX_VERSION`, and the distinction is the whole point of
/// having two numbers. `INDEX_VERSION` says "the chunks themselves are
/// stale", and acting on it deletes `book_chunks` — which throws away every
/// `context_line`, each of which cost an AI call. This one says only "the
/// search index is stale", and acting on it rebuilds `book_chunks_fts` from
/// the chunks already on disk: no extraction, no network, no spend. Reach
/// for this one whenever the chunk text itself is still good.
const FTS_VERSION: i64 = 1;

/// Re-segment `book_chunks_fts` from `book_chunks` when the index shape has
/// moved on. Reads `book_chunks`; never writes it.
///
/// The steady-state cost is one primary-key lookup — the version matches and
/// the function returns. It runs the rebuild once per schema bump, on the
/// first retrieval after it, for the whole library at once rather than book
/// by book: `book_id` is UNINDEXED in FTS5, so "does this book have rows?"
/// is a full scan of the index, and asking it per book would cost more than
/// the one-time rebuild it is trying to avoid.
pub(crate) fn ensure_fts_current(conn: &mut Connection) -> AppResult<()> {
    let stored: Option<i64> = conn
        .query_row(
            "SELECT fts_version FROM fts_rebuild_state WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if stored == Some(FTS_VERSION) {
        return Ok(());
    }

    log::info!("grounding: rebuilding the full-text index at version {FTS_VERSION}");
    let chunks: Vec<(String, String, String, Option<String>)> = conn
        .prepare("SELECT id, book_id, text, context_line FROM book_chunks")?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;

    let transaction = conn.transaction()?;
    transaction.execute("DELETE FROM book_chunks_fts", [])?;
    for (id, book_id, text, context_line) in &chunks {
        let rowid = insert_fts_row(&transaction, id, book_id, text, context_line.as_deref())?;
        transaction.execute(
            "UPDATE book_chunks SET fts_rowid = ?1 WHERE id = ?2",
            params![rowid, id],
        )?;
    }
    transaction.execute(
        "INSERT INTO fts_rebuild_state (id, fts_version) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET fts_version = excluded.fts_version",
        params![FTS_VERSION],
    )?;
    transaction.commit()?;
    log::info!(
        "grounding: full-text index rebuilt over {} chunks",
        chunks.len()
    );
    Ok(())
}

/// Write one chunk's row into the full-text index and hand back its rowid,
/// which is how `book_chunks` addresses it later. A chunk with no context
/// line yet indexes an empty second column, which simply never matches.
fn insert_fts_row(
    conn: &Connection,
    chunk_id: &str,
    book_id: &str,
    text: &str,
    context_line: Option<&str>,
) -> AppResult<i64> {
    let context = context_line.unwrap_or("");
    conn.execute(
        "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id) VALUES (?1, ?2, ?3, ?4)",
        params![
            segment_for_fts(text, SegmentMode::Index),
            segment_for_fts(context, SegmentMode::Index),
            chunk_id,
            book_id
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Give a book a language tag when its file never carried one, reading the
/// prose that was just extracted for chunking.
///
/// Only ever fills a blank. A `dc:language` the publisher wrote is a fact
/// about the file and outranks anything inferred from the text — including
/// when the two disagree, which is what a bilingual edition or a translated
/// foreword looks like from here.
///
/// The first chunks are skipped: a book opens with a title page, a copyright
/// notice and a translator's credit, which are the least representative prose
/// in the volume and are often in a different language from the book itself.
fn fill_missing_language(
    conn: &Connection,
    book_id: &str,
    chunks: &[super::chunk::ChunkDraft],
) -> AppResult<()> {
    let already_known: Option<String> = conn
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if already_known.is_some_and(|value| !value.trim().is_empty()) {
        return Ok(());
    }

    let skip = if chunks.len() > 6 { 3 } else { 0 };
    let sample: String = chunks
        .iter()
        .skip(skip)
        .take(5)
        .map(|chunk| chunk.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let Some(language) = super::language::detect(&sample) else {
        return Ok(());
    };
    log::info!("grounding: {book_id} reads as {language}; its file did not say");
    conn.execute(
        "UPDATE books SET language = ?2 WHERE id = ?1",
        params![book_id, language],
    )?;
    Ok(())
}

/// The books this process is building right now — one entry per live call to
/// [`ensure_index`].
///
/// This exists because `book_index_state.status = 'building'` does not answer
/// the question it looks like it answers. That row is written before
/// extraction starts and is overwritten only once the build reaches a terminal
/// verdict, so what it actually records is "a build started and never reported
/// back" — not "a build is still running". A crash, a force quit or an OS
/// restart in between leaves it behind with nobody left to finish it, and
/// reading it as "someone else has this book" wedged the book permanently:
/// every later call turned round at the same row, so the whole-library button
/// went on counting it as needing work and nothing the reader could press
/// would ever clear it.
///
/// So: who is allowed to have written a `'building'` row? Only `ensure_index`,
/// only on this device — `book_index_state` is local, the sync engine never
/// writes it and only cascade-deletes it along with its book (see
/// `sync::merge`) — and only from inside some process, alive or dead. A claim
/// held here is therefore the one thing that separates a build still running
/// from the remains of one that died: a set entry cannot outlive the process
/// that made it, and [`BuildGuard`] gives it up on every exit from the build,
/// error return and unwind included. A `'building'` row that no claim matches
/// has no live owner anywhere, and the book is treated as never indexed.
///
/// The claim also closes a hole the old status check had in the opposite
/// direction. It only turned round when the row's hash and index version both
/// matched the build it was about to start, so a genuinely live build whose
/// row said something else — the common case being a re-index after the file
/// changed — was not recognised at all, and a second build started on top of
/// it. The claim is about the book, not about what the row happens to say, so
/// that cannot happen.
///
/// Deliberately not a staleness timeout on the row. That needs a threshold
/// both long enough never to interrupt the six-hundred-chunk PDF that
/// legitimately takes a quarter of an hour and short enough that a crashed
/// book heals within one sitting, and no such number exists; storing a process
/// identity worth trusting instead would have cost a column and a migration,
/// where this costs neither.
static BUILDING_BOOKS: std::sync::Mutex<Option<HashSet<String>>> = std::sync::Mutex::new(None);

/// Holds one book's build claim for the length of one `ensure_index` call.
///
/// Per book rather than a single global slot, following `aliases::RunGuard`
/// for the same reason: two different books have no cause to wait on each
/// other, and a global slot would make the whole-library batch queue behind
/// whatever book a reader happened to open.
struct BuildGuard {
    book_id: String,
}

impl BuildGuard {
    /// `None` when this process is already building this book.
    fn claim(book_id: &str) -> Option<Self> {
        // A poisoned lock is recovered rather than treated as a refusal, the
        // way `source::claim` recovers its own. The critical section is a
        // `HashSet` insert and has nothing in it that can panic, but a change
        // whose entire subject is "a book must never be wedged forever" has no
        // business introducing a second way to wedge one.
        let mut building = BUILDING_BOOKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if !building
            .get_or_insert_with(HashSet::new)
            .insert(book_id.to_string())
        {
            return None;
        }
        Some(Self {
            book_id: book_id.to_string(),
        })
    }
}

impl Drop for BuildGuard {
    fn drop(&mut self) {
        let mut building = BUILDING_BOOKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(books) = building.as_mut() {
            books.remove(&self.book_id);
        }
    }
}

/// Build the local derived index synchronously. Callers doing UI work run it
/// through `spawn_blocking`; the function itself owns no async runtime state.
pub fn ensure_index(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    // Claimed before anything else this function does, the read of
    // `book_index_state` below included, because holding the claim is what
    // makes that read unambiguous: no other build in this process can be the
    // owner of a `'building'` row for this book while this call holds it.
    let Some(_build) = BuildGuard::claim(book_id) else {
        return Ok(IndexStatus::Building);
    };
    {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        ensure_fts_current(&mut conn)?;
    }
    let source = match resolve_grounding_source(db, book_id)? {
        BookSource::Missing => return Ok(IndexStatus::Missing),
        BookSource::Unsupported { stored_sha256 } => {
            record_state(
                db,
                book_id,
                stored_sha256.as_deref(),
                IndexStatus::Unsupported,
                0,
                None,
            )?;
            // Chunks only exist here if the book was readable once: a
            // conversion book indexed while the reader's switch was on, now
            // off. Everything that cites from the index waits for 'ready',
            // which the row above has just stopped saying, but the
            // library-wide quote search reads chunks directly
            // (`quotes::matching_chunks_all_books`) and would go on finding a
            // book the index says it cannot read. After the state, not
            // before, so no reader sees a 'ready' row losing its chunks.
            remove_chunks(db, book_id, &stored_chunks(db, book_id)?)?;
            return Ok(IndexStatus::Unsupported);
        }
        BookSource::Ready(source) => source,
    };
    let actual_sha256 = source.sha256_or_empty().to_string();

    {
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let state: Option<(Option<String>, i64, String)> = conn.query_row(
            "SELECT source_sha256, index_version, status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?;
        if let Some((hash, version, status)) = state {
            let current =
                hash.as_deref() == Some(actual_sha256.as_str()) && version == INDEX_VERSION;
            if current && status == IndexStatus::Ready.as_db() {
                return Ok(IndexStatus::Ready);
            }
            // Everything else falls through to a rebuild, `'building'`
            // included — this call holds the only claim on the book, so a
            // `'building'` row here belongs to a process that is gone (see
            // `BUILDING_BOOKS`). Turning round on it instead is what used to
            // make one crash mid-index permanent.
            if status == IndexStatus::Building.as_db() {
                log::info!(
                    "grounding: {book_id} was left mid-index by a process that is no longer running; rebuilding it"
                );
            }
        }
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, error, indexed_at)
             VALUES (?1, ?2, ?3, 0, 'building', NULL, ?4)
             ON CONFLICT(book_id) DO UPDATE SET source_sha256 = excluded.source_sha256,
                 index_version = excluded.index_version, chunk_count = 0, status = 'building', error = NULL, indexed_at = excluded.indexed_at",
            params![book_id, actual_sha256, INDEX_VERSION, now],
        )?;
    }

    let result = extract_source_text(db, book_id, &source).map(chunk_sections);

    let chunks = match result {
        Ok(chunks) => chunks,
        Err(error) if error.to_string().contains("PDF_TEXT_LAYER_UNAVAILABLE") => {
            record_state(
                db,
                book_id,
                Some(&actual_sha256),
                IndexStatus::Unsupported,
                0,
                None,
            )?;
            return Ok(IndexStatus::Unsupported);
        }
        Err(error) => {
            let message = error.to_string();
            record_state(
                db,
                book_id,
                Some(&actual_sha256),
                IndexStatus::Failed,
                0,
                Some(&message),
            )?;
            return Ok(IndexStatus::Failed);
        }
    };

    // Segmenting for the full-text index is the slow part of writing a chunk
    // and needs nothing from the database, so it is done before any lock.
    let prepared: Vec<(String, String)> = chunks
        .iter()
        .map(|chunk| {
            (
                Uuid::new_v4().to_string(),
                segment_for_fts(&chunk.text, SegmentMode::Index),
            )
        })
        .collect();
    let old = stored_chunks(db, book_id)?;

    // The swap goes in batches, each its own transaction, so the single write
    // connection is never held for the whole book: a long book used to keep it
    // for a quarter of a second, and every save the reader made waited that
    // long. The book reads as 'building' until the last batch lands, and
    // everything that reads chunks waits for 'ready' (`index_status`,
    // `ready_source_sha256`), so nobody sees the half-written state; a crash
    // in between leaves a 'building' row that the next call rebuilds.
    remove_chunks(db, book_id, &old)?;
    let now = chrono::Utc::now().timestamp_millis();
    for (offset, batch) in prepared.chunks(WRITE_BATCH).enumerate() {
        in_write_batch(db, |transaction| {
            for (position, (id, segmented)) in batch.iter().enumerate() {
                let chunk_index = offset * WRITE_BATCH + position;
                let chunk = &chunks[chunk_index];
                // A freshly built chunk has no context line yet — the pass that
                // writes them runs later and patches its own FTS row by rowid.
                transaction.execute(
                    "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id) VALUES (?1, '', ?2, ?3)",
                    params![segmented, id, book_id],
                )?;
                let fts_rowid = transaction.last_insert_rowid();
                transaction.execute(
                    "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_href, section_title, char_start, char_end, text, snippet, token_estimate, created_at, fts_rowid)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![id, book_id, chunk_index as i64, chunk.section_index, chunk.section_href, chunk.section_title,
                        chunk.char_start, chunk.char_end, chunk.text, chunk.snippet, chunk.token_estimate as i64, now, fts_rowid],
                )?;
            }
            Ok(())
        })?;
    }
    in_write_batch(db, |transaction| {
        // Vectors whose chunk vanished some other way than the batches above
        // (there is no other way today; this keeps it that way).
        transaction.execute(
            "DELETE FROM book_chunk_embeddings WHERE book_id = ?1
               AND chunk_id NOT IN (SELECT id FROM book_chunks WHERE book_id = ?1)",
            params![book_id],
        )?;
        fill_missing_language(transaction, book_id, &chunks)?;
        transaction.execute(
            "UPDATE book_index_state SET source_sha256 = ?2, index_version = ?3, chunk_count = ?4,
                 status = 'ready', error = NULL, indexed_at = ?5 WHERE book_id = ?1",
            params![
                book_id,
                actual_sha256,
                INDEX_VERSION,
                chunks.len() as i64,
                now
            ],
        )?;
        Ok(())
    })?;
    Ok(IndexStatus::Ready)
}

/// The book's chunks as they stand, by id and full-text row.
fn stored_chunks(db: &Db, book_id: &str) -> AppResult<Vec<(String, Option<i64>)>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, fts_rowid FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index",
    )?;
    let rows = statement
        .query_map(params![book_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

/// Delete `chunks` with their full-text rows, `WRITE_BATCH` at a time.
/// Vectors are parked rather than dropped (`vector::park_vectors`), so a
/// rebuild that cuts the same text again gets them back without paying.
fn remove_chunks(db: &Db, book_id: &str, chunks: &[(String, Option<i64>)]) -> AppResult<()> {
    for batch in chunks.chunks(WRITE_BATCH) {
        in_write_batch(db, |transaction| {
            let ids = batch.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
            super::vector::park_vectors(transaction, book_id, &ids)?;
            for (id, fts_rowid) in batch {
                if let Some(rowid) = fts_rowid {
                    transaction.execute(
                        "DELETE FROM book_chunks_fts WHERE rowid = ?1",
                        params![rowid],
                    )?;
                }
                transaction.execute("DELETE FROM book_chunks WHERE id = ?1", params![id])?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

/// Chunks per write transaction while a book is rebuilt. Small enough that one
/// batch holds the write connection for a few milliseconds, large enough that
/// a three-thousand-chunk book is fifteen commits, not three thousand.
const WRITE_BATCH: usize = 200;

/// Run one batch in its own write transaction, then step aside. The write
/// connection's mutex is not fair — a thread that has just let go can take it
/// straight back ahead of one that has been waiting — so `yield_to_waiters`
/// after each commit is what actually lets a waiting save in between two
/// batches.
fn in_write_batch(
    db: &Db,
    write: impl FnOnce(&rusqlite::Transaction<'_>) -> AppResult<()>,
) -> AppResult<()> {
    {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        write(&transaction)?;
        transaction.commit()?;
    }
    db.conn.yield_to_waiters();
    Ok(())
}

pub fn force_reindex(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "DELETE FROM book_index_state WHERE book_id = ?1",
        params![book_id],
    )?;
    drop(conn);
    ensure_index(db, book_id)
}

/// Queue an opportunistic local rebuild (`background_jobs`). Import and reader
/// preparation must never wait for extraction, and a failure only affects
/// grounding. `Priority::Waiting` when a reader is asking about this book now.
pub fn schedule_index<R: tauri::Runtime>(app: AppHandle<R>, book_id: String, priority: Priority) {
    let db = app.state::<Db>().inner().clone();
    let jobs = app.state::<BackgroundJobs>();
    let id = book_id.clone();
    jobs.submit(JobKind::Index, &id, priority, move || {
        if let Err(error) = ensure_index(&db, &book_id) {
            log::warn!("grounding index failed for {book_id}: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::grounding::retrieve::retrieve;
    use crate::db::Db;
    use rusqlite::params;

    #[test]
    fn fts5_is_available_in_the_bundled_sqlite() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE VIRTUAL TABLE fts_probe USING fts5(value);")
            .unwrap();
        conn.execute("INSERT INTO fts_probe(value) VALUES ('needle')", [])
            .unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM fts_probe WHERE fts_probe MATCH 'needle'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn missing_index_has_no_retrieval_result() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE VIRTUAL TABLE book_chunks_fts USING fts5(seg_text, seg_context, chunk_id UNINDEXED, book_id UNINDEXED); CREATE TABLE book_chunks (id TEXT, book_id TEXT, chunk_index INTEGER, section_index INTEGER, section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER, text TEXT, snippet TEXT, token_estimate INTEGER);").unwrap();
        assert!(retrieve(&conn, "missing", "question", 100, None)
            .unwrap()
            .is_empty());
    }

    /// Seed one chunk directly, the way a build before migration 051 left
    /// things: text and a paid-for context line in `book_chunks`, and no row
    /// in the index at all.
    fn seed_chunk(
        conn: &Connection,
        id: &str,
        chunk_index: i64,
        text: &str,
        context_line: Option<&str>,
    ) {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_href,
                 section_title, char_start, char_end, text, snippet, token_estimate, created_at, context_line)
             VALUES (?1, 'book', ?2, 0, 'a.xhtml', 'One', 0, 100, ?3, ?3, 10, 1, ?4)",
            params![id, chunk_index, text, context_line],
        )
        .unwrap();
    }

    #[test]
    fn rebuilding_the_index_keeps_the_context_lines_the_reader_paid_for() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        seed_chunk(
            &conn,
            "chunk-a",
            0,
            "He said nothing at all.",
            Some("Mr. Bennet"),
        );
        seed_chunk(&conn, "chunk-b", 1, "She replied at once.", None);
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();

        ensure_fts_current(&mut conn).unwrap();

        let surviving: Vec<Option<String>> = conn
            .prepare("SELECT context_line FROM book_chunks ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            surviving,
            vec![Some("Mr. Bennet".to_string()), None],
            "a rebuild of the search index must not touch the chunks it reads"
        );
        let rowids: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE fts_rowid IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            rowids, 2,
            "every chunk should now address its own index row"
        );
    }

    #[test]
    fn a_passage_that_only_says_he_is_findable_by_the_name_in_its_context_line() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        seed_chunk(
            &conn,
            "chunk-a",
            0,
            "He had not the smallest intention of yielding.",
            Some("Mr. Bennet refusing to call on the new neighbour"),
        );
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
        ensure_fts_current(&mut conn).unwrap();

        let hits =
            super::super::retrieve::lexical_ranks_with_limit(&conn, "book", "Bennet", 10, None)
                .unwrap();
        assert_eq!(
            hits.len(),
            1,
            "the name appears nowhere in the passage — only the context line can find it"
        );
        assert_eq!(hits[0].0, "chunk-a");
    }

    #[test]
    fn the_book_s_own_words_outrank_a_context_line_that_merely_describes_them() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        // One chunk says "entail"; the other only has it in its description.
        seed_chunk(&conn, "says-it", 0, "the entail of Longbourn", None);
        seed_chunk(
            &conn,
            "described",
            1,
            "It cannot be helped.",
            Some("the entail"),
        );
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
        ensure_fts_current(&mut conn).unwrap();

        let hits =
            super::super::retrieve::lexical_ranks_with_limit(&conn, "book", "entail", 10, None)
                .unwrap();
        assert_eq!(hits.len(), 2, "both should be found");
        assert_eq!(
            hits[0].0, "says-it",
            "the passage containing the word must rank above the one merely described by it"
        );
    }

    #[test]
    fn ready_source_hash_rejects_a_stale_index_snapshot() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (
                 id, title, author, file_path, source_format, render_format,
                 source_file_path, source_sha256, status, progress, created_at, updated_at
             ) VALUES ('book', 'Book', 'Author', 'books/book.epub', 'epub', 'epub',
                       'books/book.epub', 'source-a', 'unread', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_index_state
             (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
             VALUES ('book', 'source-a', ?1, 1, 'ready', 1)",
            params![INDEX_VERSION],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            ready_source_sha256(&db, "book").unwrap().as_deref(),
            Some("source-a")
        );
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET source_sha256 = 'source-b' WHERE id = 'book'",
                [],
            )
            .unwrap();
        assert_eq!(ready_source_sha256(&db, "book").unwrap(), None);
    }

    /// Seed a book whose file is present but unreadable, so that a build gets
    /// all the way past the state check and then fails at the parser. Each
    /// caller uses its own `book_id`: `BUILDING_BOOKS` is process-wide and the
    /// tests below run on the same process as each other.
    fn seed_unreadable_book(db: &Db, directory: &std::path::Path, book_id: &str) {
        let relative = format!("books/{book_id}.epub");
        std::fs::create_dir_all(directory.join("books")).unwrap();
        std::fs::write(directory.join(&relative), b"this is not a zip archive").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (
                     id, title, author, file_path, source_format, render_format,
                     source_file_path, source_sha256, status, progress, created_at, updated_at
                 ) VALUES (?1, 'Book', 'Author', ?2, 'epub', 'epub', ?2, 'source-a', 'unread', 0, 1, 1)",
                params![book_id, relative],
            )
            .unwrap();
    }

    /// The wedge this self-heal exists to clear: a `'building'` row naming the
    /// current file and index version, left behind by a process that died
    /// mid-extraction. Every later call used to read exactly that row and turn
    /// round, so the book could never be indexed again and the library-wide
    /// count could never reach zero.
    ///
    /// The rebuild is arranged to fail, because what is under test is whether
    /// one was *attempted*: `Failed` is only reachable from past the point the
    /// old code returned `Building` at.
    #[test]
    fn a_building_row_left_behind_by_a_dead_process_is_rebuilt() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        seed_unreadable_book(&db, directory.path(), "wedged");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO book_index_state
                 (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('wedged', 'source-a', ?1, 0, 'building', 1)",
                params![INDEX_VERSION],
            )
            .unwrap();

        assert_eq!(
            ensure_index(&db, "wedged").unwrap(),
            IndexStatus::Failed,
            "a 'building' row nobody in this process is holding must not stop a rebuild"
        );
        assert_eq!(index_status(&db, "wedged").unwrap(), IndexStatus::Failed);
    }

    /// The other direction, and the one that would be a real bug to get wrong:
    /// a build genuinely in flight in this process must not be stolen by a
    /// second caller.
    ///
    /// The book deliberately does not exist in the database at all, which
    /// makes the assertion sharp — without the claim this call would resolve
    /// it as `Missing`, and for a book that does exist it would go straight on
    /// to overwrite the live build's row and re-extract underneath it.
    #[test]
    fn a_build_running_in_this_process_is_not_stolen() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let claim = BuildGuard::claim("live").expect("nothing holds this book yet");

        assert_eq!(
            ensure_index(&db, "live").unwrap(),
            IndexStatus::Building,
            "a second caller must report the build in flight, not start its own"
        );

        // And the claim is given back, so the next call is free to proceed —
        // the guard is what keeps a finished build from wedging its own book.
        drop(claim);
        assert_eq!(ensure_index(&db, "live").unwrap(), IndexStatus::Missing);
    }

    /// A MOBI book read through the EPUB the conversion pipeline left in the
    /// local cache: two chapters, the second naming a lighthouse that the
    /// first never mentions.
    fn seed_conversion_book(db: &Db, book_id: &str) -> std::path::PathBuf {
        use std::io::Write;
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (
                     id, title, author, file_path, format, source_format, render_format,
                     source_file_path, source_sha256, preparation_state, status, progress,
                     created_at, updated_at
                 ) VALUES (?1, 'Book', 'Author', 'books/book.mobi', 'mobi', 'mobi', 'epub',
                           'books/book.mobi', 'mobi-hash', 'ready', 'reading', 0, 1, 1)",
                params![book_id],
            )
            .unwrap();
        let local_dir = db.local_dir.lock().unwrap().clone();
        let path = crate::commands::books::converted_document_path(&local_dir, book_id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        let files = [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"c2\" href=\"two.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/><itemref idref=\"c2\"/></spine></package>"),
            ("OEBPS/one.xhtml", "<html><body><p>The sisters walked along the shore and talked about the weather.</p></body></html>"),
            ("OEBPS/two.xhtml", "<html><body><p>At last they reached the old lighthouse on the northern cape.</p></body></html>"),
        ];
        for (name, contents) in files {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    fn switch_converted_books(db: &Db, value: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![super::super::source::INDEX_CONVERTED_BOOKS_KEY, value],
            )
            .unwrap();
    }

    fn chunk_rows(db: &Db, book_id: &str) -> (i64, i64) {
        let conn = db.reader();
        let chunks = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .unwrap();
        let fts = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .unwrap();
        (chunks, fts)
    }

    /// Off, a conversion book is recorded unsupported exactly as it always
    /// was. On, it is built from the converted EPUB under that file's hash —
    /// the hash `ready_source_sha256` then checks against, so the index reads
    /// as current instead of scheduling a rebuild on every question. Off
    /// again, it goes back to unsupported and its chunks go with it.
    #[test]
    fn a_conversion_book_is_indexed_from_its_converted_epub_only_with_the_switch_on() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let converted = seed_conversion_book(&db, "converted");

        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Unsupported);
        assert_eq!(chunk_rows(&db, "converted"), (0, 0));
        assert_eq!(ready_source_sha256(&db, "converted").unwrap(), None);

        switch_converted_books(&db, "true");
        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Ready);
        let artifact_hash = source_sha256(&converted).unwrap();
        assert_eq!(
            current_source_sha256(&db, "converted").unwrap().as_deref(),
            Some(artifact_hash.as_str())
        );
        assert_eq!(
            ready_source_sha256(&db, "converted").unwrap().as_deref(),
            Some(artifact_hash.as_str()),
            "a fresh index must not read as stale"
        );
        let (chunks, fts) = chunk_rows(&db, "converted");
        assert!(chunks > 0 && chunks == fts);
        {
            let conn = db.reader();
            let hits = retrieve(&conn, "converted", "lighthouse", 400, None).unwrap();
            assert_eq!(hits.first().map(|hit| hit.section_index), Some(1));
            // Read only up to the first chapter, the second stays out.
            let guarded = retrieve(
                &conn,
                "converted",
                "lighthouse",
                400,
                Some(crate::ai::grounding::retrieve::SpoilerCutoff::Section(0)),
            )
            .unwrap();
            assert!(guarded.iter().all(|hit| hit.section_index == 0));
        }

        // Unchanged file, nothing to do: the second call keeps the build.
        let indexed_at = |db: &Db| -> i64 {
            db.reader()
                .query_row(
                    "SELECT indexed_at FROM book_index_state WHERE book_id = 'converted'",
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let built = indexed_at(&db);
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Ready);
        assert_eq!(indexed_at(&db), built);

        switch_converted_books(&db, "false");
        assert_eq!(
            ready_source_sha256(&db, "converted").unwrap(),
            None,
            "with the switch off the converted build is no longer the current source"
        );
        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Unsupported);
        assert_eq!(chunk_rows(&db, "converted"), (0, 0));
        let conn = db.reader();
        assert!(retrieve(&conn, "converted", "lighthouse", 400, None)
            .unwrap()
            .is_empty());
    }
}
