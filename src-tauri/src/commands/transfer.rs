//! 「导出到其他设备」/「从其他设备导入」 — the commands around
//! [`crate::sync::transfer`].
//!
//! The webview never supplies a path. Export asks where to save with the
//! native dialog; import asks which file to read, keeps the choice here, and
//! returns a preview. The merge then runs on that remembered file only.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::commands::sync::SyncState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::platform::book_intake;
use crate::sync::device::DeviceIdentity;
use crate::sync::transfer::{self, ExportOptions, ExportReport, ImportPreview, ImportReport};
use crate::sync::writer::SyncWriter;
use crate::sync::{migration, peers};
use crate::LocalDir;

/// The file the user picked in `transfer_choose_import`, waiting for the
/// confirm dialog.
#[derive(Default)]
pub struct PendingImport(Mutex<Option<Chosen>>);

/// A picked file. On Android it is a private copy of what the system picker
/// returned (`book_intake`), removed with `copy` once the import is done or
/// dismissed.
struct Chosen {
    path: PathBuf,
    _copy: Option<book_intake::IntakeFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChosenImport {
    pub file_name: String,
    pub preview: ImportPreview,
}

/// The sync folder while sync is on, whichever channel carries it (the
/// iCloud folder, or the local folder the cloud-drive transfer mirrors).
/// With sync on but the folder out of reach, nothing is imported: the rows
/// would land locally and never reach the rest of the group.
pub(crate) fn shared_dir_for(local: &std::path::Path) -> AppResult<Option<PathBuf>> {
    if !migration::is_sync_enabled(local) {
        return Ok(None);
    }
    migration::recorded_usable_sync_dir(local)
        .map(Some)
        .ok_or_else(|| AppError::Other("SYNC_FOLDER_NOT_WRITABLE".to_string()))
}

fn default_file_name() -> String {
    let date = chrono::Local::now().format("%Y-%m-%d");
    let device: String = peers::device_name()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("Lantern-{device}-{date}.{}", transfer::FILE_EXTENSION)
}

/// Ask where to save, then write the export. `None` when the dialog was
/// cancelled.
#[tauri::command]
pub async fn transfer_export(
    app: AppHandle,
    include_books: bool,
) -> AppResult<Option<ExportReport>> {
    // Android (package 10): no save dialog that returns a path. The file is
    // written to the app's cache and handed to the system share sheet, which
    // sends it to another app or saves it to Files.
    let share = book_intake::HAS_NATIVE_PICKER;
    let dest = if share {
        book_intake::native_export_dir(&app)?.join(default_file_name())
    } else {
        let Some(picked) = app
            .dialog()
            .file()
            .set_file_name(default_file_name())
            .add_filter("Lantern", &[transfer::FILE_EXTENSION])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut dest = picked
            .into_path()
            .map_err(|_| AppError::Other("TRANSFER_PATH_INVALID".to_string()))?;
        if dest.extension().and_then(|e| e.to_str()) != Some(transfer::FILE_EXTENSION) {
            dest.set_extension(transfer::FILE_EXTENSION);
        }
        dest
    };
    let shared_file = dest.clone();
    let handle = app.clone();
    let report = tokio::task::spawn_blocking(move || {
        let db = handle.state::<Db>();
        let device = handle.state::<DeviceIdentity>();
        let data_dir = db.data_dir()?;
        let name = peers::device_name();
        transfer::export(
            &db,
            &data_dir,
            &transfer::Source {
                device: &device.device_uuid,
                device_name: &name,
                platform: peers::current_platform(),
                app_version: env!("CARGO_PKG_VERSION"),
            },
            &dest,
            ExportOptions { include_books },
        )
        .map(Some)
    })
    .await
    .map_err(|e| AppError::Other(format!("transfer_export worker failed: {e}")))??;
    if share {
        book_intake::native_share(&app, &shared_file)?;
    }
    Ok(report)
}

/// Ask which file to import and read it far enough for the confirm dialog.
/// Changes nothing. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn transfer_choose_import(app: AppHandle) -> AppResult<Option<ChosenImport>> {
    // Android (package 10): the system picker hands over a content:// URI,
    // copied into the cache first (`book_intake`), like a book.
    let (file, copy) = if book_intake::HAS_NATIVE_PICKER {
        let picker = app.clone();
        let Some(copy) = tokio::task::spawn_blocking(move || book_intake::native_pick_one(&picker))
            .await
            .map_err(|e| AppError::Other(format!("transfer_choose_import picker failed: {e}")))??
        else {
            return Ok(None);
        };
        (copy.path().to_path_buf(), Some(copy))
    } else {
        let Some(picked) = app
            .dialog()
            .file()
            .add_filter("Lantern", &[transfer::FILE_EXTENSION])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let file = picked
            .into_path()
            .map_err(|_| AppError::Other("TRANSFER_PATH_INVALID".to_string()))?;
        (file, None)
    };
    let handle = app.clone();
    let chosen = file.clone();
    let preview = tokio::task::spawn_blocking(move || {
        let db = handle.state::<Db>();
        let local = handle.state::<LocalDir>();
        let device = handle.state::<DeviceIdentity>();
        let shared = shared_dir_for(&local.0)?;
        let data_dir = db.data_dir()?;
        transfer::inspect(
            &transfer::Target {
                db: &db,
                data_dir: &data_dir,
                local_dir: &local.0,
                device: &device.device_uuid,
                shared_dir: shared.as_deref(),
            },
            &chosen,
        )
    })
    .await
    .map_err(|e| AppError::Other(format!("transfer_choose_import worker failed: {e}")))??;
    *app.state::<PendingImport>()
        .0
        .lock()
        .map_err(|e| AppError::Other(format!("pending import mutex: {e}")))? = Some(Chosen {
        path: file.clone(),
        _copy: copy,
    });
    Ok(Some(ChosenImport {
        file_name: file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        preview,
    }))
}

