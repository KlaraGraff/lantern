//! System text-to-speech for Android.
//!
//! Android's WebView has no `speechSynthesis`, so the reader's last-resort
//! source (the system voices, `src/components/speech/routing.ts`) had nothing
//! to call. This registers the Kotlin plugin
//! (`gen/android/.../SpeechPlugin.kt`) that drives `android.speech.tts`, and
//! `src/components/speech/android-speech.ts` puts the Web Speech API back on
//! top of it, so the player and the settings screen work unchanged.
//!
//! No Rust commands: every call goes straight to Kotlin. The plugin exists on
//! the Rust side only so Tauri loads the Kotlin class and routes
//! `plugin:system-speech|…` to it; the ACL for those commands is declared in
//! `build.rs` and granted in `capabilities/android.json`.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

/// Must match `build.rs` and the capability's permission prefix.
pub const PLUGIN_NAME: &str = "system-speech";

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new(PLUGIN_NAME)
        .setup(|_app, api| {
            api.register_android_plugin("com.klaragraff.lantern", "SpeechPlugin")?;
            Ok(())
        })
        .build()
}
