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

/// Launch position, in window points: x is the close button's left edge,
/// y the height of the strip the buttons sit at the bottom of.
pub const DEFAULT_X: f64 = 16.0;
pub const DEFAULT_Y: f64 = 28.0;

/// The only window whose lights move. A standalone reader window keeps the
/// system's own placement (see `window-chrome.ts`).
pub const MAIN_WINDOW_LABEL: &str = "main";

/// A position the page may ask for: finite, and inside a sane strip. The top
/// row is at most 52 px × the 200% zoom ceiling, so 200 is generous.
pub fn valid_position(x: f64, y: f64) -> bool {
    x.is_finite() && y.is_finite() && (0.0..=200.0).contains(&x) && (0.0..=200.0).contains(&y)
}

#[tauri::command]
pub fn set_traffic_light_position(window: tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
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

/// Place the lights of `window` at `(x, y)`. Callable from any thread: the
/// work hops to the main thread, where AppKit wants it.
#[cfg(target_os = "macos")]
pub fn place(window: &tauri::WebviewWindow, x: f64, y: f64) {
    let target = window.clone();
    let result = window.run_on_main_thread(move || {
        let Ok(raw) = target.ns_window() else { return };
        if raw.is_null() {
            return;
        }
        // SAFETY: `ns_window()` hands back the live NSWindow behind this
        // Tauri window, and we are on the main thread.
        let ns_window: &objc2_app_kit::NSWindow = unsafe { &*raw.cast() };
        mac::place(ns_window, x, y);
    });
    if let Err(error) = result {
        log::warn!("traffic lights: could not reach the main thread: {error}");
    }
}

#[cfg(not(target_os = "macos"))]
pub fn place(_window: &tauri::WebviewWindow, _x: f64, _y: f64) {}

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

/// Run `work` on the main thread and wait for its answer. For the async
/// commands below, which run off the main thread.
#[cfg(target_os = "macos")]
fn on_main<T: Send + 'static>(
    window: &tauri::WebviewWindow,
    work: impl FnOnce(&objc2_app_kit::NSWindow) -> T + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = std::sync::mpsc::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let Ok(raw) = target.ns_window() else { return };
            if raw.is_null() {
                return;
            }
            // SAFETY: as in `place`.
            let ns_window: &objc2_app_kit::NSWindow = unsafe { &*raw.cast() };
            let _ = send.send(work(ns_window));
        })
        .map_err(|error| error.to_string())?;
    receive
        .recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|_| "the main thread did not answer within 5 s".to_string())
}

