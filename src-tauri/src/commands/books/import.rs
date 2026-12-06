use super::format::{detect_import_format, source_sha256, unsupported_format, ImportFormat};
use super::pdf::extract_pdf;
use super::query::resolve_book_paths;
use super::*;

/// Sanitize a book title into a safe filename slug.
/// Keeps alphanumeric, spaces (→ hyphens), and common punctuation, then truncates.
pub(super) fn slugify(title: &str) -> String {
    let slug: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == ' ' || c == '-' || c == '_' {
                c
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    // Truncate to ~60 bytes at a word boundary, but never slice into
    // a multi-byte UTF-8 character. Naive `slug[..60]` panics on
    // non-ASCII titles (e.g. CJK) where byte 60 lands mid-codepoint —
    // which surfaces as `import_book` returning a command-runtime
    // panic the UI sees as "spinner forever". `floor_char_boundary`
    // walks back to the previous char start.
    if slug.len() <= 60 {
        slug
    } else {
        let cut = floor_char_boundary(&slug, 60);
        let head = &slug[..cut];
        head.rfind('-').map_or(head, |i| &head[..i]).to_string()
    }
}

/// Largest valid char-boundary `<= max_bytes`. Stable equivalent of
/// `str::floor_char_boundary` (which is still nightly-only as of
/// rustc 1.85). Walks at most 3 bytes back since UTF-8 codepoints are
/// at most 4 bytes wide.
pub(super) fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut i = max_bytes.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Build a human-readable filename: `{slug}_{short-id}.{ext}`
pub(super) fn book_filename(title: &str, book_id: &str, ext: &str) -> String {
    let slug = slugify(title);
    let short_id = &book_id[..8]; // first 8 chars of UUID
    if slug.is_empty() {
        format!("{}.{}", book_id, ext)
    } else {
        format!("{}_{}.{}", slug, short_id, ext)
    }
}

struct ImportFileCleanup {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl ImportFileCleanup {
    fn new(paths: impl IntoIterator<Item = PathBuf>) -> Self {
        Self {
            paths: paths.into_iter().collect(),
            committed: false,
        }
    }

    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for ImportFileCleanup {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        for path in &self.paths {
            match fs::remove_file(path) {
                Ok(()) => log::info!("import_book: rolled back file {}", path.display()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => log::warn!(
                    "import_book: failed to roll back file {}: {error}",
                    path.display()
                ),
            }
        }
    }
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_epub(file_path: &str, db: &Db, sync: &SyncWriter) -> AppResult<Book> {
    import_epub(file_path, source_sha256(Path::new(file_path))?, db, sync)
}

/// The import itself, given the file's hash (`do_import_from_path` has it
/// already, from checking the shelf).
fn import_epub(
    file_path: &str,
    source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");

    let book_id = uuid::Uuid::new_v4().to_string();
    let src = std::path::Path::new(file_path);

    let metadata = epub::extract_metadata(src).inspect_err(|e| {
        log::error!("import_book: extract_metadata failed for {file_path}: {e}")
    })?;
    let pages = epub::count_chapters(src)
        .inspect_err(|e| log::error!("import_book: count_chapters failed for {file_path}: {e}"))?
        as i32;

    let filename = book_filename(&metadata.title, &book_id, "epub");
    let dest = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([dest.clone()]);
    fs::copy(src, &dest)?;

    let now = chrono::Utc::now().timestamp_millis();
    let rel_file_path = format!("books/{}", filename);

    let mut book = Book {
        id: book_id,
        title: metadata.title,
        author: metadata.author,
        description: metadata.description,
        cover_path: None,
        file_path: rel_file_path.clone(),
        format: "epub".to_string(),
        source_format: Some("epub".to_string()),
        render_format: Some("epub".to_string()),
        source_file_path: Some(rel_file_path.clone()),
        source_sha256: Some(source_sha256),
        conversion_version: 0,
        preparation_state: default_preparation_state(),
        preparation_error: None,
        genre: None,
        pages: Some(pages),
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };

    // `original_title`/`original_author` capture what this import actually
    // used (dc:title/dc:creator, or the fallback) so a future "revert AI
    // cleanup" action has a baseline that doesn't require re-parsing the
    // source file.
    let (original_title, original_author) = (book.title.clone(), book.author.clone());
    do_insert_book(
        &mut book,
        metadata.cover_data,
        db,
        sync,
        LocalOnlyColumns {
            language: metadata.language.as_deref(),
            original_title: Some(original_title.as_str()),
            original_author: Some(original_author.as_str()),
        },
    )?;
    cleanup.commit();

    log::info!(
        "import_book: complete id={} title={:?}",
        book.id,
        book.title
    );
    Ok(book)
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_text(
    file_path: &str,
    source_format: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source_hash = source_sha256(Path::new(file_path))?;
    import_text(file_path, source_hash, source_format, db, sync)
}

fn import_text(
    file_path: &str,
    source_hash: String,
    source_format: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source = Path::new(file_path);
    let title = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Untitled")
        .trim();
    let title = if title.is_empty() { "Untitled" } else { title };
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let sources_dir = data_dir.join("sources");
    fs::create_dir_all(&sources_dir)?;
    let book_id = uuid::Uuid::new_v4().to_string();
    let source_extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("txt")
        .to_ascii_lowercase();
    let source_filename = book_filename(title, &book_id, &source_extension);
    let source_path = sources_dir.join(&source_filename);
    let cleanup = ImportFileCleanup::new([source_path.clone()]);
    fs::copy(source, &source_path)?;
    let now = chrono::Utc::now().timestamp_millis();
    let mut book = Book {
        id: book_id,
        title: title.to_string(),
        author: "Unknown Author".to_string(),
        description: None,
        cover_path: None,
        file_path: format!("sources/{source_filename}"),
        format: "text".to_string(),
        source_format: Some(source_format.to_string()),
        render_format: Some("text".to_string()),
        source_file_path: Some(format!("sources/{source_filename}")),
        source_sha256: Some(source_hash),
        conversion_version: TEXT_DOCUMENT_VERSION,
        preparation_state: "pending".to_string(),
        preparation_error: None,
        genre: None,
        pages: None,
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };
    // Plain text/markdown/html sources have no embedded title/author/language
    // metadata to read, so this import leaves the new original_*/language
    // columns NULL rather than manufacturing a baseline that isn't real.
    do_insert_book(&mut book, None, db, sync, LocalOnlyColumns::default())?;
    cleanup.commit();
    Ok(book)
}

fn import_native(
    file_path: &str,
    source_sha256: String,
    format: ImportFormat,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let source = Path::new(file_path);
    let extension = format
        .native_extension(source)
        .ok_or_else(unsupported_format)?;
    // AZW/AZW3 share Foliate's MOBI parser but keep their source extension so
    // the stored filename and the File handed to the reader remain faithful.
    let source_format = if format == ImportFormat::Mobi {
        extension.clone()
    } else {
        format.source_name().to_string()
    };
    // MOBI-family sources are normalized to EPUB in the background when a
    // conversion backend is present, unlocking selection and the AI tools on
    // top of it. Without a backend they keep today's native (read-only)
    // foliate path unchanged — graceful degradation, no regression.
    let convert_to_epub =
        format == ImportFormat::Mobi && conversion_backend_available(&source_format);
    // A MOBI-family file names its title, authors and cover itself (EXTH);
    // the file name is only the fallback. Read before the copy so the stored
    // file is named after the book.
    let embedded = if format == ImportFormat::Mobi {
        super::mobi_meta::extract_metadata(source).unwrap_or_default()
    } else {
        Default::default()
    };
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Untitled")
        .trim();
    let title = embedded
        .title
        .as_deref()
        .unwrap_or(if stem.is_empty() { "Untitled" } else { stem });
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");
    fs::create_dir_all(&books_dir)?;
    let book_id = uuid::Uuid::new_v4().to_string();
    let filename = book_filename(title, &book_id, &extension);
    let final_path = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([final_path.clone()]);
    fs::copy(source, &final_path)?;
    let now = chrono::Utc::now().timestamp_millis();
    let mut book = Book {
        id: book_id,
        title: title.to_string(),
        author: embedded
            .author
            .clone()
            .unwrap_or_else(|| "Unknown Author".to_string()),
        description: embedded.description.clone(),
        cover_path: None,
        file_path: format!("books/{filename}"),
        format: source_format.clone(),
        source_format: Some(source_format.clone()),
        render_format: Some(if convert_to_epub {
            "epub".to_string()
        } else {
            source_format
        }),
        source_file_path: Some(format!("books/{filename}")),
        source_sha256: Some(source_sha256),
        conversion_version: if convert_to_epub {
            CONVERSION_VERSION
        } else {
            0
        },
        preparation_state: if convert_to_epub {
            "pending".to_string()
        } else {
            default_preparation_state()
        },
        preparation_error: None,
        genre: None,
        pages: None,
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };
    // FB2/FBZ/CBZ sources aren't EPUB containers the `epub` crate can read,
    // so they keep the file-stem title for now. MOBI-family files carried
    // theirs above, read from the file itself rather than from the EPUB a
    // conversion makes later on a background thread (convert_prepare.rs).
    do_insert_book(
        &mut book,
        embedded.cover_data,
        db,
        sync,
        LocalOnlyColumns::default(),
    )?;
    cleanup.commit();
    Ok(book)
}

/// One format's import on its own, without the look at the shelf: for tests
/// and the real-window checks' seeding phases. The app goes through
/// `do_import_from_path`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn do_import_pdf(file_path: &str, db: &Db, sync: &SyncWriter) -> AppResult<Book> {
    import_pdf(file_path, source_sha256(Path::new(file_path))?, db, sync)
}

fn import_pdf(
    file_path: &str,
    source_sha256: String,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let data_dir = db
        .data_dir
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .clone();
    let books_dir = data_dir.join("books");
    fs::create_dir_all(&books_dir)?;

    let book_id = uuid::Uuid::new_v4().to_string();
    let src = Path::new(file_path);

    let fallback_title = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled");
    // pdfium streams via Read+Seek so memory stays bounded regardless of
    // PDF size; fs::copy then streams the file to its destination. We
    // give up the "read once" optimization on purpose — for a 500MB
    // magazine the byte-buffer pattern would spike RAM, and the OS page
    // cache covers the cost of the second read (fs::copy) anyway.
    let t1 = std::time::Instant::now();
    let extracted = extract_pdf(src, fallback_title);
    let t_extract = t1.elapsed();

    let filename = book_filename(&extracted.title, &book_id, "pdf");
    let dest = books_dir.join(&filename);
    let cleanup = ImportFileCleanup::new([dest.clone()]);
    let t2 = std::time::Instant::now();
    fs::copy(src, &dest)?;
    let t_copy = t2.elapsed();

    let now = chrono::Utc::now().timestamp_millis();
    let rel_file_path = format!("books/{}", filename);

    let mut book = Book {
        id: book_id,
        title: extracted.title,
        author: extracted.author,
        description: extracted.description,
        cover_path: None,
        file_path: rel_file_path.clone(),
        format: "pdf".to_string(),
        source_format: Some("pdf".to_string()),
        render_format: Some("pdf".to_string()),
        source_file_path: Some(rel_file_path.clone()),
        source_sha256: Some(source_sha256),
        conversion_version: 0,
        preparation_state: default_preparation_state(),
        preparation_error: None,
        genre: None,
        pages: Some(extracted.pages),
        status: "unread".to_string(),
        progress: 0,
        current_cfi: None,
        created_at: now,
        updated_at: now,
        available: true,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    };

    // PDF metadata reading already exists in extract_pdf; this ticket only
    // extends the original-value snapshot to EPUB, so PDFs keep NULL here.
    let had_cover = extracted.cover.is_some();
    do_insert_book(
        &mut book,
        extracted.cover,
        db,
        sync,
        LocalOnlyColumns::default(),
    )?;
    cleanup.commit();

    log::info!(
        "import_book: complete id={} title={:?} format=pdf cover={} | extract={:?} copy={:?}",
        book.id,
        book.title,
        had_cover,
        t_extract,
        t_copy,
    );
    Ok(book)
}

/// Columns that are not (yet) part of `Book` or the synced
/// `BookImportPayload` — they are written straight into this device's row.
/// Only EPUB import (the one path that actually reads them) fills these in;
/// every other format leaves them `None` and the columns stay NULL, matching
/// every book imported before they existed.
#[derive(Default)]
struct LocalOnlyColumns<'a> {
    language: Option<&'a str>,
    original_title: Option<&'a str>,
    original_author: Option<&'a str>,
}

/// Insert the imported book. Its embedded cover, if any, is first held to the
/// same 2048-pixel limit as a picked cover; once stored, its thumbnail is
/// written and `book` carries the cover fields the shelf reads.
fn do_insert_book(
    book: &mut Book,
    cover_bytes: Option<Vec<u8>>,
    db: &Db,
    sync: &SyncWriter,
    local: LocalOnlyColumns<'_>,
) -> AppResult<()> {
    let cover_bytes = cover_bytes
        .filter(|bytes| !bytes.is_empty())
        .map(mutate::limit_imported_cover);
    let cover_bytes = cover_bytes.as_deref();
    let device = sync.self_device().to_string();
    let cover_path = cover_bytes.map(|bytes| crate::sync::covers::relative_path(&book.id, bytes));
    sync.with_tx_now(db, |tx, now, events| {
        // The row's clock is the timestamp taken under the write lock, like
        // every other synced write; `created_at` stays the import time.
        book.updated_at = now;
        tx.execute(
            "INSERT INTO books (id, title, author, description, cover_path, file_path, format, source_format, render_format, source_file_path, source_sha256, conversion_version, preparation_state, preparation_error, genre, pages, status, progress, current_cfi, created_at, updated_at, updated_by_device, cover_data, language, original_title, original_author)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
            params![
                book.id,
                book.title,
                book.author,
                book.description,
                cover_path,
                book.file_path,
                book.format,
                book.source_format.as_deref().unwrap_or(&book.format),
                book.render_format.as_deref().unwrap_or(&book.format),
                book.source_file_path,
                book.source_sha256,
                book.conversion_version,
                book.preparation_state,
                book.preparation_error,
                book.genre,
                book.pages,
                book.status,
                book.progress,
                book.current_cfi,
                book.created_at,
                book.updated_at,
                device,
                cover_bytes,
                local.language,
                local.original_title,
                local.original_author,
            ],
        )?;
        events.push(EventBody::BookImport(BookImportPayload {
            id: book.id.clone(),
            title: book.title.clone(),
            author: book.author.clone(),
            description: book.description.clone(),
            cover_path: cover_path.clone(),
            file_path: book.file_path.clone(),
            format: book.format.clone(),
            source_format: book.source_format.clone(),
            render_format: book.render_format.clone(),
            source_file_path: book.source_file_path.clone(),
            source_sha256: book.source_sha256.clone(),
            conversion_version: book.conversion_version,
            genre: book.genre.clone(),
            pages: book.pages,
        }));
        Ok(())
    })?;
    if let Some(bytes) = cover_bytes {
        sync.queue_cover_write(db, &book.id, bytes);
    }
    if let (Some(path), Some(bytes)) = (cover_path.as_deref(), cover_bytes) {
        book.cover_path = Some(path.to_string());
        book.has_cover = true;
        book.cover_thumb = thumbs::write_logged(db, &book.id, path, bytes);
    }
    Ok(())
}

fn import_user_selected_path(
    path: &Path,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> AppResult<Imported> {
    let file_path = path
        .to_str()
        .ok_or_else(|| AppError::Other("BOOK_IMPORT_PATH_INVALID".to_string()))?;
    let mut book = match do_import_from_path(file_path, db, sync)? {
        Imported::New(book) => book,
        Imported::OnShelf(mut book) => {
            prepare_again_now_the_file_is_here(&mut book, db, app)?;
            resolve_book_paths(&mut book, db, Some(app))?;
            return Ok(Imported::OnShelf(book));
        }
    };
    if book.render_format.as_deref() == Some("text") {
        schedule_text_book_preparation(app.clone(), book.id.clone());
    } else if is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref()) {
        // Grounding indexing for these runs when the conversion publishes,
        // reading the converted EPUB rather than the raw source.
        schedule_book_conversion(app.clone(), book.id.clone());
    } else {
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book.id.clone(),
            crate::background_jobs::Priority::Batch,
        );
        // Difficulty is readable straight from the imported file. Text and
        // conversion books get theirs when their preparation publishes,
        // which is the first moment their text exists.
        crate::commands::book_difficulty::schedule_book_difficulty(app.clone(), book.id.clone());
    }
    resolve_book_paths(&mut book, db, Some(app))?;
    Ok(Imported::New(book))
}

/// One file's outcome within a dialog-driven import batch that failed —
/// paired with `imported` on `ImportBatchResult` so the caller can report a
/// partial success ("N imported, M failed") instead of the whole picker
/// selection dying on its first bad file.
#[derive(Debug, Clone, Serialize)]
pub struct ImportFailure {
    pub file_name: String,
    pub error: String,
}

/// Result of a (possibly multi-file) dialog import. All three empty means the
/// user cancelled the picker — that is not itself an error.
#[derive(Debug, Default, Serialize)]
pub struct ImportBatchResult {
    pub imported: Vec<Book>,
    pub failures: Vec<ImportFailure>,
    /// Books the picked files had already made, left as they are: the shelf
    /// says so and shows where they are.
    pub on_shelf: Vec<Book>,
}

impl ImportBatchResult {
    /// Records one picked file's outcome.
    fn add(&mut self, file_name: String, path: &Path, outcome: AppResult<Imported>) {
        match outcome {
            Ok(Imported::New(book)) => self.imported.push(book),
            Ok(Imported::OnShelf(book)) => self.on_shelf.push(book),
            Err(error) => {
                log::warn!(
                    "import_book_from_dialog: failed for {}: {error}",
                    path.display()
                );
                self.failures.push(ImportFailure {
                    file_name,
                    error: error.to_string(),
                });
            }
        }
    }
}

/// Import through a native file chooser, one or many files at once. The
/// webview never supplies an arbitrary path, which keeps this command within
/// Tauri's file-scope model.
///
/// Each file is imported independently: one bad file (unsupported content,
/// a corrupt archive, …) is recorded in `failures` and the rest of the
/// selection still goes through, rather than the whole batch aborting on the
/// first error — the same "skip and keep going" contract
/// `import_external_paths` already gives drag-and-drop. A file whose book is
/// already on the shelf is not imported again (`do_import_from_path`).
///
/// Emits `book-imported` once per successful batch (not once per file) so
/// every listener — including onboarding's first-run import, which has no
/// other way to learn the library changed underneath it — refreshes exactly
/// once per picker round-trip instead of once per file.
#[tauri::command]
pub async fn import_book_from_dialog(
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<ImportBatchResult> {
    // Android's picker hands out `content://` URIs, not paths; the platform
    // copies them into the cache first (platform/book_intake.rs).
    if crate::platform::book_intake::HAS_NATIVE_PICKER {
        let picker_app = app.clone();
        let received = tauri::async_runtime::spawn_blocking(move || {
            crate::platform::book_intake::native_picker(&picker_app)
        })
        .await
        .map_err(|error| AppError::Other(error.to_string()))??;
        return Ok(import_received_batch(received, &db, &sync, &app));
    }

    let Some(selected) = app
        .dialog()
        .file()
        .add_filter("Books", IMPORTABLE_BOOK_EXTENSIONS)
        .blocking_pick_files()
    else {
        return Ok(ImportBatchResult::default());
    };

    let mut result = ImportBatchResult::default();
    for file in selected {
        let file_name = file
            .as_path()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("?")
            .to_string();
        let path = match file.into_path() {
            Ok(path) => path,
            Err(_) => {
                result.failures.push(ImportFailure {
                    file_name,
                    error: "BOOK_IMPORT_PATH_INVALID".to_string(),
                });
                continue;
            }
        };
        let outcome = import_user_selected_path(&path, &db, &sync, &app);
        result.add(file_name, &path, outcome);
    }

    if !result.imported.is_empty() {
        let _ = app.emit("book-imported", ());
    }
    Ok(result)
}

/// One picker round-trip on a platform with its own picker: the same
/// per-file contract as the dialog path, with files Lantern cannot open
/// reported as `UNSUPPORTED_FORMAT` (that picker shows every type).
fn import_received_batch(
    received: crate::platform::book_intake::Received,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> ImportBatchResult {
    let mut result = ImportBatchResult {
        failures: received_failures(&received),
        ..ImportBatchResult::default()
    };
    for file in &received.files {
        let path = file.path();
        if !is_importable_book_path(path) {
            result.failures.push(ImportFailure {
                file_name: display_file_name(path),
                error: "UNSUPPORTED_FORMAT".to_string(),
            });
            continue;
        }
        let outcome = import_user_selected_path(path, db, sync, app);
        result.add(display_file_name(path), path, outcome);
    }
    // `received` drops here, deleting the cache copies.
    drop(received);
    if !result.imported.is_empty() {
        let _ = app.emit("book-imported", ());
    }
    result
}

fn received_failures(received: &crate::platform::book_intake::Received) -> Vec<ImportFailure> {
    received
        .failures
        .iter()
        .map(|(name, error)| ImportFailure {
            file_name: name.clone(),
            error: error.clone(),
        })
        .collect()
}

/// Books another app opened in or shared to Lantern (Android): one delivery
/// is one request to open, like a double-click on the desktop
/// (`open_external_paths`). The cache copies are deleted when it is done.
pub(crate) fn import_received_files(
    received: crate::platform::book_intake::Received,
    app: AppHandle,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} opened file(s), the library is not open",
                received.files.len()
            );
            return;
        };
        let failures = received_failures(&received);
        let paths = received
            .files
            .iter()
            .map(|f| f.path().to_path_buf())
            .collect();
        open_paths(paths, failures, &db, &sync, &app);
        drop(received);
    });
}

