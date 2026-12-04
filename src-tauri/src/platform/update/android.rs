//! Android: tell the reader a new version is out and where to get it.
//!
//! An Android app cannot replace itself; the reader installs the new APK the
//! same way they installed the first one. So this side only answers "is there
//! a newer stable release", with its notes and a link the reader's browser can
//! download. Download and install stay `UPDATE_UNSUPPORTED`: the frontend
//! routes the button to the link instead (`platform.hasInAppInstall` is false).
//!
//! The source is the desktop updater's own `latest.json`, so the version, the
//! notes and "stable releases only" (`releases/latest` never points at a
//! pre-release) mean exactly what they mean on the desktop. The APK's link is
//! built from the version (release.yml uploads it under that name); a release
//! whose APK is missing, which only a failed Android build can cause, falls
//! back to the release page rather than to a link that 404s.

use std::time::Duration;

use serde::Deserialize;
use tauri::AppHandle;

use super::{apk_url, is_newer, release_page_url, UpdateStatus, LATEST_JSON_URL};
use crate::error::{AppError, AppResult};

const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Deserialize)]
struct LatestJson {
    version: String,
    #[serde(default)]
    notes: Option<String>,
}

pub async fn check(app: &AppHandle) -> AppResult<UpdateStatus> {
    let client = crate::ai::http_client();
    let latest: LatestJson = client
        .get(LATEST_JSON_URL)
        .timeout(TIMEOUT)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| AppError::Other(format!("update check: {e}")))?
        .json()
        .await
        .map_err(|e| AppError::Other(format!("update check: latest.json: {e}")))?;

    let latest_version = latest.version.trim_start_matches('v').to_string();
    let running = app.package_info().version.to_string();
    if !is_newer(&latest_version, &running) {
        return Ok(UpdateStatus::up_to_date());
    }

    // A HEAD that follows GitHub's redirect to the asset store. Anything but a
    // success sends the reader to the release page, which always exists.
    let apk = apk_url(&latest_version);
    let apk_exists = client
        .head(&apk)
        .timeout(TIMEOUT)
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);
    let download_url = if apk_exists {
        apk
    } else {
        log::warn!("update: v{latest_version} has no APK at {apk}; linking the release page");
        release_page_url(&latest_version)
    };

    Ok(UpdateStatus {
        available: Some(latest_version),
        notes: latest.notes,
        staged: false,
        download_url: Some(download_url),
    })
}

fn unsupported() -> AppError {
    AppError::Other("UPDATE_UNSUPPORTED".into())
}

pub async fn download(_app: &AppHandle) -> AppResult<String> {
    Err(unsupported())
}

pub async fn install(_app: &AppHandle) -> AppResult<()> {
    Err(unsupported())
}
