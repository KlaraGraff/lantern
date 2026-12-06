//! Source-format → EPUB conversion pipeline (skeleton).
//!
//! Mirrors the crash-safe state machine in [`super::text_prepare`], but drives
//! books whose reader format is EPUB while their *source* is some other format
//! (MOBI/AZW/AZW3 today; scanned PDF later). The converted EPUB is a **local,
//! non-synced derivative**: it lives under `local_data_dir()/prepared/` exactly
//! like the text pipeline's prepared JSON, so every device re-converts from the
//! synced source and no derived bytes ever enter iCloud.
//!
//! The machine is converter-agnostic behind the [`Converter`] seam. The
//! production backend (route A) shells out to Calibre's `ebook-convert` for
//! MOBI-family sources; import only routes a book through this machine when
//! that backend is detected, so machines without Calibre gracefully keep the
//! current native-reader behaviour for new imports. Scanned-PDF OCR arrives in
//! a later phase as another `Converter`.

use super::*;
use std::ffi::OsStr;
use std::io::Read;
use std::process::Stdio;
use std::time::{Duration, Instant};

/// Pluggable conversion backend. Implementations read the synced source file
/// and write a valid EPUB to `dest`. They must not touch the database or the
/// source file; the state machine owns all of that.
pub(super) trait Converter: Send + Sync {
    /// Convert `source` (of `source_format`) into an EPUB written to `dest`.
    /// `dest`'s parent directory is guaranteed to exist. On error the machine
    /// marks the book `failed` and surfaces the message.
    fn convert(&self, source: &Path, dest: &Path, source_format: &str) -> AppResult<()>;
}

/// Fallback for source formats no production backend handles yet: fail
/// cleanly rather than silently producing nothing.
pub(super) struct UnsupportedConverter;

impl Converter for UnsupportedConverter {
    fn convert(&self, _source: &Path, _dest: &Path, source_format: &str) -> AppResult<()> {
        Err(AppError::Other(format!(
            "CONVERSION_UNSUPPORTED:{source_format}"
        )))
    }
}

// ---------------------------------------------------------------------------
// Route A: Calibre's `ebook-convert` as the MOBI-family backend.
// ---------------------------------------------------------------------------

/// Source formats route A can convert today.
const CALIBRE_SOURCE_FORMATS: &[&str] = &["mobi", "azw", "azw3"];

/// Hard cap on a single `ebook-convert` run. Large KF8 books convert in tens
/// of seconds; ten minutes means the tool is wedged, not slow.
const CONVERSION_TIMEOUT: Duration = Duration::from_secs(600);

/// `ebook-convert --version` answers within seconds even on cold start;
/// anything slower is not a usable installation.
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

struct CommandOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Run `executable` with `args`, killing it at `timeout`. Arguments are passed
/// as an array — never through a shell — so book paths cannot smuggle options
/// or commands. Both pipes are drained on threads so a chatty child cannot
/// dead-lock against a full pipe while we poll for exit.
fn run_command_with_timeout(
    executable: &Path,
    args: &[&OsStr],
    timeout: Duration,
) -> AppResult<CommandOutput> {
    let mut child = crate::platform::process::background_command(executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| AppError::Other(format!("CONVERTER_SPAWN_FAILED:{error}")))?;

    fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut buffer = String::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_string(&mut buffer);
            }
            buffer
        })
    }
    let stdout_thread = drain(child.stdout.take());
    let stderr_thread = drain(child.stderr.take());

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(AppError::Other("CONVERSION_TIMEOUT".to_string()));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::Other(error.to_string()));
            }
        }
    };
    Ok(CommandOutput {
        success: status.success(),
        stdout: stdout_thread.join().unwrap_or_default(),
        stderr: stderr_thread.join().unwrap_or_default(),
    })
}

/// Locate a working `ebook-convert`, validating each candidate with a version
/// probe (a stray non-Calibre binary of the same name is rejected). The
/// candidates are PATH and Calibre's usual install folders on this OS
/// (`platform::calibre`): a GUI app on macOS launches with a minimal PATH, and
/// a Lantern started before Calibre was installed on Windows does not see the
/// folder the installer added to PATH.
pub(super) fn detect_ebook_convert() -> Option<PathBuf> {
    crate::platform::calibre::ebook_convert_candidates()
        .into_iter()
        .find(|path| {
            path.is_file()
                && run_command_with_timeout(path, &[OsStr::new("--version")], VERSION_PROBE_TIMEOUT)
                    .map(|output| output.success && output.stdout.contains("calibre"))
                    .unwrap_or(false)
        })
}