/// Native drag/drop events have already been approved by the operating
/// system. They are handled in Rust instead of forwarding a path through a
/// webview command.
///
/// The event arrives on the main thread, and an import parses, hashes and
/// copies the whole file, so the work runs on the blocking pool: a large PDF
/// dropped on the window must not freeze the UI. Results still arrive as the
/// `book-import-started` / `book-imported` / `book-import-finished` events;
/// books that were already on the shelf come back in the last, for the shelf
/// to point at.
pub(crate) fn import_external_paths(paths: Vec<PathBuf>, app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        // Absent on the startup failure page, where there is no library to
        // import into.
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} dropped file(s), the library is not open",
                paths.len()
            );
            return;
        };
        let batch = import_paths(paths, Vec::new(), &db, &sync, &app);
        announce_finished(&app, &batch.failures, &batch.on_shelf);
    });
}

/// The book the OS last asked Lantern to open, until the library window takes
/// it (`take_open_request`). Kept, not only announced: the book that launched
/// the app is imported before the page is listening, so the page is told again
/// once it is up (`announce_open_request`).
#[derive(Default)]
pub struct OpenRequest(std::sync::Mutex<Option<String>>);

impl OpenRequest {
    fn slot(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The id of the book waiting to be opened, if any; taking it clears it.
#[tauri::command]
pub fn take_open_request(request: State<'_, OpenRequest>) -> Option<String> {
    request.slot().take()
}

/// Tells the library window again that a book is waiting, once its page is up
/// (`app_ready`). The page asks for nothing at startup, so a launch without a
/// book costs it no call; and its listener is registered by an async call of
/// its own that can land just after `app_ready`, so this repeats for a moment
/// until the book is taken.
pub(crate) fn announce_open_request(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for wait_ms in [0, 500, 2000] {
            tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
            let waiting = app
                .try_state::<OpenRequest>()
                .is_some_and(|request| request.slot().is_some());
            if !waiting {
                return;
            }
            let _ = app.emit("book-open-requested", ());
        }
    });
}

