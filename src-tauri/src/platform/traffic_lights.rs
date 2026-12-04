//! Placing and reading the macOS traffic lights, for
//! `commands/traffic_lights.rs` (which has the why). Elsewhere these do
//! nothing: other systems draw no traffic lights.

use crate::commands::traffic_lights::LightsProbe;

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

/// Where the lights are. `None` off macOS.
pub fn read_traffic_lights(window: &tauri::WebviewWindow) -> Result<Option<LightsProbe>, String> {
    #[cfg(target_os = "macos")]
    {
        on_main(window, mac::probe).map(Some)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(None)
    }
}

/// Do one of the window check's actions (see `e2e_window_action`).
pub fn window_action(window: &tauri::WebviewWindow, action: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_main(window, move |ns_window| mac::act(ns_window, &action))?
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
        /// The buttons' height above the bottom of the title-bar view and the
        /// gap from one button's left edge to the next, as AppKit first laid
        /// them out in a visible window (a hidden one may not have been laid
        /// out yet). Read once and then held: a resize can lay them out again
        /// at a different height inside the view (seen as a steady 23 pt too
        /// high after a scripted resize), and moving only the view would
        /// carry that error into every later zoom.
        button_layout: Cell<Option<(f64, f64)>>,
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
            button_layout: Cell::new(None),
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

                // The button height and the gap between buttons are AppKit's,
                // read once and then held: AppKit lays the buttons out again
                // one at a time (on resize, leaving full screen, key changes),
                // so a reading taken in the middle of that sees one button
                // moved and another not, and a gap measured then is wrong —
                // the buttons came out bunched up 16 pt apart instead of 23.
                let (button_y, spacing) = match placement.button_layout.get() {
                    Some(held) => held,
                    None => {
                        let layout = (close_rect.origin.y, miniaturize.frame().origin.x - close_rect.origin.x);
                        // Until the window has been on screen, use AppKit's
                        // layout without holding one that is not laid out yet.
                        if window.isVisible() {
                            placement.button_layout.set(Some(layout));
                        }
                        layout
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

    pub fn probe(window: &NSWindow) -> crate::commands::traffic_lights::LightsProbe {
        let frame = window.frame();
        let buttons = [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton]
            .into_iter()
            .filter_map(|kind| window.standardWindowButton(kind))
            .map(|button| {
                let rect = button.convertRect_toView(button.bounds(), None);
                crate::commands::traffic_lights::ButtonRect {
                    left: rect.origin.x,
                    top: frame.size.height - (rect.origin.y + rect.size.height),
                    width: rect.size.width,
                    height: rect.size.height,
                }
            })
            .collect();
        let placement = PLACEMENTS.with(|map| map.borrow().get(&key(window)).cloned());
        crate::commands::traffic_lights::LightsProbe {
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
