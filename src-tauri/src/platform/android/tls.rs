//! Android: hand the JVM and app context to `rustls-platform-verifier`.
//!
//! reqwest 0.13's default TLS verifies certificates through
//! `rustls-platform-verifier`, which on Android calls the system trust manager
//! over JNI. It cannot find the JVM on its own: until it is given one, every
//! HTTPS request fails (AI, dictionary download, Edge read-aloud, updates).
//! Two versions are linked (0.7 through reqwest, 0.6 through msedge-tts'
//! websocket), each with its own global, so both are initialised here.
//! The Kotlin half ships in the `rustls-platform-verifier-android` Maven
//! repository that `gen/android/app/build.gradle.kts` adds
//! (with its ProGuard keep rules in `app/proguard-rules.pro`).

/// Idempotent; logs instead of failing, because a missing verifier only
/// breaks network features and must not stop the app from starting.
pub fn init() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let ctx = ndk_context::android_context();
        let (vm_ptr, context_ptr) = (ctx.vm(), ctx.context());
        if vm_ptr.is_null() || context_ptr.is_null() {
            log::error!("android tls: no Android context yet, HTTPS will fail");
            return;
        }
        // 0.7 (reqwest) on jni 0.22.
        let vm22 = unsafe { jni22::JavaVM::from_raw(vm_ptr.cast()) };
        let result: Result<(), jni22::errors::Error> = vm22.attach_current_thread(|env| {
            let context = unsafe {
                jni22::objects::JObject::from_raw(env, context_ptr as jni22::sys::jobject)
            };
            rustls_platform_verifier::android::init_with_env(env, context)
        });
        if let Err(error) = result {
            log::error!("android tls: rustls-platform-verifier 0.7 init failed: {error}");
        }
        // 0.6 (msedge-tts websocket) on jni 0.21.
        let result = (|| -> Result<(), jni::errors::Error> {
            let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast())? };
            let mut env = vm.attach_current_thread()?;
            let context =
                unsafe { jni::objects::JObject::from_raw(context_ptr as jni::sys::jobject) };
            rpv06::android::init_hosted(&mut env, context)
        })();
        if let Err(error) = result {
            log::error!("android tls: rustls-platform-verifier 0.6 init failed: {error}");
        }
    });
}