/// Books the OS asked Lantern to open: a double-click or 打开方式 on Windows,
/// handed over by `platform::open_files` as one list per launch, in the order
/// the launches came, and 打开方式 or a drop on the Dock icon on macOS
/// (`RunEvent::Opened`). Imported like a drop, with the same events and toast;
/// when a launch brought one book, the library window then opens it
/// (`src/components/OpenRequests.tsx`), since the reader asked to read it, not
/// only to add it, and a book already on the shelf opens where it was left.
/// Explorer starts one launch per file when several are opened at once, so
/// all are imported and the last stays open.
pub(crate) fn open_external_paths(launches: Vec<Vec<PathBuf>>, app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        let (Some(db), Some(sync)) = (app.try_state::<Db>(), app.try_state::<SyncWriter>()) else {
            log::warn!(
                "import: ignoring {} opened file(s), the library is not open",
                launches.iter().map(Vec::len).sum::<usize>()
            );
            return;
        };
        for paths in launches {
            open_paths(paths, Vec::new(), &db, &sync, &app);
        }
    });
}

/// One request from the OS to open `paths`: imports what is new, and when it
/// comes to one book, new or already on the shelf, asks the library window to
/// open it.
fn open_paths(
    paths: Vec<PathBuf>,
    failures: Vec<ImportFailure>,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) {
    let batch = import_paths(paths, failures, db, sync, app);
    let book = match (batch.imported.as_slice(), batch.on_shelf.as_slice()) {
        ([book], []) | ([], [book]) => Some(book.id.clone()),
        _ => None,
    };
    // The book that opens needs no word that it was on the shelf already.
    let on_shelf: &[Book] = if book.is_some() { &[] } else { &batch.on_shelf };
    announce_finished(app, &batch.failures, on_shelf);
    if let (Some(id), Some(request)) = (book, app.try_state::<OpenRequest>()) {
        log::info!("open with: opening book {id}");
        *request.slot() = Some(id);
        let _ = app.emit("book-open-requested", ());
    }
}

