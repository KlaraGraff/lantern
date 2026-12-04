//! Self-update commands. The work, and the per-platform difference, live in
//! [`crate::platform::update`]; see `platform/update/desktop.rs` for how a
//! package is downloaded once and installed whenever the reader is ready.

use tauri::AppHandle;

use crate::error::AppResult;
use crate::platform::update::{self, UpdateStatus};

/// Ask the server what is on offer, and reconcile the staging directory with
/// the answer.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> AppResult<UpdateStatus> {
    update::check(&app).await
}

/// Download the offered package and stage it. Returns the version staged, so
/// the caller can tell a download that finished from one that raced a release.
#[tauri::command]
pub async fn update_download(app: AppHandle) -> AppResult<String> {
    update::download(&app).await
}

/// Install the staged package. The caller relaunches afterwards.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> AppResult<()> {
    update::install(&app).await
}
