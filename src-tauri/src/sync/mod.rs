//! Per-device event-log sync engine (issue #185).
//!
//! Every mutating Tauri command records its change through
//! [`writer::SyncWriter`], which queues events in `_pending_publish`. When
//! sync is enabled, `boot_sync_engine` in `lib.rs` hands the writer its
//! [`log::EventLog`] and starts the flush worker, then installs the
//! [`replay`] engine and the [`watcher`] that pulls other devices' events
//! back in. While sync is off the queue simply fills and nothing is
//! published. [`migration`] stores the on/off setting, and [`snapshot`]
//! compacts a device's log and bootstraps a new device from a peer's. `docs/arch/overview.md` gives the wider picture.

pub(crate) mod book_fields;
pub mod compat;
#[cfg(test)]
mod compat_fixture;
#[cfg(test)]
mod compat_tests;
pub(crate) mod covers;
pub mod device;
pub mod events;
pub mod log;
pub mod merge;
pub mod migration;
pub mod peers;
pub mod remote;
pub mod replay;
pub mod snapshot;
pub mod transfer;
pub mod validation;
pub mod watcher;
pub mod writer;