/// What one batch of dropped or opened files came to.
struct ImportedPaths {
    imported: Vec<Book>,
    on_shelf: Vec<Book>,
    failures: Vec<ImportFailure>,
}

/// `book-import-finished`'s payload.
#[derive(Clone, Serialize)]
struct ImportFinished<'a> {
    failures: &'a [ImportFailure],
    on_shelf: &'a [Book],
}

/// Ends the batch `import_paths` announced: `book-import-finished` with every
/// failure — files of a kind Lantern cannot open included — and the books
/// that were on the shelf already, for the shelf to say so and point at them.
fn announce_finished(app: &AppHandle, failures: &[ImportFailure], on_shelf: &[Book]) {
    let _ = app.emit("book-import-finished", ImportFinished { failures, on_shelf });
}

/// Announces the batch so the shelf can show the same "importing" toast as
/// the Import button: `book-import-started` before the first file and
/// `book-imported` with each new book. The caller ends it
/// (`announce_finished`).
fn import_paths(
    paths: Vec<PathBuf>,
    mut failures: Vec<ImportFailure>,
    db: &Db,
    sync: &SyncWriter,
    app: &AppHandle,
) -> ImportedPaths {
    let mut importable = Vec::new();
    for path in paths {
        if path.is_file() && is_importable_book_path(&path) {
            importable.push(path);
        } else {
            failures.push(ImportFailure {
                file_name: display_file_name(&path),
                error: "UNSUPPORTED_FORMAT".to_string(),
            });
        }
    }
    let _ = app.emit("book-import-started", importable.len());
    let mut imported = Vec::new();
    let mut on_shelf = Vec::new();
    for path in importable {
        match import_user_selected_path(path.as_path(), db, sync, app) {
            Ok(Imported::New(book)) => {
                let _ = app.emit("book-imported", &book);
                imported.push(book);
            }
            Ok(Imported::OnShelf(book)) => on_shelf.push(book),
            Err(error) => {
                log::warn!(
                    "import_book: native import failed for {}: {error}",
                    path.display()
                );
                failures.push(ImportFailure {
                    file_name: display_file_name(&path),
                    error: error.to_string(),
                });
            }
        }
    }
    ImportedPaths {
        imported,
        on_shelf,
        failures,
    }
}

