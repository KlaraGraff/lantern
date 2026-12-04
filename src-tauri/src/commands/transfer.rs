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
use crate::sync::device::DeviceIdentity;
use crate::sync::transfer::{self, ExportOptions, ExportReport, ImportPreview, ImportReport};
use crate::sync::writer::SyncWriter;
use crate::sync::{migration, peers};
use crate::LocalDir;

/// The file the user picked in `transfer_choose_import`, waiting for the
/// confirm dialog.
#[derive(Default)]
pub struct PendingImport(Mutex<Option<PathBuf>>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChosenImport {
    pub file_name: String,
    pub preview: ImportPreview,
}

/// The sync folder while sync is on. With sync on but the folder out of
/// reach, nothing is imported: the rows would land locally and never reach
/// the rest of the group.
fn shared_dir_for(local: &std::path::Path) -> AppResult<Option<PathBuf>> {
    if !migration::is_sync_enabled(local) {
        return Ok(None);
    }
    migration::recorded_usable_icloud_dir(local)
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
    let handle = app.clone();
    tokio::task::spawn_blocking(move || {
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
    .map_err(|e| AppError::Other(format!("transfer_export worker failed: {e}")))?
}

/// Ask which file to import and read it far enough for the confirm dialog.
/// Changes nothing. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn transfer_choose_import(app: AppHandle) -> AppResult<Option<ChosenImport>> {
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
        .map_err(|e| AppError::Other(format!("pending import mutex: {e}")))? = Some(file.clone());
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
    let file = pending
        .0
        .lock()
        .map_err(|e| AppError::Other(format!("pending import mutex: {e}")))?
        .take()
        .ok_or_else(|| AppError::Other("TRANSFER_NOTHING_CHOSEN".to_string()))?;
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
        &file,
    )?;
    if let Some(engine) = sync_state.engine_snapshot()? {
        if let Err(e) = engine.tick(&db) {
            log::warn!("transfer_import: follow-up sync failed (the watcher retries): {e}");
        }
    }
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
