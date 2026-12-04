//! Android-only pieces. Reached through the ordinary functions in
//! `platform/` (`on_setup`, `paths`, `register_plugins`), never called from
//! outside it.

pub mod speech;
pub mod tls;