fn display_file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("?")
        .to_string()
}

fn is_importable_book_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            IMPORTABLE_BOOK_EXTENSIONS
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
}

/// What importing a file came to.
#[derive(Debug)]
pub(crate) enum Imported {
    /// A new book on the shelf.
    New(Book),
    /// The book already on the shelf that was made from this same file. Not
    /// imported again: a second copy would start from the first page, with
    /// none of the first one's notes.
    OnShelf(Book),
}

/// Imports the file at `file_path`, unless a book made from the same file is
/// already on the shelf: the one rule every way in shares (the Import button,
/// a drop on the window, a book opened from the file manager or shared from
/// another app, an MCP client). The same file is the same bytes
/// (`source_sha256`), wherever it lies and whatever it is called; one byte
/// changed is another book. A deleted book is not on the shelf (its row is
/// gone, only a tombstone is left), so its file comes in as a new book.
pub(crate) fn do_import_from_path(
    file_path: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Imported> {
    let format = detect_import_format(Path::new(&file_path))?;
    let source_sha256 = source_sha256(Path::new(file_path))?;
    // Held from the look at the shelf to the insert: the same file imported
    // twice at once (a double-click repeated while the first copy is still
    // being made) finds the first one's book instead of adding a second.
    let _same_file = SameFileImport::claim(&source_sha256);
    if let Some(book) = book_from_same_file(db, &source_sha256)? {
        log::info!(
            "import_book: {file_path} is already on the shelf as {}",
            book.id
        );
        restore_missing_file(Path::new(file_path), &source_sha256, &book, db, sync);
        return Ok(Imported::OnShelf(book));
    }
    let _mutation = sync.mutation_guard()?;
    log::info!(
        "import_book: start file={file_path} format={}",
        format.source_name()
    );
    let book = match format {
        ImportFormat::Pdf => import_pdf(file_path, source_sha256, db, sync),
        ImportFormat::Epub => import_epub(file_path, source_sha256, db, sync),
        ImportFormat::Txt => import_text(file_path, source_sha256, "txt", db, sync),
        ImportFormat::Markdown => import_text(file_path, source_sha256, "markdown", db, sync),
        ImportFormat::Html => import_text(file_path, source_sha256, "html", db, sync),
        ImportFormat::Mobi | ImportFormat::Fb2 | ImportFormat::Fbz | ImportFormat::Cbz => {
            import_native(file_path, source_sha256, format, db, sync)
        }
    }?;
    Ok(Imported::New(book))
}

/// Puts back the file of a book on the shelf that this device does not have
/// (it never came down from the cloud drive, or was lost), from the same file
/// opened or imported again. The book's file is a copy of the file it was
/// imported from, so the bytes are checked against the book's while they are
/// copied, and land under the book's own name only when they match. An iCloud
/// placeholder is left to iCloud, which brings the file down when the book
/// opens. When it cannot be done, the book is left as it was: it opens, or
/// says its file is missing, as before.
fn restore_missing_file(from: &Path, source_sha256: &str, book: &Book, db: &Db, sync: &SyncWriter) {
    let restore = || -> AppResult<bool> {
        let to = db.resolve_path(source_copy(book))?;
        if icloud::file_availability(&to) != icloud::FileAvailability::Missing {
            return Ok(false);
        }
        let _mutation = sync.mutation_guard()?;
        copy_if_same(from, &to, source_sha256)
    };
    match restore() {
        Ok(true) => log::info!(
            "import_book: put back the missing file of {} from {}",
            book.id,
            from.display()
        ),
        Ok(false) => {}
        Err(error) => log::warn!(
            "import_book: could not put back the missing file of {}: {error}",
            book.id
        ),
    }
}

/// The book's own copy of the file it was imported from, the file its
/// `source_sha256` is the hash of (stored as `file_path` too, except by the
/// oldest books, which have no `source_file_path`).
pub(super) fn source_copy(book: &Book) -> &str {
    book.source_file_path.as_deref().unwrap_or(&book.file_path)
}

/// Copies `from` to `to` through a temporary file beside it, hashing the bytes
/// on the way: `to` appears, whole, only when they hash to `sha256`. A
/// temporary file's name starts with a dot, which the cloud drive's transfer
/// leaves alone (`sync::remote::paths::classify`). Returns whether it copied.
pub(super) fn copy_if_same(from: &Path, to: &Path, sha256: &str) -> AppResult<bool> {
    let parent = to
        .parent()
        .ok_or_else(|| AppError::Other("BOOK_FILE_PATH_INVALID".to_string()))?;
    fs::create_dir_all(parent)?;
    let mut source = fs::File::open(from)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        temporary.write_all(&buffer[..read])?;
    }
    if format!("{:x}", hasher.finalize()) != sha256 {
        return Ok(false);
    }
    temporary.as_file().sync_all()?;
    temporary.persist(to).map_err(|error| error.error)?;
    Ok(true)
}

