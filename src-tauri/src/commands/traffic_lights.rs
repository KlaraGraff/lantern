//! Where the macOS traffic lights sit in the library window, movable at run
//! time.
//!
//! The lights follow the window's top row. That row grows with the window zoom
//! (⌘= / ⌘-, `src/services/app-zoom-window.ts`), so the lights have to move
//! with it or they end up above the row they are meant to sit level with. The
//! system draws them at a fixed size; only their position can change.
//!
//! Tauri can place them once, from `trafficLightPosition` in `tauri.conf.json`,
//! but has no public call to move them afterwards — and tao, which applies that
//! config value, re-applies it on every redraw, so a second hand moving the
//! buttons would be put back a frame later. So the library window carries no
//! `trafficLightPosition` and this module is the only thing that places its
//! lights: once at launch (the `DEFAULT_*` numbers, which match
//! `MAIN_WINDOW_TRAFFIC_LIGHTS` in `src/services/window-chrome.ts`), then again
//! whenever the page asks.
//!
//! AppKit puts the buttons back where it thinks they belong whenever it lays
//! the title bar out again: on resize, on leaving full screen, on key-window
//! changes. Each of those changes the frame of the buttons or of the title-bar
//! view that holds them, so the placement watches those frames and re-applies
//! itself the moment one moves, before the window draws.

/// Launch position, in points from the window's top-left corner: x is the
/// close button's left edge, y the buttons' middle.
pub const DEFAULT_X: f64 = 16.0;
pub const DEFAULT_Y: f64 = 26.0;

/// The only window whose lights move. A standalone reader window keeps the
/// system's own placement (see `window-chrome.ts`).
pub const MAIN_WINDOW_LABEL: &str = "main";

/// A position the page may ask for: finite, and inside a sane strip. The top
/// row is at most 52 px × the 200% zoom ceiling, so 200 is generous.
pub fn valid_position(x: f64, y: f64) -> bool {
    x.is_finite() && y.is_finite() && (0.0..=200.0).contains(&x) && (0.0..=200.0).contains(&y)
}

#[tauri::command]
pub fn set_traffic_light_position(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if !valid_position(x, y) {
        return Err(format!("traffic light position out of range: ({x}, {y})"));
    }
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(());
    }
    // One line per zoom step: the window check reads it to tell a zoom that
    // never arrived from lights that did not move.
    log::info!("traffic lights: placing at ({x}, {y})");
    place(&window, x, y);
    Ok(())
}

/// Place the lights of `window` at `(x, y)`. Callable from any thread; a no-op
/// off macOS.
pub fn place(window: &tauri::WebviewWindow, x: f64, y: f64) {
    crate::platform::traffic_lights::place(window, x, y);
}

/// One of the buttons, in window points measured from the window's top-left.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ButtonRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

/// Where the lights actually are, read back from AppKit. The window check
/// (scripts/e2e-window-zoom-driver.js) compares it with the page's top row
/// instead of judging a screenshot.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LightsProbe {
    pub window_width: f64,
    pub window_height: f64,
    /// Close, minimise, zoom.
    pub buttons: Vec<ButtonRect>,
    pub full_screen: bool,
    pub key_window: bool,
    /// The fail-safe in `note_move` tripped.
    pub frame_watch_off: bool,
    /// The position last asked for, if any.
    pub requested: Option<(f64, f64)>,
}

/// Read where the lights are. `None` off macOS.
#[tauri::command]
pub async fn read_traffic_lights(
    window: tauri::WebviewWindow,
) -> Result<Option<LightsProbe>, String> {
    crate::platform::traffic_lights::read_traffic_lights(&window)
}

/// The window check's hands: what a person does to a window, done natively so
/// the check needs no accessibility permission and never touches anyone's
/// screen but its own session's. Refused unless the app was started with
/// `LANTERN_E2E_WINDOW=1`, and compiled out of release builds altogether (the
/// check runs a debug build), so a shipped app cannot be driven by a page.
///
/// `resize:<w>:<h>` keeps the top-left corner; `zoom` is a double-click on the
/// title bar; `fullscreen` toggles full screen; `hide` / `show` take the app
/// away and back, so the window loses and regains key.
#[tauri::command]
pub async fn e2e_window_action(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    if cfg!(not(debug_assertions)) || std::env::var("LANTERN_E2E_WINDOW").as_deref() != Ok("1") {
        return Err("window actions are for the window check only".into());
    }
    crate::platform::traffic_lights::window_action(&window, action)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_position_is_a_valid_one() {
        assert!(valid_position(DEFAULT_X, DEFAULT_Y));
    }

    #[test]
    fn rejects_positions_off_the_strip() {
        assert!(!valid_position(f64::NAN, 28.0));
        assert!(!valid_position(16.0, f64::INFINITY));
        assert!(!valid_position(-1.0, 28.0));
        assert!(!valid_position(16.0, 201.0));
        assert!(valid_position(16.0, 54.0));
    }
}
