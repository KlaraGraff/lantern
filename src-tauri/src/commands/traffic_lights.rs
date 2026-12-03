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
    use objc2_app_kit::{
        NSView, NSViewFrameDidChangeNotification, NSWindow, NSWindowButton,
        NSWindowDidBecomeKeyNotification, NSWindowDidEndLiveResizeNotification,
        NSWindowDidExitFullScreenNotification, NSWindowDidResignKeyNotification,
        NSWindowDidResizeNotification, NSWindowStyleMask, NSWindowWillCloseNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSNotificationName, NSObjectProtocol};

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
                let origin_y = window.frame().size.height - height;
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
                for (index, button) in [close, miniaturize, zoom].into_iter().enumerate() {
                    let mut origin = button.frame().origin;
                    let target = x + index as f64 * spacing;
                    if !near(origin.x, target) {
                        origin.x = target;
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
            RcBlock::new(move |_: NonNull<NSNotification>| {
                if placement.frame_watch_off.get() {
                    return;
                }
                if let Some(window) = weak_window.load() {
                    apply(&window, &placement);
                }
            })
        };

        let watch = |name: &NSNotificationName, object: &AnyObject, block: &RcBlock<dyn Fn(NonNull<NSNotification>)>| {
            // SAFETY: `queue: None` runs the block synchronously on the
            // posting thread; AppKit posts these on the main thread, which is
            // the only thread the captured state is touched from.
            let token = unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), Some(object), None, block)
            };
            placement.observers.borrow_mut().push(token);
        };

        // SAFETY: the notification names are AppKit's own statics.
        let window_events = unsafe {
            [
                NSWindowDidResizeNotification,
                NSWindowDidEndLiveResizeNotification,
                NSWindowDidExitFullScreenNotification,
                NSWindowDidBecomeKeyNotification,
                NSWindowDidResignKeyNotification,
            ]
        };
        for name in window_events {
            watch(name, window.as_ref(), &reapply);
        }

        // The frames themselves: AppKit's title-bar layout moves the buttons
        // and resizes their container without any window-level notification.
        // SAFETY: AppKit's own notification name.
        let frame_changed = unsafe { NSViewFrameDidChangeNotification };
        if let Some(close) = window.standardWindowButton(NSWindowButton::CloseButton) {
            let close_view: &NSView = &close;
            close_view.setPostsFrameChangedNotifications(true);
            watch(frame_changed, close_view.as_ref(), &reapply_on_frame);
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
            let center = NSNotificationCenter::defaultCenter();
            for token in placement_for_close.observers.borrow_mut().drain(..) {
                // SAFETY: each token came from `addObserverForName` above.
                unsafe { center.removeObserver(token.as_ref()) };
            }
            PLACEMENTS.with(|map| map.borrow_mut().remove(&window_key));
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