/// Whether this computer has Calibre's `ebook-convert` where Lantern looks.
/// Only whether the file is there, without starting it, so a settings page
/// can ask without waiting; converting still checks it is really Calibre.
/// Off the main thread: a PATH folder can be a slow network drive.
#[tauri::command(async)]
pub fn book_conversion_available() -> bool {
    crate::platform::calibre::ebook_convert_candidates()
        .iter()
        .any(|path| path.is_file())
}

/// Import-time gate: route a fresh import through the conversion pipeline
/// only when a backend for its format is actually present, so machines
/// without Calibre keep the native read-only path (graceful degradation).
pub(crate) fn conversion_backend_available(source_format: &str) -> bool {
    CALIBRE_SOURCE_FORMATS.contains(&source_format) && detect_ebook_convert().is_some()
}

/// Single line of tool output short enough for `preparation_error` (the UI
/// surfaces it verbatim on failure).
fn tool_error_excerpt(output: &CommandOutput) -> String {
    let text = if output.stderr.trim().is_empty() {
        &output.stdout
    } else {
        &output.stderr
    };
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("no tool output")
        .chars()
        .take(300)
        .collect()
}

struct CalibreConverter {
    executable: PathBuf,
}

impl Converter for CalibreConverter {
    fn convert(&self, source: &Path, dest: &Path, _source_format: &str) -> AppResult<()> {
        // `ebook-convert` infers the output format from `dest`'s extension,
        // which is why the machine's temp sidecar must end in `.epub`.
        let output = run_command_with_timeout(
            &self.executable,
            &[source.as_os_str(), dest.as_os_str()],
            CONVERSION_TIMEOUT,
        )?;
        if !output.success {
            return Err(AppError::Other(format!(
                "CONVERSION_TOOL_FAILED:{}",
                tool_error_excerpt(&output)
            )));
        }
        Ok(())
    }
}

/// Production dispatch by source format. Calibre is re-detected per job, so
/// installing it after a failure makes the retry just work; a job for a book
/// imported while Calibre was present but run after its removal fails with a
/// clear `CALIBRE_MISSING` instead of hanging.
struct ProductionConverter;

impl Converter for ProductionConverter {
    fn convert(&self, source: &Path, dest: &Path, source_format: &str) -> AppResult<()> {
        if CALIBRE_SOURCE_FORMATS.contains(&source_format) {
            let executable = detect_ebook_convert()
                .ok_or_else(|| AppError::Other("CALIBRE_MISSING".to_string()))?;
            return CalibreConverter { executable }.convert(source, dest, source_format);
        }
        UnsupportedConverter.convert(source, dest, source_format)
    }
}

fn production_converter() -> &'static dyn Converter {
    &ProductionConverter
}

#[derive(Debug, Serialize, Clone)]
struct ConversionChanged {
    book_id: String,
    state: String,
}

/// True when a book renders as EPUB but originated from a different source
/// format — i.e. it is a conversion artifact rather than a native EPUB. A
/// missing/`"epub"` source format means native EPUB (not converted).
pub(crate) fn is_conversion_book(render_format: Option<&str>, source_format: Option<&str>) -> bool {
    render_format == Some("epub") && !matches!(source_format, None | Some("epub"))
}

/// Local, non-synced path of the converted EPUB for `book_id`. Versioned so a
/// `CONVERSION_VERSION` bump invalidates stale artifacts without a migration.
pub(crate) fn converted_document_path(local_dir: &Path, book_id: &str) -> PathBuf {
    local_dir
        .join("prepared")
        .join(format!("{book_id}.converted.v{CONVERSION_VERSION}.epub"))
}

fn cleanup_obsolete_converted_documents(local_dir: &Path, book_id: &str) {
    // Empty while CONVERSION_VERSION == 1 (no prior versions to sweep); becomes
    // a real range once the version is bumped and old artifacts must be purged.
    #[allow(clippy::reversed_empty_ranges)]
    for version in 1..CONVERSION_VERSION {
        let path = local_dir
            .join("prepared")
            .join(format!("{book_id}.converted.v{version}.epub"));
        let _ = fs::remove_file(&path);
    }
    // Sweep the in-progress temp sidecar for the current version, if orphaned.
    if let Ok(tmp) = converted_temporary_path(&converted_document_path(local_dir, book_id)) {
        let _ = fs::remove_file(tmp);
    }
}

/// In-progress sidecar next to the final artifact. Hidden (dot-prefixed) so
/// it is clearly not a finished book, but still `.epub`-suffixed because
/// converters like `ebook-convert` choose their output format from the
/// destination extension.
pub(super) fn converted_temporary_path(path: &Path) -> AppResult<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Other("CONVERSION_PATH_INVALID".to_string()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| AppError::Other("CONVERSION_PATH_INVALID".to_string()))?
        .to_string_lossy();
    Ok(parent.join(format!(".{file_name}.tmp.epub")))
}