/// Read where the lights are. `None` off macOS.
#[tauri::command]
pub async fn read_traffic_lights(window: tauri::WebviewWindow) -> Result<Option<LightsProbe>, String> {
    #[cfg(target_os = "macos")]
    {
        on_main(&window, mac::probe).map(Some)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(None)
    }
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
    #[cfg(target_os = "macos")]
    {
        on_main(&window, move |ns_window| mac::act(ns_window, &action))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, action);
        Err("window actions are macOS only".into())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
        ptr::NonNull,
        rc::Rc,
    };

    use block2::RcBlock;
    use objc2::{
        rc::{Retained, Weak},
        runtime::{AnyObject, ProtocolObject},
    };
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSApplication, NSView, NSViewFrameDidChangeNotification, NSWindow, NSWindowButton,
        NSWindowDidBecomeKeyNotification, NSWindowDidEndLiveResizeNotification,
        NSWindowDidExitFullScreenNotification, NSWindowDidResignKeyNotification,
        NSWindowDidResizeNotification, NSWindowStyleMask, NSWindowWillCloseNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSNotificationName, NSObjectProtocol, NSOperationQueue};

    struct Placement {
        position: Cell<(f64, f64)>,
        /// Set while we move the buttons ourselves, so the frame changes we
        /// cause do not call us back.
        applying: Cell<bool>,
        observers: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>>,
        /// Start of the current one-second window and the moves made in it.
        moves: Cell<(std::time::Instant, u32)>,
        /// Set by `note_move` when the frame watchers are fighting AppKit.
        frame_watch_off: Cell<bool>,
        /// The buttons' height above the bottom of the title-bar view, as
        /// AppKit first laid them out in a visible window (a hidden one may
        /// not have been laid out yet). Read once and then held: a resize can
        /// lay them out again at a different height inside the view (seen as
        /// a steady 23 pt too high after a scripted resize), and moving only
        /// the view would carry that error into every later zoom.
        button_y: Cell<Option<f64>>,
    }

    thread_local! {
        // Keyed by the NSWindow's address. Main thread only, like AppKit.
        static PLACEMENTS: RefCell<HashMap<usize, Rc<Placement>>> = RefCell::new(HashMap::new());
    }

    fn key(window: &NSWindow) -> usize {
        window as *const NSWindow as usize
    }

    pub fn place(window: &NSWindow, x: f64, y: f64) {
        let existing = PLACEMENTS.with(|map| map.borrow().get(&key(window)).cloned());
        if let Some(placement) = existing {
            placement.position.set((x, y));
            apply(window, &placement);
            return;
        }
        let placement = Rc::new(Placement {
            position: Cell::new((x, y)),
            applying: Cell::new(false),
            observers: RefCell::new(Vec::new()),
            moves: Cell::new((std::time::Instant::now(), 0)),
            frame_watch_off: Cell::new(false),
            button_y: Cell::new(None),
        });
        apply(window, &placement);
        observe(window, &placement);
        PLACEMENTS.with(|map| map.borrow_mut().insert(key(window), placement));
    }

    /// The same layout tao uses for `trafficLightPosition`, so the launch
    /// position is pixel-for-pixel what the config value used to give: the
    /// title-bar view becomes `button height + y` tall and the buttons, which
    /// sit at its bottom, come down with it; x is the close button's edge and
    /// the other two keep AppKit's own spacing.
    fn apply(window: &NSWindow, placement: &Placement) {
        // In full screen the buttons live in the menu-bar strip AppKit slides
        // down; they are its to place. Leaving full screen re-applies.
        if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
            return;
        }
        if placement.applying.replace(true) {
            return;
        }
        let (x, y) = placement.position.get();
        let buttons = [
            window.standardWindowButton(NSWindowButton::CloseButton),
            window.standardWindowButton(NSWindowButton::MiniaturizeButton),
            window.standardWindowButton(NSWindowButton::ZoomButton),
        ];
        let mut moved = false;
        if let [Some(close), Some(miniaturize), Some(zoom)] = &buttons {
            // SAFETY: plain view-hierarchy reads on the main thread.
            let container = unsafe { close.superview().and_then(|view| view.superview()) };
            if let Some(container) = container {
                let close_rect = close.frame();
                let height = close_rect.size.height + y;
                let mut rect = container.frame();
                // The view's own parent, not the window frame: the two agree
                // in a normal window, and the parent is what `rect` is in.
                // SAFETY: view-hierarchy read on the main thread.
                let parent_height = unsafe { container.superview() }
                    .map(|parent| parent.bounds().size.height)
                    .unwrap_or_else(|| window.frame().size.height);
                let origin_y = parent_height - height;
                // Only touch a frame that is off. Setting one that is already
                // right still marks the title bar for layout, and a layout
                // that posts a frame change would call us straight back.
                if !near(rect.size.height, height) || !near(rect.origin.y, origin_y) {
                    rect.size.height = height;
                    rect.origin.y = origin_y;
                    container.setFrame(rect);
                    moved = true;
                }

                let spacing = miniaturize.frame().origin.x - close_rect.origin.x;
                let button_y = match placement.button_y.get() {
                    Some(held) => held,
                    None => {
                        // Until the window has been on screen, leave AppKit's
                        // height alone rather than hold an unlaid-out one.
                        if window.isVisible() {
                            placement.button_y.set(Some(close_rect.origin.y));
                        }
                        close_rect.origin.y
                    }
                };
                for (index, button) in [close, miniaturize, zoom].into_iter().enumerate() {
                    let mut origin = button.frame().origin;
                    let target_x = x + index as f64 * spacing;
                    if !near(origin.x, target_x) || !near(origin.y, button_y) {
                        origin.x = target_x;
                        origin.y = button_y;
                        button.setFrameOrigin(origin);
                        moved = true;
                    }
                }
            }
        }
        if moved {
            note_move(placement);
        }
        placement.applying.set(false);
    }

    pub fn probe(window: &NSWindow) -> super::LightsProbe {
        let frame = window.frame();
        let buttons = [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton]
            .into_iter()
            .filter_map(|kind| window.standardWindowButton(kind))
            .map(|button| {
                let rect = button.convertRect_toView(button.bounds(), None);
                super::ButtonRect {
                    left: rect.origin.x,
                    top: frame.size.height - (rect.origin.y + rect.size.height),
                    width: rect.size.width,
                    height: rect.size.height,
                }
            })
            .collect();
        let placement = PLACEMENTS.with(|map| map.borrow().get(&key(window)).cloned());
        super::LightsProbe {
            window_width: frame.size.width,
            window_height: frame.size.height,
            buttons,
            full_screen: window.styleMask().contains(NSWindowStyleMask::FullScreen),
            key_window: window.isKeyWindow(),
            frame_watch_off: placement.as_ref().is_some_and(|p| p.frame_watch_off.get()),
            requested: placement.map(|p| p.position.get()),
        }
    }

    pub fn act(window: &NSWindow, action: &str) -> Result<(), String> {
        let parts: Vec<&str> = action.split(':').collect();
        match parts.as_slice() {
            ["resize", width, height] => {
                let width: f64 = width.parse().map_err(|_| "bad width")?;
                let height: f64 = height.parse().map_err(|_| "bad height")?;
                if !(200.0..=10_000.0).contains(&width) || !(200.0..=10_000.0).contains(&height) {
                    return Err(format!("window size out of range: {width}×{height}"));
                }
                let mut frame = window.frame();
                // Keep the top edge where it is: AppKit's origin is the bottom.
                frame.origin.y += frame.size.height - height;
                frame.size.width = width;
                frame.size.height = height;
                window.setFrame_display(frame, true);
            }
            ["zoom"] => window.zoom(None),
            ["fullscreen"] => window.toggleFullScreen(None),
            ["hide"] | ["show"] => {
                let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
                let app = NSApplication::sharedApplication(mtm);
                if parts[0] == "hide" {
                    app.hide(None);
                } else {
                    app.unhide(None);
                    #[allow(deprecated)]
                    app.activateIgnoringOtherApps(true);
                    window.makeKeyAndOrderFront(None);
                }
            }
            _ => return Err(format!("unknown window action: {action}")),
        }
        Ok(())
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 0.5
    }

    /// Moves allowed in one second before the frame watchers are taken as
    /// fighting AppKit and switched off. A user resizing the window produces
    /// one per frame at most; a tug-of-war produces thousands.
    const MOVES_PER_SECOND_LIMIT: u32 = 240;

    /// Fail-safe against a layout loop: if AppKit keeps moving the buttons
    /// back as fast as we move them, stop listening to frame changes (the
    /// window notifications still re-apply) rather than spin the main thread.
    fn note_move(placement: &Placement) {
        let now = std::time::Instant::now();
        let (start, count) = placement.moves.get();
        let (start, count) = if now.duration_since(start).as_secs_f64() >= 1.0 { (now, 1) } else { (start, count + 1) };
        placement.moves.set((start, count));
        if count == MOVES_PER_SECOND_LIMIT && !placement.frame_watch_off.replace(true) {
            log::warn!("traffic lights: AppKit keeps moving the buttons back; frame watching switched off");
        }
    }

    fn observe(window: &NSWindow, placement: &Rc<Placement>) {
        let center = NSNotificationCenter::defaultCenter();
        let weak_window = Weak::new(window);

        let reapply = {
            let placement = Rc::clone(placement);
            let weak_window = weak_window.clone();
            RcBlock::new(move |_: NonNull<NSNotification>| {
                if let Some(window) = weak_window.load() {
                    apply(&window, &placement);
                }
            })
        };
        // The same, for the frame watchers, which stand down if they ever
        // turn out to be fighting AppKit (`note_move`).
        let reapply_on_frame = {
            let placement = Rc::clone(placement);
            let weak_window = weak_window.clone();
            RcBlock::new(move |_: NonNull<NSNotification>| {
                if placement.frame_watch_off.get() {
                    return;
                }
                if let Some(window) = weak_window.load() {
                    apply(&window, &placement);
                }
            })
        };

        // A finished live resize is the one moment the fail-safe may have
        // tripped for no bad reason (a fast drag on a 120 Hz screen), so it
        // turns frame watching back on before re-applying.
        let reapply_after_live_resize = {
            let placement = Rc::clone(placement);
            RcBlock::new(move |_: NonNull<NSNotification>| {
                placement.frame_watch_off.set(false);
                placement.moves.set((std::time::Instant::now(), 0));
                if let Some(window) = weak_window.load() {
                    apply(&window, &placement);
                }
            })
        };

        let main_queue = NSOperationQueue::mainQueue();
        let watch_on = |name: &NSNotificationName,
                        object: &AnyObject,
                        queue: Option<&NSOperationQueue>,
                        block: &RcBlock<dyn Fn(NonNull<NSNotification>)>| {
            // SAFETY: `queue: None` runs the block synchronously on the
            // posting thread, the main queue runs it on the main thread after
            // the current pass; AppKit posts these on the main thread, which
            // is the only thread the captured state is touched from.
            let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), Some(object), queue, block) };
            placement.observers.borrow_mut().push(token);
        };
        let watch = |name: &NSNotificationName, object: &AnyObject, block: &RcBlock<dyn Fn(NonNull<NSNotification>)>| {
            watch_on(name, object, None, block);
        };

        // SAFETY: the notification names are AppKit's own statics.
        let window_events = unsafe {
            [
                NSWindowDidResizeNotification,
                NSWindowDidExitFullScreenNotification,
                NSWindowDidBecomeKeyNotification,
                NSWindowDidResignKeyNotification,
            ]
        };
        // SAFETY: AppKit's own notification name.
        let end_live_resize = unsafe { NSWindowDidEndLiveResizeNotification };
        watch(end_live_resize, window.as_ref(), &reapply_after_live_resize);
        watch_on(end_live_resize, window.as_ref(), Some(&main_queue), &reapply);
        for name in window_events {
            watch(name, window.as_ref(), &reapply);
            // Once more after the current pass: a window notification can be
            // posted before AppKit lays the title bar out for it (a scripted
            // resize, a title-bar double-click), and that layout may move a
            // button whose own frame change we would then hear only once.
            watch_on(name, window.as_ref(), Some(&main_queue), &reapply);
        }

        // The frames themselves: AppKit's title-bar layout moves the buttons
        // and resizes their container without any window-level notification.
        // SAFETY: AppKit's own notification name.
        let frame_changed = unsafe { NSViewFrameDidChangeNotification };
        // All three buttons: AppKit lays them out one after another, so a
        // watcher on the first alone fires before the other two have moved.
        for kind in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
            if let Some(button) = window.standardWindowButton(kind) {
                let view: &NSView = &button;
                view.setPostsFrameChangedNotifications(true);
                watch(frame_changed, view.as_ref(), &reapply_on_frame);
            }
        }
        if let Some(close) = window.standardWindowButton(NSWindowButton::CloseButton) {
            // SAFETY: view-hierarchy read on the main thread.
            if let Some(container) = unsafe { close.superview().and_then(|view| view.superview()) } {
                container.setPostsFrameChangedNotifications(true);
                watch(frame_changed, container.as_ref(), &reapply_on_frame);
            }
        }

        // Let go of everything when the window closes.
        let placement_for_close = Rc::clone(placement);
        let window_key = key(window);
        let on_close = RcBlock::new(move |_: NonNull<NSNotification>| {
            PLACEMENTS.with(|map| map.borrow_mut().remove(&window_key));
            let center = NSNotificationCenter::defaultCenter();
            let tokens = std::mem::take(&mut *placement_for_close.observers.borrow_mut());
            for token in &tokens {
                // SAFETY: each token came from `addObserverForName` above.
                unsafe { center.removeObserver(token.as_ref()) };
            }
            // One of these tokens holds the block that is running now, so
            // they are released on the next pass of the main queue, not here.
            let release = std::cell::RefCell::new(Some(tokens));
            // SAFETY: the block runs on the main thread, where the tokens live.
            unsafe {
                NSOperationQueue::mainQueue().addOperationWithBlock(&RcBlock::new(move || {
                    release.borrow_mut().take();
                }));
            }
        });
        // SAFETY: as above — synchronous, main thread.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWindowWillCloseNotification),
                Some(window.as_ref()),
                None,
                &on_close,
            )
        };
        placement.observers.borrow_mut().push(token);
    }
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
