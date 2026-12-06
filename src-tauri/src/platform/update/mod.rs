//! Self-update: the updater plugin on desktop, a download link on Android,
//! nothing on iOS.
//!
//! Apple's mobile platforms forbid an app updating itself and the updater
//! plugin has no mobile implementation, so it is compiled and registered for
//! desktop targets only — see the matching `cfg` gate on the dependencies in
//! Cargo.toml and `capabilities/desktop.json`. Android checks the same
//! `latest.json` and answers with a link to the release's APK (`android.rs`).
//! The functions below exist on every target so that the commands calling
//! them need no gate of their own; on iOS they report `UPDATE_UNSUPPORTED`,
//! which the frontend never sees because every update surface is gated on
//! `platform.hasUpdater`.

use serde::Serialize;

#[cfg(desktop)]
mod desktop;
#[cfg(desktop)]
pub use desktop::{check, download, install};
#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
pub use android::{check, download, install};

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
    /// Where the reader gets `available` by hand: the release's APK on
    /// Android, which cannot install an update itself. `None` on desktop.
    pub download_url: Option<String>,
}

impl UpdateStatus {
    pub fn up_to_date() -> Self {
        Self {
            available: None,
            notes: None,
            staged: false,
            download_url: None,
        }
    }
}

/// The same file the desktop updater reads (`tauri.conf.json` → endpoints).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const LATEST_JSON_URL: &str =
    "https://github.com/OA-Creation/lantern/releases/latest/download/latest.json";

/// The phone APK release.yml attaches to every release. The name must match
/// `scripts/release-assets.mjs` (`androidApkName`).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn apk_url(version: &str) -> String {
    format!("https://github.com/OA-Creation/lantern/releases/download/v{version}/Lantern_{version}_arm64.apk")
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn release_page_url(version: &str) -> String {
    format!("https://github.com/OA-Creation/lantern/releases/tag/v{version}")
}

/// `offered` is a newer version than `running`. Numeric core first; on an
/// equal core a release beats a pre-release of it (4.0.0 > 4.0.0-rc.1), and
/// two pre-releases of one core compare as text, which is enough for the
/// `-rc.N` / `-beta.N` names this project uses. Anything unparsable is not
/// newer: a check that cannot tell stays quiet.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn is_newer(offered: &str, running: &str) -> bool {
    /// The numeric core and the pre-release suffix, if any.
    type Parsed<'a> = ((u64, u64, u64), Option<&'a str>);
    fn parse(v: &str) -> Option<Parsed<'_>> {
        let v = v.trim().trim_start_matches('v');
        let (core, pre) = match v.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (v, None),
        };
        let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
        let triple = (parts.next()??, parts.next()??, parts.next()??);
        if parts.next().is_some() {
            return None;
        }
        Some((triple, pre))
    }
    let (Some((a, a_pre)), Some((b, b_pre))) = (parse(offered), parse(running)) else {
        return false;
    };
    if a != b {
        return a > b;
    }
    match (a_pre, b_pre) {
        (None, Some(_)) => true,
        (Some(x), Some(y)) => x > y,
        _ => false,
    }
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

#[cfg(target_os = "ios")]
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
#[cfg(target_os = "ios")]
pub use unsupported::{check, download, install};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_versions() {
        assert!(is_newer("4.0.0", "3.3.0"));
        assert!(is_newer("v4.0.1", "4.0.0"));
        assert!(is_newer("4.10.0", "4.9.9"));
        assert!(is_newer("4.0.0", "4.0.0-rc.1"));
        assert!(!is_newer("4.0.0", "4.0.0"));
        assert!(!is_newer("3.3.0", "4.0.0"));
        assert!(!is_newer("4.0.0-rc.1", "4.0.0"));
        assert!(!is_newer("garbage", "4.0.0"));
        assert!(!is_newer("4.0", "3.0.0"));
    }

    #[test]
    fn links_name_the_release_asset() {
        assert_eq!(
            apk_url("4.0.0"),
            "https://github.com/OA-Creation/lantern/releases/download/v4.0.0/Lantern_4.0.0_arm64.apk"
        );
        assert!(release_page_url("4.0.0").ends_with("/releases/tag/v4.0.0"));
    }
}
