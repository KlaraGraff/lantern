//! The process-wide TLS crypto backend.
//!
//! rustls picks a default `CryptoProvider` from its crate features only when
//! exactly one backend is compiled in. On desktop two are: reqwest (ours and
//! msedge-tts's) brings aws-lc-rs, and `tauri-plugin-updater` brings ring. With
//! both present, any `ClientConfig::builder()` that is not handed a provider
//! panics with "no process-level CryptoProvider available". reqwest always
//! hands one over, so it never noticed; Edge read-aloud does not — its
//! websocket goes through `rustls-platform-verifier`, which asks for the
//! default. The updater happens to install ring the first time it checks for
//! a new version, which is why read-aloud usually worked: it broke only when
//! automatic update checks were off, or when a voice was asked for before the
//! first check ran. iOS has no updater, so only aws-lc-rs is linked there and
//! rustls resolves the default by itself.
//!
//! Installing one provider at process start removes the ordering dependency
//! for every current and future rustls user. aws-lc-rs because it is what
//! reqwest already uses for every other connection the app makes.

use std::sync::Once;

/// Installs aws-lc-rs as the process-level rustls provider. Idempotent and
/// cheap after the first call. If something else installed a provider first,
/// that one stays: rustls allows only one, and any one is enough.
pub fn install_crypto_provider() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_default_provider_exists_after_install() {
        install_crypto_provider();
        install_crypto_provider();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
        // The exact call that used to panic inside Edge read-aloud.
        let _ = rustls::ClientConfig::builder();
    }
}