/// A book on the shelf whose preparation (a TXT made readable, a MOBI
/// converted) stopped because this device did not have its file, now that the
/// file is here: it is prepared again, as its retry button would.
fn prepare_again_now_the_file_is_here(book: &mut Book, db: &Db, app: &AppHandle) -> AppResult<()> {
    if !preparation_stopped_for_a_missing_file(book) {
        return Ok(());
    }
    let here = db
        .resolve_path(source_copy(book))
        .is_ok_and(|path| icloud::file_availability(&path) == icloud::FileAvailability::Available);
    if !here {
        return Ok(());
    }
    let again = if book.render_format.as_deref() == Some("text") {
        super::text_prepare::prepare_again(db, app, &book.id)?
    } else {
        super::convert_prepare::convert_again(db, app, &book.id)?
    };
    if again {
        book.preparation_state = "pending".to_string();
        book.preparation_error = None;
    }
    Ok(())
}

/// Whether the book's preparation failed only for want of its file here.
pub(super) fn preparation_stopped_for_a_missing_file(book: &Book) -> bool {
    let preparing = book.render_format.as_deref() == Some("text")
        || is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref());
    preparing
        && book.preparation_state == "failed"
        && matches!(
            book.preparation_error.as_deref(),
            Some("SOURCE_UNAVAILABLE" | "TEXT_SOURCE_UNAVAILABLE")
        )
}

