use super::*;

pub(super) fn cover_blob_to_data_uri(bytes: &[u8]) -> String {
    let mime = if bytes.starts_with(b"\x89PNG") {
        "image/png"
    } else if bytes.starts_with(b"\xFF\xD8\xFF") {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if thumbs::is_svg(bytes) {
        "image/svg+xml"
    } else {
        "image/png"
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{mime};base64,{b64}")
}

/// The `books` columns `row_to_book` reads, named in exactly one place.
/// Qualified with the table so they stay unambiguous under the collection
/// JOIN; SQLite still names the *result* columns without the prefix, which is
/// what the lookups in `row_to_book` use.
///
/// The cover bytes are not in here: only `list_books`/`get_book` with
/// `full_cover` read them, and they append the column themselves.
const BOOK_COLUMNS: &str = "books.id, books.title, books.author, books.description, books.cover_path, books.file_path, books.format, books.source_format, books.render_format, books.source_file_path, books.source_sha256, books.conversion_version, books.genre, books.pages, books.status, books.progress, books.current_cfi, books.created_at, books.updated_at, books.preparation_state, books.preparation_error";

/// Map a `books` row selected with [`BOOK_COLUMNS`] to a `Book`.
///
/// Columns are looked up by name, not position. This used to be three
/// hand-maintained copies of a 22-entry index list, and one of them had
/// already drifted out of order — a swap between two TEXT columns is
/// something neither the compiler nor any test would have caught.
fn row_to_book(row: &rusqlite::Row<'_>, cover_data: Option<String>) -> rusqlite::Result<Book> {
    let cover_path: Option<String> = row.get("cover_path")?;
    Ok(Book {
        has_cover: thumbs::has_cover(cover_path.as_deref()),
        cover_thumb: None,
        id: row.get("id")?,
        title: row.get("title")?,
        author: row.get("author")?,
        description: row.get("description")?,
        cover_path,
        file_path: row.get("file_path")?,
        format: row.get("format")?,
        source_format: row.get("source_format")?,
        render_format: row.get("render_format")?,
        source_file_path: row.get("source_file_path")?,
        source_sha256: row.get("source_sha256")?,
        conversion_version: row
            .get::<_, Option<i32>>("conversion_version")?
            .unwrap_or(0),
        preparation_state: row.get("preparation_state")?,
        preparation_error: row.get("preparation_error")?,
        genre: row.get("genre")?,
        pages: row.get("pages")?,
        status: row.get("status")?,
        progress: row.get("progress")?,
        current_cfi: row.get("current_cfi")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        available: true,
        file_missing: false,
        cover_data,
    })
}

/// Resolve relative paths in a Book to absolute using data_dir,
/// and check whether the book file is locally available.
///
/// `app` powers self-healing for converted books (re-scheduling a conversion
/// whose artifact vanished); pass `None` where no `AppHandle` exists and the
/// repair will wait for the next startup resume instead.
pub(super) fn resolve_book_paths(
    book: &mut Book,
    db: &Db,
    app: Option<&AppHandle>,
) -> AppResult<()> {
    // A converted book (EPUB render format from a non-EPUB source) reads from
    // the local, non-synced converted artifact once preparation is `ready`.
    // The synced `file_path` still points at the source blob and is used by
    // the conversion job; the reader must fetch the local EPUB instead.
    let converted_ready = book.preparation_state == "ready"
        && convert_prepare::is_conversion_book(
            book.render_format.as_deref(),
            book.source_format.as_deref(),
        );
    if converted_ready {
        let local_dir = db.local_data_dir()?;
        let artifact = convert_prepare::converted_document_path(&local_dir, &book.id);
        if artifact.is_file() {
            book.file_path = artifact.to_string_lossy().to_string();
            if let Some(ref cover) = book.cover_path {
                if cover != "none" {
                    book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
                }
            }
            // The converted EPUB lives locally, so it is always available.
            book.available = true;
            return Ok(());
        }
        // Artifact missing despite a `ready` row (cache cleared, or a
        // CONVERSION_VERSION bump moved the expected path): self-heal by
        // re-pending the job so the UI shows the preparing overlay instead of
        // handing foliate the raw source bytes labelled as EPUB.
        if convert_prepare::transition_conversion_state(db, &book.id, "ready", "pending", None)? {
            if let Some(app) = app {
                convert_prepare::schedule_book_conversion(app.clone(), book.id.clone());
            }
        }
        book.preparation_state = "pending".to_string();
        book.preparation_error = None;
    }
    if book
        .source_format
        .as_deref()
        .unwrap_or(&book.format)
        .eq_ignore_ascii_case("pdf")
    {
        let data_dir = db
            .data_dir
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?
            .clone();
        let resolved = {
            let conn = db.reader();
            crate::commands::ocr::resolver::resolve_active_asset(&conn, &data_dir, &book.id)?
        };
        book.file_path = resolved.absolute_path.to_string_lossy().to_string();
        if let Some(ref cover) = book.cover_path {
            if cover != "none" {
                book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
            }
        }
        book.available = icloud::is_file_downloaded(std::path::Path::new(&book.file_path));
        return Ok(());
    }
    book.file_path = db
        .resolve_path(&book.file_path)?
        .to_string_lossy()
        .to_string();
    if let Some(ref cover) = book.cover_path {
        if cover != "none" {
            book.cover_path = Some(db.resolve_path(cover)?.to_string_lossy().to_string());
        }
    }
    book.available = icloud::is_file_downloaded(std::path::Path::new(&book.file_path));
    Ok(())
}

#[cfg(test)]
pub(crate) fn query_books(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
) -> AppResult<BookPage> {
    query_books_sorted(
        db,
        filter,
        search,
        collection_id,
        cursor,
        limit,
        false,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn query_books_sorted(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
    manual: bool,
    full_cover: bool,
) -> AppResult<BookPage> {
    // `limit` arrives straight from the command. Zero used to panic on
    // `books[limit - 1]` once a row came back, and a huge value overflowed
    // `limit + 1` below.
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let conn = db.reader();

    let use_collection = collection_id.is_some();
    let from_clause = match (use_collection, manual) {
        (true, true) => "books INNER JOIN collection_books cb ON cb.book_id = books.id LEFT JOIN book_manual_order mo ON mo.book_id = books.id",
        (false, true) => "books LEFT JOIN book_manual_order mo ON mo.book_id = books.id",
        (true, false) => "books INNER JOIN collection_books cb ON cb.book_id = books.id",
        (false, false) => "books",
    };

    let mut conditions: Vec<String> = Vec::new();
    let mut param_values: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();

    if let Some(cid) = collection_id {
        conditions.push("cb.collection_id = ?".to_string());
        param_values.push(Box::new(cid.to_string()));
    }

    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" => {
                conditions.push("books.status = ?".to_string());
                param_values.push(Box::new(f.to_string()));
            }
            "all" => {}
            genre => {
                conditions.push("books.genre = ?".to_string());
                param_values.push(Box::new(genre.to_string()));
            }
        }
    }

    if let Some(q) = search {
        if !q.is_empty() {
            conditions.push(
                r"(lantern_lower(books.title) LIKE ? ESCAPE '\' OR lantern_lower(books.author) LIKE ? ESCAPE '\')"
                    .to_string(),
            );
            let pattern = crate::db::sqlite_contains_pattern(q);
            param_values.push(Box::new(pattern.clone()));
            param_values.push(Box::new(pattern));
        }
    }

    // Cursor: "updated_at:id" — books older than cursor position.
    if let Some(c) = cursor.filter(|_| !manual) {
        if let Some((ts_str, cid)) = c.split_once(':') {
            if let Ok(ts) = ts_str.parse::<i64>() {
                conditions.push(
                    "(books.updated_at < ? OR (books.updated_at = ? AND books.id > ?))".to_string(),
                );
                param_values.push(Box::new(ts));
                param_values.push(Box::new(ts));
                param_values.push(Box::new(cid.to_string()));
            }
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };

    // Count conditions = same as main conditions but without cursor.
    let count_where = {
        let mut cc: Vec<String> = Vec::new();
        if let Some(cid) = collection_id {
            cc.push("cb.collection_id = ?".to_string());
            let _ = cid;
        }
        if let Some(f) = filter {
            match f {
                "reading" | "finished" | "unread" => cc.push("books.status = ?".to_string()),
                "all" => {}
                _ => cc.push("books.genre = ?".to_string()),
            }
        }
        if search.is_some_and(|q| !q.is_empty()) {
            cc.push(
                r"(lantern_lower(books.title) LIKE ? ESCAPE '\' OR lantern_lower(books.author) LIKE ? ESCAPE '\')"
                    .to_string(),
            );
        }
        if cc.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", cc.join(" AND "))
        }
    };
    let count_sql = format!("SELECT COUNT(*) FROM {from_clause}{count_where}");
    let mut count_params: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    if let Some(cid) = collection_id {
        count_params.push(Box::new(cid.to_string()));
    }
    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" | "all" => {
                if f != "all" {
                    count_params.push(Box::new(f.to_string()));
                }
            }
            _ => {
                count_params.push(Box::new(f.to_string()));
            }
        }
    }
    if let Some(q) = search {
        if !q.is_empty() {
            let pattern = crate::db::sqlite_contains_pattern(q);
            count_params.push(Box::new(pattern.clone()));
            count_params.push(Box::new(pattern));
        }
    }
    let count_refs: Vec<&dyn rusqlite::types::ToSql> =
        count_params.iter().map(|p| p.as_ref()).collect();
    let total: usize = conn.query_row(&count_sql, count_refs.as_slice(), |r| r.get(0))?;

    // Main query with cursor + limit.
    let order = if manual {
        "mo.position IS NULL, mo.position ASC, books.updated_at DESC, books.id ASC"
    } else {
        "books.updated_at DESC, books.id ASC"
    };
    let sql = format!(
        "SELECT {BOOK_COLUMNS}{} FROM {from_clause}{where_clause} ORDER BY {order} LIMIT ?{}",
        cover_column(full_cover),
        if manual { " OFFSET ?" } else { "" },
    );
    param_values.push(Box::new((limit + 1) as i64));
    let offset = if manual {
        cursor
            .and_then(|c| c.strip_prefix("manual:"))
            .and_then(|n| n.parse::<usize>().ok())
            .unwrap_or(0)
    } else {
        0
    };
    if manual {
        param_values.push(Box::new(offset as i64));
    }

    let params_refs: Vec<&dyn rusqlite::types::ToSql> =
        param_values.iter().map(|p| p.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let mut books: Vec<Book> = stmt
        .query_map(params_refs.as_slice(), |row| {
            row_to_book(row, read_full_cover(row, full_cover)?)
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let next_cursor = if books.len() > limit {
        books.truncate(limit);
        let last = &books[limit - 1];
        Some(if manual {
            format!("manual:{}", offset + limit)
        } else {
            format!("{}:{}", last.updated_at, last.id)
        })
    } else {
        None
    };

    Ok(BookPage {
        books,
        next_cursor,
        total,
    })
}

/// Shared query helper for the single-book lookup. Same relative-path
/// guarantee as `query_books`.
pub(crate) fn query_book(db: &Db, id: &str) -> AppResult<Book> {
    query_book_with(db, id, false)
}

fn query_book_with(db: &Db, id: &str, full_cover: bool) -> AppResult<Book> {
    let conn = db.reader();
    let book = conn.query_row(
        &format!(
            "SELECT {BOOK_COLUMNS}{} FROM books WHERE books.id = ?1",
            cover_column(full_cover)
        ),
        params![id],
        |row| row_to_book(row, read_full_cover(row, full_cover)?),
    )?;
    Ok(book)
}

/// The cover BLOB column, selected only for the inline fallback.
fn cover_column(full_cover: bool) -> &'static str {
    if full_cover {
        ", books.cover_data"
    } else {
        ""
    }
}

fn read_full_cover(row: &rusqlite::Row<'_>, full_cover: bool) -> rusqlite::Result<Option<String>> {
    if !full_cover {
        return Ok(None);
    }
    let blob: Option<Vec<u8>> = row.get("cover_data")?;
    Ok(blob
        .filter(|b| !b.is_empty())
        .map(|b| cover_blob_to_data_uri(&b)))
}

/// Lightweight book query for MCP. Never touches the cover BLOB: `has_cover`
/// comes from `cover_path`, like every other listing.
pub(crate) fn query_books_lite(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    limit: usize,
) -> AppResult<Vec<Book>> {
    let conn = db.reader();
    let mut conditions: Vec<String> = Vec::new();
    let mut param_values: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();

    if let Some(collection_id) = collection_id {
        conditions.push(
            "EXISTS (SELECT 1 FROM collection_books cb WHERE cb.book_id = books.id AND cb.collection_id = ?)"
                .to_string(),
        );
        param_values.push(Box::new(collection_id.to_string()));
    }

    if let Some(f) = filter {
        match f {
            "reading" | "finished" | "unread" => {
                conditions.push("status = ?".to_string());
                param_values.push(Box::new(f.to_string()));
            }
            "all" => {}
            genre => {
                conditions.push("genre = ?".to_string());
                param_values.push(Box::new(genre.to_string()));
            }
        }
    }
    if let Some(q) = search {
        if !q.is_empty() {
            conditions.push(
                r"(lantern_lower(title) LIKE ? ESCAPE '\' OR lantern_lower(author) LIKE ? ESCAPE '\')".to_string(),
            );
            let pattern = crate::db::sqlite_contains_pattern(q);
            param_values.push(Box::new(pattern.clone()));
            param_values.push(Box::new(pattern));
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };

    let sql = format!(
        "SELECT {BOOK_COLUMNS} FROM books{where_clause} ORDER BY books.updated_at DESC LIMIT ?",
    );
    param_values.push(Box::new(limit as i64));
    let params_refs: Vec<&dyn rusqlite::types::ToSql> =
        param_values.iter().map(|p| p.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let books = stmt
        .query_map(params_refs.as_slice(), |row| row_to_book(row, None))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(books)
}

pub(crate) fn query_book_exists(db: &Db, id: &str) -> AppResult<bool> {
    let conn = db.reader();
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

const DEFAULT_PAGE_SIZE: usize = 20;
/// Largest page `list_books` returns.
const MAX_PAGE_SIZE: usize = 500;

/// `full_cover: true` puts each cover back inline as a data URI, the way the
/// shelf used to receive it. It is the fallback should loading thumbnails by
/// address fail on some platform; the shelf does not use it.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // Tauri exposes these as separate named command inputs.
pub fn list_books(
    filter: Option<String>,
    search: Option<String>,
    collection_id: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    sort: Option<String>,
    full_cover: Option<bool>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<BookPage> {
    let page_size = limit.unwrap_or(DEFAULT_PAGE_SIZE);
    let page = list_books_page(
        &db,
        filter.as_deref(),
        search.as_deref(),
        collection_id.as_deref(),
        cursor.as_deref(),
        page_size,
        sort.as_deref() == Some("manual"),
        full_cover.unwrap_or(false),
        Some(&app),
    )?;
    Ok(page)
}

/// `list_books` without the webview boundary: one page, with thumbnail
/// addresses attached and paths resolved. Books whose thumbnail is missing
/// get one generated in the background when an `AppHandle` is given.
#[allow(clippy::too_many_arguments)]
pub(crate) fn list_books_page(
    db: &Db,
    filter: Option<&str>,
    search: Option<&str>,
    collection_id: Option<&str>,
    cursor: Option<&str>,
    limit: usize,
    manual: bool,
    full_cover: bool,
    app: Option<&AppHandle>,
) -> AppResult<BookPage> {
    let mut page = query_books_sorted(
        db,
        filter,
        search,
        collection_id,
        cursor,
        limit,
        manual,
        full_cover,
    )?;
    let missing = thumbs::attach(&mut page.books, db);
    if let Some(app) = app {
        thumbs::schedule_backfill(app, missing);
    }
    resolve_listed_books(&mut page.books, db, app);
    Ok(page)
}

/// Resolve each listed book's paths. One book whose stored path can't be
/// resolved is marked `file_missing` rather than failing the whole library,
/// so it still shows up — and can be removed.
pub(super) fn resolve_listed_books(books: &mut [Book], db: &Db, app: Option<&AppHandle>) {
    for book in books {
        if let Err(error) = resolve_book_paths(book, db, app) {
            log::warn!(
                "library: book {} has a file path that can't be resolved: {error}",
                book.id
            );
            book.file_missing = true;
        }
    }
}

pub(crate) fn move_book_in_manual_order(
    db: &Db,
    book_id: &str,
    target_id: &str,
    after: bool,
    from_recent: bool,
) -> AppResult<()> {
    if book_id == target_id {
        return Ok(());
    }
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.transaction()?;
    // Each row carries its stored position (NULL when the book has none), so
    // only the rows whose position actually changes get written: a move
    // shifts the books between the two spots, not the whole library.
    let select_order = if from_recent {
        "SELECT books.id, mo.position FROM books
         LEFT JOIN book_manual_order mo ON mo.book_id = books.id
         ORDER BY books.updated_at DESC, books.id ASC"
    } else {
        "SELECT books.id, mo.position FROM books
         LEFT JOIN book_manual_order mo ON mo.book_id = books.id
         ORDER BY mo.position IS NULL, mo.position ASC, books.updated_at DESC, books.id ASC"
    };
    let mut rows: Vec<(String, Option<i64>)> = tx
        .prepare(select_order)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let from = rows
        .iter()
        .position(|(id, _)| id == book_id)
        .ok_or_else(|| AppError::Other("Book to move was not found".into()))?;
    let moved = rows.remove(from);
    let target = rows
        .iter()
        .position(|(id, _)| id == target_id)
        .ok_or_else(|| AppError::Other("Target book was not found".into()))?;
    rows.insert(target + usize::from(after), moved);
    {
        let mut upsert = tx.prepare(
            "INSERT INTO book_manual_order (book_id, position) VALUES (?1, ?2)
             ON CONFLICT(book_id) DO UPDATE SET position = excluded.position",
        )?;
        for (position, (id, stored)) in rows.iter().enumerate() {
            let position = position as i64;
            if *stored != Some(position) {
                upsert.execute(params![id, position])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

#[tauri::command]
pub fn move_book(
    book_id: String,
    target_id: String,
    after: bool,
    from_recent: bool,
    db: State<'_, Db>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    crate::sync::validation::validate_entity_id(&target_id)?;
    move_book_in_manual_order(&db, &book_id, &target_id, after, from_recent)
}

#[tauri::command(async)]
pub fn get_book_counts(db: State<'_, Db>) -> AppResult<BookCounts> {
    let conn = db.reader();
    let all: usize = conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))?;
    let reading: usize = conn.query_row(
        "SELECT COUNT(*) FROM books WHERE status = 'reading'",
        [],
        |r| r.get(0),
    )?;
    let finished: usize = conn.query_row(
        "SELECT COUNT(*) FROM books WHERE status = 'finished'",
        [],
        |r| r.get(0),
    )?;
    Ok(BookCounts {
        all,
        reading,
        finished,
    })
}

#[tauri::command(async)]
pub fn get_book(
    id: String,
    full_cover: Option<bool>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<Book> {
    let mut book = query_book_with(&db, &id, full_cover.unwrap_or(false))?;
    let missing = thumbs::attach(std::slice::from_mut(&mut book), &db);
    thumbs::schedule_backfill(&app, missing);
    resolve_book_paths(&mut book, &db, Some(&app))?;
    Ok(book)
}

/// Check a book's local file state and trigger iCloud download only for an
/// actual evicted placeholder. A missing local file is not an iCloud retry.
///
/// The probe runs against the path the reader will actually open — a converted
/// book reads its local artifact and a PDF reads its active OCR asset — so this
/// stays in agreement with the `available` flag `resolve_book_paths` computes.
/// Probing the row's raw `file_path` would diagnose a different file than the
/// one that failed to open.
///
/// On cellular with no remembered "allow" (D-016) it refuses with
/// `BOOK_DOWNLOAD_NEEDS_CELLULAR_CONSENT` instead of asking iCloud, so the
/// reader's poll can put the question on screen first.
#[tauri::command(async)]
pub fn check_book_available(
    id: String,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<BookAvailability> {
    probe_book_availability(&db, &id, Some(&app), Probe::Stat)
}

/// Diagnose a book whose file failed to open, once, at the point of failure,
/// and — on the phone's ordinary path — start fetching it back.
///
/// Deliberately a separate command from `check_book_available`: that one runs
/// in a two-second poll and must stay a `stat`, while this one does real I/O.
/// Running the deep probe on a schedule is what makes it expensive; running it
/// after something has already gone wrong costs one probe per real failure.
///
/// `request_id` is what turns the diagnosis into a download the reader can
/// watch (D-013). Pass one and an evicted book is fetched with progress on
/// `book-download-<request_id>`; omit it — as the background callers do — and
/// the placeholder is still nudged, just silently. It is optional rather than
/// required because not every caller is a reader waiting on a screen.
#[tauri::command(async)]
pub fn diagnose_book_file(
    id: String,
    request_id: Option<String>,
    db: State<'_, Db>,
    app: AppHandle,
) -> AppResult<BookAvailability> {
    probe_book_availability_watched(&db, &id, Some(&app), Probe::Read, request_id.as_deref())
}

/// `BookAvailability::status` for a book on the cloud drive and on its way
/// down (package 10). The frontend waits, as for an iCloud placeholder.
pub const STATUS_ON_DRIVE: &str = "cloud_drive";
/// The last fetch from the drive failed (offline, the server); the reader
/// offers to try again, which starts another.
pub const STATUS_DRIVE_FAILED: &str = "cloud_drive_failed";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Probe {
    /// Ask the filesystem whether the name resolves. Cheap enough to poll.
    Stat,
    /// Ask whether the bytes can actually be read. Only at a failure point.
    Read,
}

pub(super) fn probe_book_availability(
    db: &Db,
    id: &str,
    app: Option<&AppHandle>,
    probe: Probe,
) -> AppResult<BookAvailability> {
    probe_book_availability_watched(db, id, app, probe, None)
}

/// The probe, plus the option of staying with an evicted book until it lands.
///
/// `watch` carries the frontend's request id when a reader is waiting on this
/// book. Without one the placeholder is nudged and forgotten, which is all a
/// background caller can use; with one the download is followed to completion
/// and reported on its own event channel (D-013), so an evicted book opens
/// instead of surfacing "cannot open".
///
/// The watch is started against the same resolved path the probe just judged,
/// never the row's raw `file_path`: fetching one file while the reader waits on
/// another would report a success nobody can act on.
pub(super) fn probe_book_availability_watched(
    db: &Db,
    id: &str,
    app: Option<&AppHandle>,
    probe: Probe,
    watch: Option<&str>,
) -> AppResult<BookAvailability> {
    let mut book = query_book(db, id)?;
    resolve_book_paths(&mut book, db, app)?;

    let abs_path = std::path::PathBuf::from(&book.file_path);
    let availability = match probe {
        Probe::Stat => icloud::file_availability(&abs_path),
        Probe::Read => icloud::file_readability(&abs_path),
    };
    // A phone on the cloud drive keeps books there until one is opened
    // (package 10). Not here yet and the drive would have it: fetch it, with
    // progress on the reader's channel when one is watching. The reader
    // keeps polling while the status is not `missing`.
    if availability == icloud::FileAvailability::Missing {
        if let Some(app) = app {
            if let Some(rel) = crate::commands::remote_sync::drive_rel_for(app, &abs_path) {
                use crate::commands::remote_sync::{fetch_book_for_reader, DriveFetch};
                let status = match fetch_book_for_reader(app, id, rel, watch) {
                    DriveFetch::Fetching => STATUS_ON_DRIVE,
                    DriveFetch::NotOnDrive => icloud::FileAvailability::Missing.as_str(),
                    DriveFetch::Failed => STATUS_DRIVE_FAILED,
                };
                return Ok(BookAvailability {
                    status: status.to_string(),
                    available: false,
                });
            }
        }
    }
    if availability == icloud::FileAvailability::ICloudPlaceholder {
        // D-016: on cellular, a book download asks first and the answer is
        // remembered. Both arms below ask iCloud for the bytes, so the gate
        // runs before either — a refusal after would be theatre. That includes
        // the unwatched nudge: the reader's availability poll goes through it
        // on every ordinary open of a book that is not on the device yet.
        icloud::cellular::enforce(db)?;
        match (watch, app) {
            (Some(request_id), Some(app)) => {
                icloud::download::start_watch(app, id, abs_path, request_id)?
            }
            // No reader is watching, so the request is all that can be made.
            _ => icloud::trigger_download_file(&abs_path),
        }
    }
    Ok(BookAvailability {
        status: availability.as_str().to_string(),
        available: availability == icloud::FileAvailability::Available,
    })
}
