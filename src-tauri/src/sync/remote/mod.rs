//! Cloud-drive sync transport (Android and Windows, package 1).
//!
//! The engine syncs through a folder; on iCloud the OS moves that folder's
//! files between devices. Where there is no iCloud, `data_dir` is an ordinary
//! local folder with the same layout, and this module moves its files to and
//! from a cloud drive: [`store::RemoteStore`] is the drive (WebDAV first, in
//! [`webdav`]), [`transfer::Transfer`] is one pass of the move, and
//! [`runner`] decides when passes run. Nothing here reads or writes the
//! database or the event formats; version checks stay with the engine.
//!
//! Not wired into app start yet: the sign-in screen and the `syncMethod`
//! setting (packages 2 and G3) create the store from the saved address, user
//! name and `secrets.db` password, and call `local_changed` from the outbox
//! flush.

// Until package 2 wires it into app start, nothing outside this module (and
// not every handle method inside it) has a caller.
#![allow(dead_code)] // parts are wired by later packages

pub mod paths;
pub mod relay;
pub mod runner;
pub mod state;
pub mod store;
pub mod transfer;
pub mod webdav;

#[cfg(test)]
pub(crate) mod testing;
#[cfg(test)]
mod tests;
