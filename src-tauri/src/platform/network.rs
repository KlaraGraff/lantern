//! Is this connection metered? Package 10: a phone on mobile data keeps book
//! files on the device until Wi-Fi, unless the reader allowed it
//! (「使用流量时也同步书籍」, `commands::remote_sync::apply_network`).
//!
//! - **Android**: `ConnectivityManager`'s default network, through
//!   `gen/android/.../NetworkPlugin.kt`. "Metered" is the system's own word:
//!   mobile data, and a Wi-Fi network the user marked metered (a phone's
//!   hotspot). The plugin reports every change down a channel; the answer is
//!   kept here, so asking costs nothing.
//! - **iOS**: cellular, from the same reachability call as D-016
//!   (`icloud::cellular`), read when asked.
//! - Everywhere else: never.

use std::sync::atomic::{AtomicBool, Ordering};

static METERED: AtomicBool = AtomicBool::new(false);
/// Android: the plugin has answered at least once. Until then the
/// connection counts as metered, so the first pass after start-up sends no
/// book over mobile data while the answer is on its way.
static HEARD: AtomicBool = AtomicBool::new(false);

/// True while the active connection is metered (on Android also before the
/// system has said).
pub fn is_metered() -> bool {
    #[cfg(target_os = "ios")]
    return super::icloud::cellular::is_on_cellular();
    #[cfg(target_os = "android")]
    return !HEARD.load(Ordering::SeqCst) || METERED.load(Ordering::SeqCst);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = &HEARD;
        METERED.load(Ordering::SeqCst)
    }
}

/// Record the system's answer; true when it changes what [`is_metered`]
/// says (the first answer always does).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn set_metered(metered: bool) -> bool {
    let first = !HEARD.swap(true, Ordering::SeqCst);
    METERED.swap(metered, Ordering::SeqCst) != metered || first
}

/// Registers the platform plugin. No-op where there is none.
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::init());
    builder
}

/// Start hearing about network changes; `on_change` runs (on a worker
/// thread) each time the metered state flips. Android only.
pub fn watch<F>(app: &tauri::AppHandle, on_change: F)
where
    F: Fn(&tauri::AppHandle) + Send + Sync + 'static,
{
    #[cfg(target_os = "android")]
    android::watch(app, on_change);
    #[cfg(not(target_os = "android"))]
    let _ = (app, on_change);
}

/// The JSON the Kotlin plugin sends: `{ "metered": bool }`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, serde::Deserialize)]
struct WireNetwork {
    metered: bool,
}

#[cfg(target_os = "android")]
mod android {
    use super::{set_metered, WireNetwork};
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Wry};

    struct Network(PluginHandle<Wry>);

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("lantern-network")
            .setup(|app, api| {
                let handle =
                    api.register_android_plugin("com.klaragraff.lantern", "NetworkPlugin")?;
                app.manage(Network(handle));
                Ok(())
            })
            .build()
    }

    pub fn watch<F>(app: &AppHandle, on_change: F)
    where
        F: Fn(&AppHandle) + Send + Sync + 'static,
    {
        let Some(plugin) = app.try_state::<Network>() else {
            log::warn!("network: plugin missing, metered connections are not detected");
            set_metered(false);
            return;
        };
        let handle = plugin.0.clone();
        let app = app.clone();
        let on_change = std::sync::Arc::new(on_change);
        // run_mobile_plugin waits for Kotlin on the main thread; setup() is
        // on the main thread too.
        std::thread::Builder::new()
            .name("network-watch".into())
            .spawn(move || {
                let deliver = app.clone();
                let notify = on_change.clone();
                let channel = Channel::<serde_json::Value>::new(move |body| {
                    let wire: WireNetwork = match body {
                        InvokeResponseBody::Json(json) => serde_json::from_str(&json)?,
                        InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes)?,
                    };
                    if set_metered(wire.metered) {
                        log::info!("network: metered={}", wire.metered);
                        notify(&deliver);
                    }
                    Ok(())
                });
                let args = serde_json::json!({ "handler": channel });
                match handle.run_mobile_plugin::<WireNetwork>("watch", args) {
                    Ok(now) => {
                        if set_metered(now.metered) {
                            on_change(&app);
                        }
                    }
                    Err(error) => {
                        // Without the plugin nothing would ever say "Wi-Fi",
                        // and books would never go up: count as not metered.
                        log::error!("network: could not watch the connection: {error}");
                        if set_metered(false) {
                            on_change(&app);
                        }
                    }
                }
            })
            .ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_answer_always_counts_as_a_change() {
        assert!(set_metered(false), "the first answer");
        assert!(!set_metered(false));
        assert!(set_metered(true));
        assert!(!set_metered(true));
        assert!(set_metered(false));
    }

    #[test]
    fn the_wire_shape_is_one_flag() {
        let wire: WireNetwork = serde_json::from_str(r#"{"metered":true}"#).unwrap();
        assert!(wire.metered);
    }
}