/// Merge the file chosen in `transfer_choose_import`. With sync on, the
/// rest of the group picks it up on its next sync.
#[tauri::command(async)]
pub fn transfer_import(
    app: AppHandle,
    db: State<'_, Db>,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
    pending: State<'_, PendingImport>,
    sync_writer: State<'_, SyncWriter>,
    sync_state: State<'_, SyncState>,
) -> AppResult<ImportReport> {
    let chosen = pending
        .0
        .lock()
        .map_err(|e| AppError::Other(format!("pending import mutex: {e}")))?
        .take()
        .ok_or_else(|| AppError::Other("TRANSFER_NOTHING_CHOSEN".to_string()))?;
    let file = &chosen.path;
    // Holds off turning sync on or off halfway through.
    let _transition = sync_writer.begin_transition()?;
    let shared = shared_dir_for(&local.0)?;
    let data_dir = db.data_dir()?;
    let report = transfer::import(
        &transfer::Target {
            db: &db,
            data_dir: &data_dir,
            local_dir: &local.0,
            device: &device.device_uuid,
            shared_dir: shared.as_deref(),
        },
        file,
    )?;
    if let Some(engine) = sync_state.engine_snapshot()? {
        if let Err(e) = engine.tick(&db) {
            log::warn!("transfer_import: follow-up sync failed (the watcher retries): {e}");
        }
    }
    // On a cloud-drive device the import snapshot goes up after the
    // transfer's short debounce rather than at the next poll: the import
    // writes files directly, so the writer's publish hook never fires.
    app.state::<crate::commands::remote_sync::RemoteSyncState>()
        .local_changed();
    log::info!(
        "transfer_import: merged books={} files_copied={} shared={}",
        report.counts.books,
        report.files_copied,
        report.shared
    );
    // The library, notes and vocabulary pages already refresh on this.
    let _ = app.emit("sync-initial-tick-done", ());
    Ok(report)
}

