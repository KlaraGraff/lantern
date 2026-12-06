//! A little more time to finish sync after the app leaves the screen.
//!
//! iOS suspends an app a few seconds after it goes to the background. iCloud
//! does not mind, because the system uploads the sync folder for us; the
//! cloud-drive transfer runs inside the app, so the last edits before the user
//! switched away would wait for the next launch. A UIKit background task asks
//! for the usual ~30 seconds to finish the pass the runner starts on going to
//! the back (`docs/impls/sync-channel-switches.md`).
//!
//! The task starts from UIKit's own "entered the background" notification
//! ([`on_enter_background`]): the web page's `visibilitychange` may come too
//! late, once the page is already frozen.
//!
//! Elsewhere the app keeps running in the background, so [`begin`] hands back
//! a task that does nothing and [`on_enter_background`] never calls back.

/// A background task to end once the work is done. Ending twice, or after the
/// system ended it, is harmless.
pub struct BackgroundTask {
    #[cfg(target_os = "ios")]
    id: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl BackgroundTask {
    pub fn end(self) {
        #[cfg(target_os = "ios")]
        ios::end(&self.id);
    }
}

/// Ask the OS for time to finish `name`.
pub fn begin(name: &str) -> BackgroundTask {
    #[cfg(target_os = "ios")]
    {
        BackgroundTask {
            id: ios::begin(name),
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = name;
        BackgroundTask {}
    }
}

/// Call `callback` on the main thread each time the app enters the
/// background (`UIApplicationDidEnterBackgroundNotification`), for as long as
/// the app runs. iOS only; elsewhere it is never called.
pub fn on_enter_background(callback: impl Fn() + 'static) {
    #[cfg(target_os = "ios")]
    ios::observe("UIApplicationDidEnterBackgroundNotification", callback);
    #[cfg(not(target_os = "ios"))]
    let _ = callback;
}

/// Call `callback` on the main thread each time the app is about to come
/// back to the front (`UIApplicationWillEnterForegroundNotification`). iOS
/// only, like [`on_enter_background`].
pub fn on_enter_foreground(callback: impl Fn() + 'static) {
    #[cfg(target_os = "ios")]
    ios::observe("UIApplicationWillEnterForegroundNotification", callback);
    #[cfg(not(target_os = "ios"))]
    let _ = callback;
}

#[cfg(target_os = "ios")]
mod ios {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::NSString;

    /// `UIBackgroundTaskInvalid`.
    const INVALID: usize = 0;

    fn shared_application() -> Option<&'static AnyObject> {
        let class = AnyClass::get(c"UIApplication")?;
        // SAFETY: `+[UIApplication sharedApplication]` takes no arguments and
        // returns the process-wide singleton, which lives as long as the app.
        let app: *mut AnyObject = unsafe { msg_send![class, sharedApplication] };
        // SAFETY: non-null checked; the singleton is never deallocated.
        unsafe { app.as_ref() }
    }

    /// `endBackgroundTask:` for whatever task `id` still holds, once.
    pub(super) fn end(id: &AtomicUsize) {
        let task = id.swap(INVALID, Ordering::SeqCst);
        if task == INVALID {
            return;
        }
        if let Some(app) = shared_application() {
            // SAFETY: `task` is an identifier `beginBackgroundTask…` returned
            // and that has not been ended (the swap above makes this the only
            // caller to see it). UIKit documents both calls as safe from any
            // thread.
            let _: () = unsafe { msg_send![app, endBackgroundTask: task] };
        }
    }

    /// `-[NSNotificationCenter addObserverForName:object:queue:usingBlock:]`
    /// on the default center, any sender, delivered on the posting thread
    /// (UIKit posts this one on the main thread).
    pub(super) fn observe(name: &str, callback: impl Fn() + 'static) {
        let Some(class) = AnyClass::get(c"NSNotificationCenter") else {
            return;
        };
        // SAFETY: `+defaultCenter` takes no arguments and returns the
        // process-wide center, which is never deallocated.
        let center: *mut AnyObject = unsafe { msg_send![class, defaultCenter] };
        // SAFETY: non-null checked; the singleton lives as long as the app.
        let Some(center) = (unsafe { center.as_ref() }) else {
            return;
        };
        let block: RcBlock<dyn Fn(*mut AnyObject)> =
            RcBlock::new(move |_note: *mut AnyObject| callback());
        let name = NSString::from_str(name);
        let nobody: *mut AnyObject = std::ptr::null_mut();
        // SAFETY: a name string, nil object and queue, and a block taking
        // the NSNotification, as the method expects. The center copies the
        // block and keeps the registration (and the observer it returns)
        // until it is removed, which it never is.
        let _observer: *mut AnyObject = unsafe {
            msg_send![center, addObserverForName: &*name, object: nobody, queue: nobody, usingBlock: &*block]
        };
    }

    pub(super) fn begin(name: &str) -> Arc<AtomicUsize> {
        let id = Arc::new(AtomicUsize::new(INVALID));
        let Some(app) = shared_application() else {
            return id;
        };
        // The system calls this when the time runs out: the task must end
        // then, or the app is killed rather than suspended.
        let on_expiry = Arc::clone(&id);
        let handler: RcBlock<dyn Fn()> = RcBlock::new(move || end(&on_expiry));
        let name = NSString::from_str(name);
        // SAFETY: a name string and a block taking no arguments, as
        // `-beginBackgroundTaskWithName:expirationHandler:` expects; UIKit
        // copies the block. Returns `UIBackgroundTaskIdentifier` (NSUInteger).
        let task: usize = unsafe {
            msg_send![app, beginBackgroundTaskWithName: &*name, expirationHandler: &*handler]
        };
        // The expiry handler runs on the main thread, as does this (from the
        // notification), so it cannot run before the id is stored.
        id.store(task, Ordering::SeqCst);
        id
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn ending_a_task_off_ios_is_a_no_op() {
        let task = super::begin("test");
        task.end();
        super::on_enter_background(|| panic!("never called off iOS"));
        super::on_enter_foreground(|| panic!("never called off iOS"));
    }
}
