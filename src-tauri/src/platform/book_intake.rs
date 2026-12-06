//! Books handed to Lantern by the OS on platforms where a picked or opened
//! file is not a path Rust can open.
//!
//! Today that is Android: the system picker and other apps' "Open with" /
//! "Share" give `content://` URIs. The Kotlin half
//! (`gen/android/app/src/main/java/com/klaragraff/lantern/BookIntakePlugin.kt`)
//! copies each one into the app's cache under its display name; this side
//! imports the copy through the ordinary import code and deletes it after.
//!
//! Everywhere else `native_picker` returns `None` (the dialog plugin's paths
//! work as they are) and nothing is registered.

use std::path::{Path, PathBuf};

use crate::error::AppResult;

/// A received file: a private copy in the cache, removed with its folder when
/// this is dropped, so a failed or finished import leaves nothing behind.
#[derive(Debug)]
pub struct IntakeFile {
    path: PathBuf,
}

impl IntakeFile {
    pub fn path(&self) -> &Path {
        &self.path
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for IntakeFile {
    fn drop(&mut self) {
        // The copy sits alone in a random folder (`book-intake/<uuid>/name`).
        if let Some(dir) = self.path.parent() {
            if is_intake_path(&self.path) {
                let _ = std::fs::remove_dir_all(dir);
                return;
            }
        }
        let _ = std::fs::remove_file(&self.path);
    }
}

/// What one picker round-trip or one "Open with" brought in. `failures` are
/// files that could not even be copied: `(display name, error code)`.
#[derive(Debug, Default)]
pub struct Received {
    pub files: Vec<IntakeFile>,
    pub failures: Vec<(String, String)>,
}

/// The JSON the Kotlin plugin sends for both the picker and opened books.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, serde::Deserialize, Default)]
struct WireReceived {
    #[serde(default)]
    files: Vec<WireFile>,
    #[serde(default)]
    failures: Vec<WireFailure>,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, serde::Deserialize)]
struct WireFile {
    path: PathBuf,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, serde::Deserialize)]
struct WireFailure {
    name: String,
    error: String,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn from_wire(wire: WireReceived) -> Received {
    let mut received = Received::default();
    for file in wire.files {
        // Only ever import (and later delete) what the plugin wrote: an
        // absolute `…/book-intake/<folder>/<name>`.
        if is_intake_path(&file.path) {
            received.files.push(IntakeFile::new(file.path));
        } else {
            log::warn!(
                "book intake: ignoring unexpected path {}",
                file.path.display()
            );
        }
    }
    received.failures = wire
        .failures
        .into_iter()
        .map(|f| (f.name, f.error))
        .collect();
    received
}

fn is_intake_path(path: &Path) -> bool {
    path.is_absolute()
        && path.components().all(|c| {
            matches!(
                c,
                std::path::Component::RootDir | std::path::Component::Normal(_)
            )
        })
        && path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            == Some("book-intake".as_ref())
}

/// Registers the platform plugin. No-op where there is none.
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::init());
    builder
}

/// Starts delivering books opened from other apps. Call once the library's
/// state is managed; each delivery goes to `on_received` on a worker thread.
pub fn start_receiving<F>(app: &tauri::AppHandle, on_received: F)
where
    F: Fn(tauri::AppHandle, Received) + Send + Sync + 'static,
{
    #[cfg(target_os = "android")]
    android::start_receiving(app, on_received);
    #[cfg(not(target_os = "android"))]
    let _ = (app, on_received);
}

/// Whether `native_picker` replaces the dialog plugin's file picker here.
pub const HAS_NATIVE_PICKER: bool = cfg!(target_os = "android");

/// The platform's own book picker, used where `HAS_NATIVE_PICKER`. Blocks
/// until the user is done; a cancelled picker is an empty `Received`.
pub fn native_picker(app: &tauri::AppHandle) -> AppResult<Received> {
    #[cfg(target_os = "android")]
    return android::pick(app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(crate::error::AppError::Other(
            "BOOK_PICKER_UNAVAILABLE".into(),
        ))
    }
}

/// The platform's own picker for one file of any kind (从其他设备导入 picks
/// a `.lantern` file), copied like a book. Where `HAS_NATIVE_PICKER`; a
/// cancelled picker is `Ok(None)`.
pub fn native_pick_one(app: &tauri::AppHandle) -> AppResult<Option<IntakeFile>> {
    #[cfg(target_os = "android")]
    return android::pick_one(app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(crate::error::AppError::Other(
            "TRANSFER_PICKER_UNAVAILABLE".into(),
        ))
    }
}

/// Where an export is written before it is shared (Android: a fresh folder
/// in the app's cache, which the share sheet reads through the app's
/// FileProvider). Earlier exports there are removed first.
pub fn native_export_dir(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    #[cfg(target_os = "android")]
    return android::export_dir(app);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(crate::error::AppError::Other(
            "TRANSFER_SHARE_UNAVAILABLE".into(),
        ))
    }
}

/// Hand a file written to [`native_export_dir`] to the system share sheet
/// (导出到其他设备 on Android: send it to another app, or save it to Files).
pub fn native_share(app: &tauri::AppHandle, path: &Path) -> AppResult<()> {
    #[cfg(target_os = "android")]
    return android::share(app, path);
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, path);
        Err(crate::error::AppError::Other(
            "TRANSFER_SHARE_UNAVAILABLE".into(),
        ))
    }
}