/// Forget the chosen file when the confirm dialog is dismissed.
#[tauri::command]
pub fn transfer_cancel_import(pending: State<'_, PendingImport>) -> AppResult<()> {
    *pending
        .0
        .lock()
        .map_err(|e| AppError::Other(format!("pending import mutex: {e}")))? = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A cloud-drive device imports into its own sync folder, the one the
    /// transfer carries to the drive. Before this, only an iCloud folder was
    /// accepted, so every import on a signed-in Windows device failed with
    /// SYNC_FOLDER_NOT_WRITABLE.
    #[test]
    fn a_cloud_drive_device_imports_into_its_sync_folder() {
        let local = tempfile::tempdir().unwrap();
        assert_eq!(shared_dir_for(local.path()).unwrap(), None);
        let dir = migration::set_webdav_dir(local.path()).unwrap();
        migration::set_sync_enabled(local.path(), true).unwrap();
        assert_eq!(shared_dir_for(local.path()).unwrap(), Some(dir));
    }

    /// One step of the real-window interop check between devices
    /// (scripts/e2e-sync-interop.mjs on Windows, scripts/e2e-sync-interop-macos.sh
    /// on macOS), run between launches of the app on its own data folder
    /// `$LANTERN_E2E_DIR`:
    ///
    /// - `fresh`: an empty library past the first-run cards;
    /// - `seed`: a public-domain book (`$LANTERN_E2E_EPUB`) and one word
    ///   (`$LANTERN_E2E_WORD`), past the first-run cards;
    /// - `export`: 导出到其他设备 with the books, to `$LANTERN_E2E_FILE`;
    /// - `import`: 从其他设备导入 `$LANTERN_E2E_FILE`, into the sync folder
    ///   when sync is on, exactly as the command does;
    /// - `expect`: every word in `$LANTERN_E2E_WORDS` (comma-separated) is in
    ///   the library, and so is the book, with its file.
    #[test]
    #[ignore = "run by scripts/e2e-sync-interop.mjs and scripts/e2e-sync-interop-macos.sh"]
    fn e2e_sync_interop_phase() {
        let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
        let local = PathBuf::from(env("LANTERN_E2E_DIR"));
        let shared = shared_dir_for(&local).unwrap();
        let data_dir = shared.clone().unwrap_or_else(|| local.clone());
        let mut db = Db::init(&local).unwrap();
        db.set_data_dir(&data_dir);
        let device = DeviceIdentity::load_or_create(&local).unwrap();
        let target = transfer::Target {
            db: &db,
            data_dir: &data_dir,
            local_dir: &local,
            device: &device.device_uuid,
            shared_dir: shared.as_deref(),
        };
        let words = |db: &Db| -> Vec<String> {
            let conn = db.reader();
            let mut stmt = conn
                .prepare("SELECT word FROM vocab_words ORDER BY word")
                .unwrap();
            let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        match env("LANTERN_E2E_PHASE").as_str() {
            "seed" => {
                crate::commands::e2e_seed::skip_first_run_cards(&db.conn.lock().unwrap());
                let sync = SyncWriter::new("e2e".into());
                let book =
                    crate::commands::books::do_import_epub(&env("LANTERN_E2E_EPUB"), &db, &sync)
                        .unwrap();
                let word = env("LANTERN_E2E_WORD");
                crate::commands::vocab::add_vocab_word_inner(
                    Some(&book.id),
                    &word,
                    "e2e interop word",
                    Some(format!("The {word} was written on one device.")),
                    None,
                    None,
                    None,
                    None,
                    None,
                    &db,
                    &sync,
                )
                .unwrap();
                println!(
                    "e2e: seeded {} with '{word}' as device {}",
                    book.title, device.device_uuid
                );
            }
            "fresh" => {
                crate::commands::e2e_seed::skip_first_run_cards(&db.conn.lock().unwrap());
                println!("e2e: fresh library for device {}", device.device_uuid);
            }
            "export" => {
                let file = PathBuf::from(env("LANTERN_E2E_FILE"));
                let report = transfer::export(
                    &db,
                    &data_dir,
                    &transfer::Source {
                        device: &device.device_uuid,
                        device_name: &peers::device_name(),
                        platform: peers::current_platform(),
                        app_version: env!("CARGO_PKG_VERSION"),
                    },
                    &file,
                    ExportOptions {
                        include_books: true,
                    },
                )
                .unwrap();
                println!("e2e: exported {report:?} to {}", file.display());
            }
            "import" => {
                let file = PathBuf::from(env("LANTERN_E2E_FILE"));
                let preview = transfer::inspect(&target, &file).unwrap();
                println!("e2e: import preview {preview:?}");
                let report = transfer::import(&target, &file).unwrap();
                println!("e2e: imported {report:?}");
                assert_eq!(report.shared, shared.is_some());
            }
            "expect" => {
                let have = words(&db);
                println!("e2e: words here {have:?}");
                for want in env("LANTERN_E2E_WORDS")
                    .split(',')
                    .filter(|w| !w.is_empty())
                {
                    assert!(
                        have.iter().any(|w| w == want),
                        "'{want}' is missing; have {have:?}"
                    );
                }
                let books: Vec<(String, String)> = {
                    let conn = db.reader();
                    let mut stmt = conn.prepare("SELECT title, file_path FROM books").unwrap();
                    let rows = stmt
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                        .unwrap();
                    rows.map(Result::unwrap).collect()
                };
                println!("e2e: books here {books:?}");
                assert!(!books.is_empty(), "no book arrived");
                for (title, file) in &books {
                    assert!(title.contains("Pride"), "{title}");
                    assert!(
                        db.resolve_path(file).unwrap().is_file(),
                        "{title}: book file {file} missing"
                    );
                }
            }
            other => panic!("unknown phase {other}"),
        }
    }
}
