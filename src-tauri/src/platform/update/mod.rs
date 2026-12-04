//! Self-update: the updater plugin on desktop, nothing on mobile.
//!
//! Apple's mobile platforms forbid an app updating itself and the updater
//! plugin has no mobile implementation, so it is compiled and registered for
//! desktop targets only — see the matching `cfg` gate on the dependencies in
//! Cargo.toml and `capabilities/desktop.json`. The functions below exist on
//! every target so that the commands calling them need no gate of their own;
//! on mobile they report `UPDATE_UNSUPPORTED`, which the frontend never sees
//! because every update surface is gated on `platform.hasUpdater`.

use serde::Serialize;

#[cfg(desktop)]
mod desktop;
#[cfg(desktop)]
pub use desktop::{check, download, install};

/// What the frontend knows about updates. Plain data on purpose: the bug this
/// replaced came from a surface holding a live `Update` object that could not
/// be handed to a second surface, so each one had a different idea of what was
/// going on.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    /// The version the server is offering, when it is newer than what runs.
    pub available: Option<String>,
    /// Release notes for `available`, straight out of `latest.json`.
    pub notes: Option<String>,
    /// Whether the package for `available` is already downloaded, verified,
    /// and installable without touching the network again for the payload.
    pub staged: bool,
}

/// Register the plugins self-update needs. `process` is only pulled in for the
/// relaunch that follows a finished download, so it travels with the updater.
#[cfg(desktop)]
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
}

#[cfg(mobile)]
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

#[cfg(mobile)]
mod unsupported {
    use super::UpdateStatus;
    use crate::error::{AppError, AppResult};
    use tauri::AppHandle;

    fn unsupported() -> AppError {
        AppError::Other("UPDATE_UNSUPPORTED".into())
    }

    pub async fn check(_app: &AppHandle) -> AppResult<UpdateStatus> {
        Err(unsupported())
    }

    pub async fn download(_app: &AppHandle) -> AppResult<String> {
        Err(unsupported())
    }

    pub async fn install(_app: &AppHandle) -> AppResult<()> {
        Err(unsupported())
    }
}
#[cfg(mobile)]
pub use unsupported::{check, download, install};