#[cfg(target_os = "android")]
mod android {
    use super::{from_wire, Received, WireReceived};
    use crate::error::{AppError, AppResult};
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Wry};

    struct BookIntake(PluginHandle<Wry>);

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("book-intake")
            .setup(|app, api| {
                let handle =
                    api.register_android_plugin("com.klaragraff.lantern", "BookIntakePlugin")?;
                app.manage(BookIntake(handle));
                Ok(())
            })
            .build()
    }

    pub fn pick(app: &AppHandle) -> AppResult<Received> {
        let Some(plugin) = app.try_state::<BookIntake>() else {
            return Err(AppError::Other("BOOK_PICKER_UNAVAILABLE".into()));
        };
        let wire: WireReceived = plugin
            .0
            .run_mobile_plugin("pickBooks", ())
            .map_err(|error| {
                log::error!("book intake: picker failed: {error}");
                AppError::Other("BOOK_PICKER_FAILED".into())
            })?;
        Ok(from_wire(wire))
    }

    pub fn pick_one(app: &AppHandle) -> AppResult<Option<super::IntakeFile>> {
        let Some(plugin) = app.try_state::<BookIntake>() else {
            return Err(AppError::Other("TRANSFER_PICKER_UNAVAILABLE".into()));
        };
        let wire: WireReceived = plugin
            .0
            .run_mobile_plugin("pickFile", ())
            .map_err(|error| {
                log::error!("book intake: file picker failed: {error}");
                AppError::Other("TRANSFER_PICKER_FAILED".into())
            })?;
        let received = from_wire(wire);
        if let Some((_, error)) = received.failures.first() {
            return Err(AppError::Other(error.clone()));
        }
        Ok(received.files.into_iter().next())
    }

    #[derive(serde::Deserialize)]
    struct WireDir {
        path: std::path::PathBuf,
    }

    pub fn export_dir(app: &AppHandle) -> AppResult<std::path::PathBuf> {
        let Some(plugin) = app.try_state::<BookIntake>() else {
            return Err(AppError::Other("TRANSFER_SHARE_UNAVAILABLE".into()));
        };
        let wire: WireDir = plugin
            .0
            .run_mobile_plugin("exportDir", ())
            .map_err(|error| {
                log::error!("book intake: no export folder: {error}");
                AppError::Other("TRANSFER_SHARE_FAILED".into())
            })?;
        Ok(wire.path)
    }

    pub fn share(app: &AppHandle, path: &std::path::Path) -> AppResult<()> {
        let Some(plugin) = app.try_state::<BookIntake>() else {
            return Err(AppError::Other("TRANSFER_SHARE_UNAVAILABLE".into()));
        };
        plugin
            .0
            .run_mobile_plugin::<()>("shareFile", serde_json::json!({ "path": path }))
            .map_err(|error| {
                log::error!("book intake: share sheet failed: {error}");
                AppError::Other("TRANSFER_SHARE_FAILED".into())
            })
    }

    pub fn start_receiving<F>(app: &AppHandle, on_received: F)
    where
        F: Fn(AppHandle, Received) + Send + Sync + 'static,
    {
        let Some(plugin) = app.try_state::<BookIntake>() else {
            log::warn!("book intake: plugin missing, Open with is off");
            return;
        };
        let handle = plugin.0.clone();
        let app = app.clone();
        // run_mobile_plugin waits for Kotlin, which runs on the main thread;
        // setup() is on the main thread too, so this cannot block it.
        std::thread::Builder::new()
            .name("book-intake".into())
            .spawn(move || {
                let deliver_app = app.clone();
                let channel = Channel::<serde_json::Value>::new(move |body| {
                    let wire: WireReceived = match body {
                        InvokeResponseBody::Json(json) => serde_json::from_str(&json)?,
                        InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes)?,
                    };
                    on_received(deliver_app.clone(), from_wire(wire));
                    Ok(())
                });
                let args = serde_json::json!({ "handler": channel });
                if let Err(error) = handle.run_mobile_plugin::<()>("setOpenHandler", args) {
                    log::error!("book intake: could not register Open with: {error}");
                }
                // The channel must outlive the call: Tauri keeps its own
                // reference in the mobile channel registry.
            })
            .ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(paths: &[&str]) -> WireReceived {
        WireReceived {
            files: paths
                .iter()
                .map(|p| WireFile {
                    path: PathBuf::from(p),
                })
                .collect(),
            failures: vec![WireFailure {
                name: "x.epub".into(),
                error: "BOOK_IMPORT_READ_FAILED".into(),
            }],
        }
    }

    #[test]
    fn keeps_only_files_under_the_intake_folder() {
        let received = from_wire(wire(&[
            "/cache/book-intake/a/book.epub",
            "/cache/elsewhere/book.epub",
            "book-intake/a/relative.epub",
            "/cache/book-intake/../secret.db",
        ]));
        let paths: Vec<_> = received
            .files
            .iter()
            .map(|f| f.path().to_path_buf())
            .collect();
        // Drop the guards without touching the real filesystem paths above.
        std::mem::forget(received.files);
        assert_eq!(paths, vec![PathBuf::from("/cache/book-intake/a/book.epub")]);
        assert_eq!(
            received.failures,
            vec![("x.epub".to_string(), "BOOK_IMPORT_READ_FAILED".to_string())]
        );
    }

    #[test]
    fn dropping_a_file_removes_its_intake_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("book-intake").join("abc");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("Pride and Prejudice.epub");
        std::fs::write(&path, b"x").unwrap();
        drop(IntakeFile::new(path.clone()));
        assert!(!dir.exists());
        assert!(tmp.path().join("book-intake").exists());
    }

    #[test]
    fn parses_the_plugin_payload() {
        let wire: WireReceived = serde_json::from_str(
            r#"{"files":[{"path":"/c/book-intake/u/a.epub","name":"a.epub"}],"failures":[]}"#,
        )
        .unwrap();
        assert_eq!(wire.files.len(), 1);
        let empty: WireReceived = serde_json::from_str("{}").unwrap();
        assert!(empty.files.is_empty());
    }
}
