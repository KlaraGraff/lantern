//! Where this build keeps its files on each OS.
//!
//! These run before an `AppHandle` exists (plugin registration) or outside
//! Tauri entirely (`lantern mcp`), so they are computed from the environment
//! rather than asked of Tauri's path resolver.

use std::path::PathBuf;

/// The bundle identifier this build should use for OS-scoped paths
/// (logs, app_data). Adds the `-dev` suffix in debug builds so a
/// `pnpm tauri dev` session doesn't pollute the production log dir or
/// app-data dir the released app uses. Mirrors the dev-suffix logic
/// already in the setup() callback for `app_data_dir`.
fn bundle_identifier_for_build() -> &'static str {
    if cfg!(debug_assertions) {
        "com.klaragraff.lantern-dev"
    } else {
        "com.klaragraff.lantern"
    }
}

/// Whether a debug build keeps its data beside the release build's, in a
/// `com.klaragraff.lantern-dev` directory, so `tauri dev` never touches real
/// data. Not on Android: the app may only write inside its own package
/// directory, and a sibling `-dev` directory is outside the sandbox, so
/// creating it would fail the launch.
pub fn separate_dev_data_dir() -> bool {
    cfg!(debug_assertions) && !cfg!(target_os = "android")
}

/// Resolve the OS-conventional log directory for *this* build.
///
/// Single source of truth used by both plugin registration (the file
/// target) and the `reveal_logs` Tauri command, so they can never drift
/// apart. We construct the path from `HOME` / `LOCALAPPDATA` /
/// `XDG_DATA_HOME` directly (not `app.path().app_log_dir()`) because
/// `app_log_dir()` derives from `tauri.conf.json::identifier` with no
/// dev/prod suffix, and the plugin builder runs before an `AppHandle`
/// exists anyway.
///
/// Platform layout matches `tauri-plugin-log::TargetKind::LogDir`'s
/// documented defaults, with the identifier dev-suffixed in debug.
///
/// The first arm is keyed on the vendor, not the OS. iOS is `target_os = "ios"`
/// and would otherwise fall into the `unix` arm written for desktop Linux,
/// producing a hidden `$HOME/.local/share/...` directory inside the app
/// container — writable, so it fails silently rather than loudly. On iOS `$HOME`
/// is the sandbox container root, so `$HOME/Library/Logs/<id>` is the correct
/// container-relative path.
pub fn resolve_log_dir() -> PathBuf {
    let identifier = bundle_identifier_for_build();

    #[cfg(target_vendor = "apple")]
    {
        env_dir("HOME").join("Library/Logs").join(identifier)
    }
    #[cfg(target_os = "windows")]
    {
        env_dir("LOCALAPPDATA").join(identifier).join("logs")
    }
    #[cfg(target_os = "android")]
    {
        let _ = identifier;
        android_data_dir().join("logs")
    }
    #[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
    {
        xdg_data_home().join(identifier).join("logs")
    }
}

/// Read a directory path from the environment, falling back to a writable temp
/// location instead of panicking.
///
/// These helpers run during plugin registration — before the log file target
/// exists — so a panic here produces a launch crash with no window and no log
/// entry explaining it. A wrong-but-writable directory is recoverable and
/// visible (data does not persist across runs); an unexplained abort is not.
#[cfg(any(target_vendor = "apple", target_os = "windows"))]
fn env_dir(key: &str) -> PathBuf {
    std::env::var_os(key)
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

/// Android sets no `HOME`, so the desktop arm would land in `temp_dir()`
/// (`/data/local/tmp`, not writable by apps). The app's private data dir is
/// `/data/user/<user>/<package>`, the same directory `app.path().app_data_dir()`
/// returns there (`Context.getDataDir()`). The user is the Android user the
/// process runs as (0 for the owner; a work profile, Secure Folder or second
/// user has another), which is the process uid divided by 100000; the package
/// name comes from the process name.
#[cfg(target_os = "android")]
fn android_data_dir() -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    let package = std::fs::read("/proc/self/cmdline")
        .ok()
        .and_then(|raw| {
            let name = raw.split(|b| *b == 0).next()?.to_vec();
            let name = String::from_utf8(name).ok()?;
            let name = name.split(':').next()?.to_string();
            (!name.is_empty()).then_some(name)
        })
        .unwrap_or_else(|| "com.klaragraff.lantern".to_string());
    let user = std::fs::metadata("/proc/self")
        .map(|meta| meta.uid() / 100_000)
        .unwrap_or(0);
    PathBuf::from(format!("/data/user/{user}")).join(package)
}