/// The book on the shelf made from the file with this hash, the first one
/// when two devices brought the same file in before they synced.
fn book_from_same_file(db: &Db, source_sha256: &str) -> AppResult<Option<Book>> {
    use rusqlite::OptionalExtension;
    let id: Option<String> = db
        .reader()
        .query_row(
            "SELECT id FROM books WHERE source_sha256 = ?1 ORDER BY created_at, id LIMIT 1",
            params![source_sha256],
            |row| row.get(0),
        )
        .optional()?;
    id.map(|id| super::query::query_book(db, &id)).transpose()
}

/// The files being imported right now, by hash.
static IMPORTING: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());
static IMPORT_DONE: std::sync::Condvar = std::sync::Condvar::new();

/// This thread's claim on importing one file: a second import of the same
/// file waits until the first has put its book on the shelf (or failed).
/// Imports of different files never wait for each other.
struct SameFileImport(String);

impl SameFileImport {
    fn claim(source_sha256: &str) -> Self {
        let mut importing = IMPORTING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while importing.contains(source_sha256) {
            importing = IMPORT_DONE
                .wait(importing)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        importing.insert(source_sha256.to_string());
        Self(source_sha256.to_string())
    }
}

impl Drop for SameFileImport {
    fn drop(&mut self) {
        IMPORTING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.0);
        IMPORT_DONE.notify_all();
    }
}