/// Whether a usable converted EPUB already exists on disk for this version.
pub(crate) fn converted_artifact_exists(local_dir: &Path, book_id: &str) -> bool {
    converted_document_path(local_dir, book_id)
        .metadata()
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

#[derive(Clone, Debug)]
struct ConversionSource {
    file_path: Option<String>,
    format: Option<String>,
    sha256: Option<String>,
    conversion_version: i32,
}

/// The predicate identifying a conversion job at a given state. Kept in one
/// place so every guarded UPDATE stays consistent.
const CONVERSION_PREDICATE: &str =
    "render_format = 'epub' AND source_format IS NOT NULL AND source_format <> 'epub'";

fn emit_conversion_changed<R: tauri::Runtime>(app: &AppHandle<R>, book_id: &str, state: &str) {
    let _ = app.emit(
        "book-preparation-changed",
        ConversionChanged {
            book_id: book_id.to_string(),
            state: state.to_string(),
        },
    );
}

pub(super) fn transition_conversion_state(
    db: &Db,
    book_id: &str,
    expected_state: &str,
    next_state: &str,
    error: Option<&str>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let changed = conn.execute(
        &format!(
            "UPDATE books
             SET preparation_state = ?1, preparation_error = ?2
             WHERE id = ?3 AND {CONVERSION_PREDICATE} AND preparation_state = ?4"
        ),
        params![next_state, error, book_id, expected_state],
    )?;
    Ok(changed == 1)
}

/// Confirm the still-preparing job matches the source snapshot we started from,
/// so a concurrent re-import/format change discards this stale worker.
fn conversion_job_is_current(
    conn: &rusqlite::Connection,
    book_id: &str,
    source: &ConversionSource,
) -> AppResult<bool> {
    let current = conn.query_row(
        &format!(
            "SELECT EXISTS(
                 SELECT 1 FROM books
                 WHERE id = ?1 AND {CONVERSION_PREDICATE}
                   AND preparation_state = 'preparing'
                   AND source_file_path IS ?2
                   AND source_format IS ?3
                   AND source_sha256 IS ?4
                   AND COALESCE(conversion_version, 0) = ?5
             )"
        ),
        params![
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(current)
}

fn update_current_conversion_job(
    db: &Db,
    book_id: &str,
    source: &ConversionSource,
    next_state: &str,
    error: Option<&str>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    let changed = conn.execute(
        &format!(
            "UPDATE books
             SET preparation_state = ?1, preparation_error = ?2
             WHERE id = ?3 AND {CONVERSION_PREDICATE}
               AND preparation_state = 'preparing'
               AND source_file_path IS ?4
               AND source_format IS ?5
               AND source_sha256 IS ?6
               AND COALESCE(conversion_version, 0) = ?7"
        ),
        params![
            next_state,
            error,
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

fn publish_current_conversion_job(
    db: &Db,
    book_id: &str,
    source: &ConversionSource,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    if !conversion_job_is_current(&conn, book_id, source)? {
        return Ok(false);
    }
    let changed = conn.execute(
        &format!(
            "UPDATE books
             SET preparation_state = 'ready', preparation_error = NULL
             WHERE id = ?1 AND {CONVERSION_PREDICATE}
               AND preparation_state = 'preparing'
               AND source_file_path IS ?2
               AND source_format IS ?3
               AND source_sha256 IS ?4
               AND COALESCE(conversion_version, 0) = ?5"
        ),
        params![
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

/// Core job body, parameterized on the converter so tests can inject a fake.
fn run_conversion_with<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    converter: &dyn Converter,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(book_id)?;
    let db = app.state::<Db>();
    let local_dir = app.state::<LocalDir>();

    // Claim the job: pending → preparing, capturing the source snapshot.
    let source = {
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let changed = conn.execute(
            &format!(
                "UPDATE books
                 SET preparation_state = 'preparing', preparation_error = NULL
                 WHERE id = ?1 AND {CONVERSION_PREDICATE} AND preparation_state = 'pending'"
            ),
            params![book_id],
        )?;
        if changed == 0 {
            return Ok(());
        }
        conn.query_row(
            "SELECT source_file_path, source_format, source_sha256,
                    COALESCE(conversion_version, 0) AS conversion_version
             FROM books WHERE id = ?1",
            params![book_id],
            |row| {
                Ok(ConversionSource {
                    file_path: row.get("source_file_path")?,
                    format: row.get("source_format")?,
                    sha256: row.get("source_sha256")?,
                    conversion_version: row.get("conversion_version")?,
                })
            },
        )?
    };
    emit_conversion_changed(app, book_id, "preparing");

    let dest = converted_document_path(&local_dir.0, book_id);

    // A usable artifact already on disk (e.g. interrupted after write, before
    // the DB flip) short-circuits to ready.
    if converted_artifact_exists(&local_dir.0, book_id)
        && publish_current_conversion_job(&db, book_id, &source)?
    {
        cleanup_obsolete_converted_documents(&local_dir.0, book_id);
        emit_conversion_changed(app, book_id, "ready");
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book_id.to_string(),
            crate::background_jobs::Priority::Batch,
        );
        // The converted EPUB is the first moment this book has readable text,
        // so it is also the first moment its difficulty can be counted.
        crate::commands::book_difficulty::schedule_book_difficulty(
            app.clone(),
            book_id.to_string(),
        );
        return Ok(());
    }

    let Some(source_file_path) = source.file_path.as_deref() else {
        if update_current_conversion_job(&db, book_id, &source, "failed", Some("SOURCE_MISSING"))? {
            emit_conversion_changed(app, book_id, "failed");
        }
        return Ok(());
    };
    let source_path = match db.resolve_path(source_file_path) {
        Ok(path) => path,
        Err(error) => {
            let message = error.to_string();
            if update_current_conversion_job(&db, book_id, &source, "failed", Some(&message))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    };
    match icloud::file_availability(&source_path) {
        icloud::FileAvailability::Available => {}
        icloud::FileAvailability::ICloudPlaceholder => {
            icloud::trigger_download_file(&source_path);
            if update_current_conversion_job(&db, book_id, &source, "pending", None)? {
                emit_conversion_changed(app, book_id, "pending");
            }
            return Ok(());
        }
        // `file_availability` never reports `Unreadable`; grouped here so an
        // unusable source fails the job rather than being read as present.
        icloud::FileAvailability::Missing | icloud::FileAvailability::Unreadable => {
            if update_current_conversion_job(
                &db,
                book_id,
                &source,
                "failed",
                Some("SOURCE_UNAVAILABLE"),
            )? {
                emit_conversion_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    }

    // Convert into a temp sidecar, then atomically promote to the final path so
    // a crash never leaves a half-written EPUB where a `ready` row points.
    let tmp = converted_temporary_path(&dest)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let _ = fs::remove_file(&tmp);
    let source_format = source.format.as_deref().unwrap_or("");
    let result = converter
        .convert(&source_path, &tmp, source_format)
        .and_then(|()| {
            if !tmp.is_file() {
                return Err(AppError::Other("CONVERSION_EMPTY_OUTPUT".to_string()));
            }
            let _ = fs::remove_file(&dest);
            fs::rename(&tmp, &dest)?;
            publish_current_conversion_job(&db, book_id, &source)
        });

    match result {
        Ok(true) => {
            cleanup_obsolete_converted_documents(&local_dir.0, book_id);
            emit_conversion_changed(app, book_id, "ready");
            crate::ai::grounding::index::schedule_index(
                app.clone(),
                book_id.to_string(),
                crate::background_jobs::Priority::Batch,
            );
            crate::commands::book_difficulty::schedule_book_difficulty(
                app.clone(),
                book_id.to_string(),
            );
        }
        Ok(false) => {
            // Job went stale mid-flight (re-import/format change). Drop our
            // artifact so the current job re-converts cleanly.
            let _ = fs::remove_file(&dest);
            let _ = fs::remove_file(&tmp);
            log::debug!("discarded stale conversion task for {book_id}");
        }
        Err(error) => {
            let _ = fs::remove_file(&tmp);
            let message = error.to_string();
            if update_current_conversion_job(&db, book_id, &source, "failed", Some(&message))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            log::warn!("conversion failed for {book_id}: {message}");
        }
    }
    Ok(())
}

fn run_conversion(app: &AppHandle, book_id: &str) -> AppResult<()> {
    run_conversion_with(app, book_id, production_converter())
}

pub fn schedule_book_conversion(app: AppHandle, book_id: String) {
    let thread_name = format!("convert-{}", &book_id[..book_id.len().min(8)]);
    let _ = std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            if let Err(error) = run_conversion(&app, &book_id) {
                log::warn!("conversion task failed for {book_id}: {error}");
            }
        });
}

fn pending_conversion_book_ids(db: &Db, recover_interrupted: bool) -> AppResult<Vec<String>> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if recover_interrupted {
        conn.execute(
            &format!(
                "UPDATE books SET preparation_state = 'pending', preparation_error = NULL
                 WHERE {CONVERSION_PREDICATE} AND preparation_state = 'preparing'"
            ),
            [],
        )?;
    }
    let mut statement = conn.prepare(&format!(
        "SELECT id FROM books
         WHERE {CONVERSION_PREDICATE} AND preparation_state = 'pending'
         ORDER BY id"
    ))?;
    let book_ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()
        .map_err(AppError::from)?;
    Ok(book_ids)
}

/// Every conversion book in the library, whatever state its conversion is
/// in. The grounding index's switch for these books
/// (`ai::grounding::source::INDEX_CONVERTED_BOOKS_KEY`) re-runs the index for
/// exactly this list.
pub(crate) fn conversion_book_ids(db: &Db) -> AppResult<Vec<String>> {
    let conn = db.reader();
    let mut statement = conn.prepare(&format!(
        "SELECT id FROM books WHERE {CONVERSION_PREDICATE} ORDER BY id"
    ))?;
    let book_ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()
        .map_err(AppError::from)?;
    Ok(book_ids)
}

fn schedule_pending_book_conversions_inner(app: AppHandle, recover_interrupted: bool) {
    let db = app.state::<Db>();
    match pending_conversion_book_ids(&db, recover_interrupted) {
        Ok(book_ids) => {
            for book_id in book_ids {
                schedule_book_conversion(app.clone(), book_id);
            }
        }
        Err(error) => log::warn!("conversion startup scan failed: {error}"),
    }
}

pub fn resume_interrupted_book_conversions(app: AppHandle) {
    schedule_pending_book_conversions_inner(app, true);
}

pub fn schedule_pending_book_conversions(app: AppHandle) {
    schedule_pending_book_conversions_inner(app, false);
}

/// Reader-side: return the local converted EPUB path, kicking preparation if
/// needed. Mirrors `get_text_book_document`'s state handling.
#[tauri::command]
pub fn get_converted_book_path(
    book_id: String,
    db: State<'_, Db>,
    local_dir: State<'_, LocalDir>,
    app: AppHandle,
) -> AppResult<String> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    let state: (String, Option<String>) = {
        let conn = db.reader();
        conn.query_row(
            &format!(
                "SELECT preparation_state, preparation_error
                 FROM books WHERE id = ?1 AND {CONVERSION_PREDICATE}"
            ),
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    };
    match state.0.as_str() {
        "ready" => {
            let path = converted_document_path(&local_dir.0, &book_id);
            if path.is_file() {
                Ok(path.to_string_lossy().to_string())
            } else {
                // Artifact vanished; re-run and report pending.
                if transition_conversion_state(&db, &book_id, "ready", "pending", None)? {
                    schedule_book_conversion(app, book_id);
                }
                Err(AppError::Other("CONVERSION_PENDING".to_string()))
            }
        }
        "pending" => {
            schedule_book_conversion(app, book_id);
            Err(AppError::Other("CONVERSION_PENDING".to_string()))
        }
        "preparing" => Err(AppError::Other("CONVERSION_PENDING".to_string())),
        "failed" => Err(AppError::Other(format!(
            "CONVERSION_FAILED:{}",
            state.1.unwrap_or_else(|| "UNKNOWN".to_string())
        ))),
        _ => Err(AppError::Other("CONVERSION_PENDING".to_string())),
    }
}

#[tauri::command]
pub fn retry_book_conversion(book_id: String, db: State<'_, Db>, app: AppHandle) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    convert_again(&db, &app, &book_id)?;
    Ok(())
}

/// Queues a failed conversion again. Returns whether it was failed.
pub(super) fn convert_again(db: &Db, app: &AppHandle, book_id: &str) -> AppResult<bool> {
    let again = transition_conversion_state(db, book_id, "failed", "pending", None)?;
    if again {
        emit_conversion_changed(app, book_id, "pending");
        schedule_book_conversion(app.clone(), book_id.to_string());
    }
    Ok(again)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    struct FakeConverter {
        bytes: Vec<u8>,
    }

    impl Converter for FakeConverter {
        fn convert(&self, _source: &Path, dest: &Path, _source_format: &str) -> AppResult<()> {
            fs::write(dest, &self.bytes)?;
            Ok(())
        }
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    /// Insert a conversion book (EPUB render format from a MOBI source).
    fn insert_conversion_book(db: &Db, id: &str, state: &str, sha: &str) {
        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format,
              source_file_path, source_sha256, conversion_version, preparation_state,
              preparation_error, status, progress, created_at, updated_at)
             VALUES (?1, 'Book', 'Author', ?2, 'mobi', 'mobi', 'epub', ?2, ?3, ?4, ?5,
                     'existing error', 'reading', 0, ?6, ?6)",
            params![
                id,
                format!("books/{id}.azw3"),
                sha,
                CONVERSION_VERSION,
                state,
                now
            ],
        )
        .unwrap();
    }

    fn conversion_source(id: &str, sha: &str) -> ConversionSource {
        ConversionSource {
            file_path: Some(format!("books/{id}.azw3")),
            format: Some("mobi".to_string()),
            sha256: Some(sha.to_string()),
            conversion_version: CONVERSION_VERSION,
        }
    }

    #[test]
    fn is_conversion_book_discriminates_native_epub() {
        assert!(is_conversion_book(Some("epub"), Some("mobi")));
        assert!(is_conversion_book(Some("epub"), Some("azw3")));
        // Native EPUB and text/pdf are not conversion books.
        assert!(!is_conversion_book(Some("epub"), Some("epub")));
        assert!(!is_conversion_book(Some("epub"), None));
        assert!(!is_conversion_book(Some("text"), Some("txt")));
        assert!(!is_conversion_book(Some("pdf"), Some("pdf")));
    }

    #[test]
    fn converted_path_is_versioned() {
        let path = converted_document_path(Path::new("/tmp/local"), "abc");
        assert_eq!(
            path,
            Path::new("/tmp/local")
                .join("prepared")
                .join(format!("abc.converted.v{CONVERSION_VERSION}.epub"))
        );
    }

    #[test]
    fn transition_state_is_guarded_and_scoped() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "c1", "failed", "hash1");
        // failed → pending succeeds once, then the guard blocks a repeat.
        assert!(transition_conversion_state(&db, "c1", "failed", "pending", None).unwrap());
        assert!(!transition_conversion_state(&db, "c1", "failed", "pending", None).unwrap());
        assert!(!transition_conversion_state(&db, "c1", "ready", "pending", None).unwrap());
    }

    #[test]
    fn native_epub_never_matches_conversion_predicate() {
        let (_dir, db) = setup();
        {
            let conn = db.conn.lock().unwrap();
            let now = chrono::Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, source_format, render_format,
                  preparation_state, status, progress, created_at, updated_at)
                 VALUES ('native', 'E', 'A', 'books/e.epub', 'epub', 'epub', 'epub',
                         'failed', 'reading', 0, ?1, ?1)",
                params![now],
            )
            .unwrap();
        }
        // A native EPUB in 'failed' must not be reachable by the conversion
        // state machine.
        assert!(!transition_conversion_state(&db, "native", "failed", "pending", None).unwrap());
        assert!(pending_conversion_book_ids(&db, true).unwrap().is_empty());
    }

    #[test]
    fn publish_flips_ready_and_guards_stale_source() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "c2", "preparing", "hash2");
        let source = conversion_source("c2", "hash2");
        // A stale snapshot (different hash) must not publish.
        let stale = conversion_source("c2", "OTHER");
        assert!(!publish_current_conversion_job(&db, "c2", &stale).unwrap());
        // The matching snapshot flips preparing → ready and clears the error.
        assert!(publish_current_conversion_job(&db, "c2", &source).unwrap());
        let (state, error): (String, Option<String>) = db
            .reader()
            .query_row(
                "SELECT preparation_state, preparation_error FROM books WHERE id = 'c2'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "ready");
        assert_eq!(error, None);
    }

    #[test]
    fn pending_scan_recovers_interrupted_only_with_flag() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "active", "preparing", "h-a");
        insert_conversion_book(&db, "queued", "pending", "h-q");
        // Without recovery: only the already-pending job is returned; the
        // in-flight 'preparing' one is left alone.
        assert_eq!(pending_conversion_book_ids(&db, false).unwrap(), ["queued"]);
        let active_state: String = db
            .reader()
            .query_row(
                "SELECT preparation_state FROM books WHERE id = 'active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active_state, "preparing");
        // With recovery: the interrupted 'preparing' job is reset to pending.
        let mut ids = pending_conversion_book_ids(&db, true).unwrap();
        ids.sort();
        assert_eq!(ids, ["active", "queued"]);
    }

    #[test]
    fn every_conversion_book_is_listed_whatever_its_state() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "ready", "ready", "h-r");
        insert_conversion_book(&db, "failed", "failed", "h-f");
        insert_conversion_book(&db, "queued", "pending", "h-q");
        {
            let conn = db.conn.lock().unwrap();
            let now = chrono::Utc::now().timestamp_millis();
            // A native EPUB and a MOBI read natively (no Calibre at import)
            // are not conversion books.
            for (id, format, render) in [("native", "epub", "epub"), ("plain-mobi", "mobi", "mobi")] {
                conn.execute(
                    "INSERT INTO books
                     (id, title, author, file_path, format, source_format, render_format,
                      status, progress, created_at, updated_at)
                     VALUES (?1, 'B', 'A', 'books/b', ?2, ?2, ?3, 'reading', 0, ?4, ?4)",
                    params![id, format, render, now],
                )
                .unwrap();
            }
        }
        assert_eq!(
            conversion_book_ids(&db).unwrap(),
            ["failed", "queued", "ready"]
        );
    }

    fn wait_for_index(db: &Db, book_id: &str, expected: crate::ai::grounding::IndexStatus) {
        let deadline = Instant::now() + Duration::from_secs(180);
        loop {
            let status = crate::ai::grounding::index::index_status(db, book_id).unwrap();
            if status == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "index stayed {status:?}, expected {expected:?}"
            );
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn set_setting(app: &tauri::App<tauri::test::MockRuntime>, key: &str, value: &str) {
        crate::commands::settings::set_setting(
            key.to_string(),
            value.to_string(),
            app.state::<Db>(),
            app.state::<SyncWriter>(),
        )
        .unwrap();
    }

    /// Calibre is found where it is installed, on PATH or not, and the
    /// settings row's question agrees. `calibre-windows.yml` installs it into
    /// Program Files and keeps it off PATH, as a Lantern that was already
    /// running when Calibre went in sees it; Linux CI has the distribution's
    /// package on PATH.
    /// `cargo test --lib calibre_ -- --ignored`
    #[test]
    #[ignore = "needs Calibre's ebook-convert"]
    fn calibre_is_found_where_it_is_installed() {
        let found = detect_ebook_convert().expect("Calibre's ebook-convert is found");
        assert!(book_conversion_available(), "the settings row sees it too");
        if std::env::consts::OS == "windows" {
            assert!(
                found.ends_with(Path::new("Calibre2").join("ebook-convert.exe")),
                "the installer's folder: {}",
                found.display()
            );
        }
    }

    /// The whole road a MOBI book takes, against a real Calibre: the check
    /// the 2026-12-05 audit asked for on item 13. A public-domain EPUB is made
    /// into a MOBI, imported, converted by the production converter, and
    /// indexed by the follow-up the conversion queues itself.
    ///
    /// - Switch off (the default): that follow-up records the book
    ///   unsupported, exactly as before.
    /// - Switch on, through the same two calls the settings row makes: the
    ///   index is built from the converted EPUB, a whole-book search reaches
    ///   the last chapter, and with spoiler protection on nothing past the
    ///   reading position comes back.
    /// - Off again: unsupported, and the chunks are gone.
    ///
    /// Needs Calibre's `ebook-convert` and a public EPUB named by
    /// `LANTERN_TEST_EPUB` (Pride and Prejudice: the release `test-assets-v1`,
    /// or `pride.epub` from `.github/actions/test-assets`):
    /// `LANTERN_TEST_EPUB=… cargo test --lib calibre_ -- --ignored --nocapture`
    #[test]
    #[ignore = "needs Calibre's ebook-convert and LANTERN_TEST_EPUB"]
    fn calibre_a_mobi_book_is_indexed_from_its_conversion_only_with_the_switch_on() {
        use crate::ai::grounding::{self, IndexStatus};

        let source_epub = PathBuf::from(
            std::env::var("LANTERN_TEST_EPUB").expect("LANTERN_TEST_EPUB names a public EPUB"),
        );
        let calibre = detect_ebook_convert().expect("Calibre's ebook-convert is installed");
        let work = TempDir::new().unwrap();
        let mobi = work.path().join("Pride and Prejudice.mobi");
        let made = run_command_with_timeout(
            &calibre,
            &[source_epub.as_os_str(), mobi.as_os_str()],
            CONVERSION_TIMEOUT,
        )
        .unwrap();
        assert!(made.success, "EPUB to MOBI: {}", tool_error_excerpt(&made));

        let (_dir, db) = setup();
        let local_dir = db.local_data_dir().unwrap();
        let sync = SyncWriter::new("dev-A".into());
        let Imported::New(book) = do_import_from_path(mobi.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("a new file came in as a book already on the shelf");
        };
        assert!(
            is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref()),
            "with Calibre present a MOBI is read through conversion"
        );
        let id = book.id.clone();

        let app = tauri::test::mock_app();
        assert!(app.manage(db.clone()));
        assert!(app.manage(sync));
        assert!(app.manage(crate::LocalDir(local_dir.clone())));
        assert!(app.manage(crate::background_jobs::BackgroundJobs::default()));

        run_conversion_with(app.handle(), &id, production_converter()).unwrap();
        let state: String = db
            .reader()
            .query_row(
                "SELECT preparation_state FROM books WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "ready");
        assert!(converted_artifact_exists(&local_dir, &id));

        // Off: the conversion's own follow-up leaves it where it always was.
        wait_for_index(&db, &id, IndexStatus::Unsupported);
        assert_eq!(grounding::index::ready_source_sha256(&db, &id).unwrap(), None);

        // On, the way the settings row does it: save, then ask again.
        set_setting(&app, grounding::source::INDEX_CONVERTED_BOOKS_KEY, "true");
        let asked = tauri::async_runtime::block_on(
            crate::commands::ai::ai_reindex_converted_books(app.handle().clone(), app.state::<Db>()),
        )
        .unwrap();
        assert_eq!(asked, 1);
        wait_for_index(&db, &id, IndexStatus::Ready);
        let artifact_hash = source_sha256(&converted_document_path(&local_dir, &id)).unwrap();
        assert_eq!(
            grounding::index::ready_source_sha256(&db, &id).unwrap().as_deref(),
            Some(artifact_hash.as_str()),
            "ready under the converted EPUB's hash, so a question does not see it as stale"
        );

        let (chunks, last_section): (i64, i64) = db
            .reader()
            .query_row(
                "SELECT COUNT(*), MAX(section_index) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        println!("indexed {chunks} chunks across {} sections", last_section + 1);
        assert!(chunks > 100 && last_section > 10, "the whole novel, not a page of it");

        // A question only the last chapter answers, asked of the whole book
        // the way a discussion turn retrieves for one (`ai_chat`, whole-book
        // route, a book over the full-text threshold), spoiler protection off
        // for this book.
        let question = "At the end of the book, how did Mrs. Bennet feel about getting \
                        rid of her two most deserving daughters?";
        let ending = |hits: &[grounding::RetrievedChunk]| {
            hits.iter()
                .find(|hit| hit.text.contains("most deserving daughters"))
                .map(|hit| hit.section_index)
        };
        set_setting(&app, &format!("book_spoiler_guard_{id}"), "off");
        let open = grounding::spoiler::resolve_chat_cutoff(&db, &id, None).unwrap();
        assert!(!open.active);
        let hits = grounding::retrieve(
            &db.reader(),
            &id,
            question,
            grounding::RETRIEVAL_BUDGET_TOKENS,
            open.cutoff,
        )
        .unwrap();
        let found = ending(&hits).expect("the last chapter reaches the model");
        println!(
            "{} excerpts, the ending among them from section {found} of {last_section}",
            hits.len()
        );
        assert!(found * 10 >= last_section * 9, "section {found} of {last_section}");
        let whole = grounding::retrieve::retrieve_all(&db.reader(), &id, open.cutoff).unwrap();
        assert_eq!(whole.len() as i64, chunks);
        assert_eq!(ending(&whole), Some(found));

        // Spoiler protection on, read as far as the fourth spine item: the
        // same question finds nothing beyond it, and neither does the
        // whole-book text a short book would be sent in full.
        set_setting(&app, &format!("book_spoiler_guard_{id}"), "on");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET current_cfi = 'epubcfi(/6/8!/4/2/1:0)', progress = 5 WHERE id = ?1",
                params![id],
            )
            .unwrap();
        let guarded = grounding::spoiler::resolve_chat_cutoff(&db, &id, None).unwrap();
        assert!(guarded.active);
        assert_eq!(
            guarded.cutoff,
            Some(grounding::retrieve::SpoilerCutoff::Section(3))
        );
        let hits = grounding::retrieve(
            &db.reader(),
            &id,
            question,
            grounding::RETRIEVAL_BUDGET_TOKENS,
            guarded.cutoff,
        )
        .unwrap();
        assert!(hits.iter().all(|hit| hit.section_index <= 3));
        assert_eq!(ending(&hits), None);
        let read_so_far =
            grounding::retrieve::retrieve_all(&db.reader(), &id, guarded.cutoff).unwrap();
        assert!(!read_so_far.is_empty());
        assert!(read_so_far.iter().all(|chunk| chunk.section_index <= 3));

        // Off again: back to unsupported, and nothing left to find.
        set_setting(&app, grounding::source::INDEX_CONVERTED_BOOKS_KEY, "false");
        tauri::async_runtime::block_on(crate::commands::ai::ai_reindex_converted_books(
            app.handle().clone(),
            app.state::<Db>(),
        ))
        .unwrap();
        wait_for_index(&db, &id, IndexStatus::Unsupported);
        let left: i64 = db
            .reader()
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn unsupported_converter_reports_format() {
        let err = UnsupportedConverter
            .convert(Path::new("/a"), Path::new("/b"), "mobi")
            .unwrap_err();
        assert!(err.to_string().contains("CONVERSION_UNSUPPORTED:mobi"));
    }

    #[test]
    fn fake_converter_writes_output() {
        let dir = TempDir::new().unwrap();
        let dest = dir.path().join("out.epub");
        FakeConverter {
            bytes: b"PK\x03\x04epub".to_vec(),
        }
        .convert(Path::new("/src"), &dest, "mobi")
        .unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"PK\x03\x04epub");
    }
}