#[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
fn xdg_data_home() -> PathBuf {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(std::env::temp_dir)
}

/// Resolve the OS-conventional **app-data** directory for this build.
/// Mirrors what `tauri::path::app_data_dir()` would return for the
/// active bundle identifier (dev-suffixed in debug). Used by the
/// `lantern mcp` stdio subcommand which runs outside the Tauri runtime
/// and has no `AppHandle` to ask.
///
/// Platform layout:
/// - macOS/iOS: `$HOME/Library/Application Support/<identifier>`
/// - Windows:   `%APPDATA%\<identifier>` (Roaming)
/// - Linux:     `$XDG_DATA_HOME/<identifier>` or `$HOME/.local/share/<identifier>`
/// - Android:   `/data/user/<user>/<package>` (no `-dev` suffix; see `separate_dev_data_dir`)
///
/// The Apple arm covers iOS deliberately, and matching `app_data_dir()` there is
/// load-bearing rather than incidental: `dirs` (which Tauri's path resolver uses)
/// gates its `mac` module on `any(target_os = "macos", target_os = "ios")` and
/// resolves `data_dir()` to `$HOME/Library/Application Support` on both. Since
/// `$HOME` is the sandbox container root on iOS, this function and
/// `app.path().app_data_dir()` agree by construction. Letting iOS fall into the
/// `unix` arm instead would split app data across two roots — one of them outside
/// the `$APPDATA/**` asset-protocol scope.
pub fn resolve_app_data_dir() -> PathBuf {
    let identifier = bundle_identifier_for_build();

    #[cfg(target_vendor = "apple")]
    {
        env_dir("HOME")
            .join("Library/Application Support")
            .join(identifier)
    }
    #[cfg(target_os = "windows")]
    {
        env_dir("APPDATA").join(identifier)
    }
    #[cfg(target_os = "android")]
    {
        let _ = identifier;
        android_data_dir()
    }
    #[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
    {
        xdg_data_home().join(identifier)
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_log_dir;

    /// `pnpm tauri dev` and a packaged release build must not write to
    /// the same log file. The helper appends `-dev` to the bundle
    /// identifier under `cfg(debug_assertions)` so the two layouts are
    /// physically isolated. `cfg!(debug_assertions)` is fixed per-build,
    /// so only one branch is meaningfully exercised per `cargo test`
    /// invocation — but both branches compile, and the assertion picks
    /// the right expected value for the build being tested.
    #[test]
    fn resolve_log_dir_uses_dev_suffix_in_debug() {
        let dir = resolve_log_dir();
        let expected_id = if cfg!(debug_assertions) {
            "com.klaragraff.lantern-dev"
        } else {
            "com.klaragraff.lantern"
        };
        let dir_str = dir.to_string_lossy().to_string();
        assert!(
            dir_str.contains(expected_id),
            "log dir {dir_str} should contain {expected_id} for this build",
        );
        // Guard against the dev path accidentally landing under the
        // prod identifier (e.g. if someone changes the suffix logic).
        // In debug builds, the prod-only id must not appear in the
        // path UNLESS it's the substring of the dev id itself.
        if cfg!(debug_assertions) {
            let stripped = dir_str.replace("com.klaragraff.lantern-dev", "");
            assert!(
                !stripped.contains("com.klaragraff.lantern"),
                "debug build log dir {dir_str} leaks the prod identifier outside the -dev suffix",
            );
        }
    }
}
