//! Everything that differs by operating system, behind ordinary functions.
//!
//! The rest of the backend calls into here and does not branch on the target
//! itself. A new `cfg(target_os …)` (or `target_vendor`, `unix`, `windows`,
//! `desktop`, `mobile`) outside this directory fails
//! `scripts/check-platform-cfg.mjs`, unless its file is on that script's
//! allowlist — the code that predates this module and has not moved yet.

#[cfg(target_os = "android")]
mod android;
pub mod background_task;
pub mod book_intake;
pub mod calibre;
pub mod icloud;
pub mod icloud_query;
pub mod keychain;
pub mod network;
pub mod open_files;
pub mod paths;
pub mod process;
pub mod timezone;
pub mod traffic_lights;
pub mod update;

/// This build's OS as the frontend's `PlatformId` spells it. Written into the
/// device's sync manifest, so other devices can show which kind it is.
pub fn os_tag() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "unknown"
    }
}

/// First thing in Tauri's `setup()`, before anything opens a file or the
/// network. Android hands the JVM to the TLS verifier here; elsewhere nothing.
pub fn on_setup() {
    #[cfg(target_os = "android")]
    android::tls::init();
}

/// Plugins that only one platform needs. Android: the system text-to-speech
/// bridge, because its WebView has no `speechSynthesis`
/// (`android/speech.rs`), and book intake from `content://` URIs
/// (`book_intake.rs`). Elsewhere nothing.
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::speech::plugin());
    let builder = network::register_plugins(builder);
    book_intake::register_plugins(builder)
}

/// Android's own word that the app went to the back (`onPause`, `Some(false)`)
/// or came back (`onResume`, `Some(true)`). The cloud-drive runner listens
/// (package 10): the page's `visibilitychange` may come too late, or not at
/// all once the WebView is paused. iOS hears the same from UIKit through
/// `background_task`; elsewhere `None`.
pub fn foreground_change(event: &tauri::WindowEvent) -> Option<bool> {
    #[cfg(target_os = "android")]
    match event {
        tauri::WindowEvent::Suspended => return Some(false),
        tauri::WindowEvent::Resumed => return Some(true),
        _ => {}
    }
    let _ = event;
    None
}
