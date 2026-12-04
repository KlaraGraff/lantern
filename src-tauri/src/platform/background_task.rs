//! A little more time to finish sync after the app leaves the screen.
//!
//! iOS suspends an app a few seconds after it goes to the background. iCloud
//! does not mind, because the system uploads the sync folder for us; the
//! cloud-drive transfer runs inside the app, so the last edits before the user
//! switched away would wait for the next launch. A UIKit background task asks
//! for the usual ~30 seconds to finish the pass the runner starts on going to
//! the back (`docs/impls/sync-channel-switches.md`).
//!
//! Elsewhere the app keeps running in the background, so [`begin`] hands back
//! a task that does nothing.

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
        BackgroundTask { id: ios::begin(name) }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = name;
        BackgroundTask {}
    }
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
        // The expiry handler may in principle already have run (it found
        // INVALID and did nothing); then this task would never end. Storing
        // first and checking after is not possible because the id comes from
        // this call, so accept the tiny window: UIKit gives at least several
        // seconds before expiry.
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
    }
}
