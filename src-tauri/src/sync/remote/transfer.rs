//! The transfer program: one pass brings the local sync folder and the cloud
//! drive's `Lantern/` folder into step.
//!
//! The sync engine is not touched. A device that syncs through a cloud drive
//! points its `data_dir` at an ordinary local folder laid out exactly like the
//! iCloud one; the engine reads and writes there as it always does, and this
//! program carries files between that folder and the drive. A file it brings
//! down lands by rename, so the engine's watcher sees it and runs a tick.
//!
//! **Three kinds of file, three code paths** (see `paths.rs`; ownership is by
//! name only, never by time or size):
//! - *Mine* — this device's log, snapshot and manifest, plus any id
//!   [`TransferConfig::also_owned`] claims. Up only. Each upload names the
//!   remote version it replaces; if the remote copy is not one this device
//!   wrote (also when there is no record of one), own uploads stop until the
//!   user decides ([`Transfer::take_over_own_files`]).
//! - *Another device's* log, snapshot and manifest. Down only:
//!   [`decide_peer`] cannot return an upload or a deletion.
//! - *Shared content* (covers, fonts, books). Compared three ways against the
//!   last-synced record (`state.rs`); a change on one side is copied to the
//!   other, a change on both is settled for the remote copy.
//!
//! **Nothing is deleted by inference.** A file missing here is something to
//! download; a file missing on the drive is something to upload (content and
//! own files) or to leave alone (another device's files). Remote deletions
//! happen only from the explicit queue ([`Transfer::queue_remote_delete`]),
//! fed by the engine when it removes a book's files or by turning sync off;
//! another device's files cannot be queued. More than
//! [`MAX_DELETES_WITHOUT_CONFIRMATION`] queued deletions stop the pass until
//! the user confirms. Local copies are never deleted by the transfer: the
//! engine removes them when it applies the tombstones.
//!
//! **A file that fails on its own** (too large for the drive, refused by the
//! server, unreadable here) is recorded with its version and skipped; a
//! permanent failure is not retried until the file changes, other failures
//! back off per file. Only connection and account failures stop the pass.
//!
//! **Order.** Covers and fonts first, then snapshots before logs before
//! manifests, then books, then queued deletions. Snapshot before log matters:
//! after a compaction the log starts where the new snapshot ends, so a reader
//! holding the new log with the old snapshot would miss the events in between.
//! An own log is not sent while the own snapshot on disk is newer than the one
//! on the drive.
//!
//! **Relay** (`TransferConfig::relay`, an Apple device with both iCloud and
//! the drive on; `relay.rs`). `data_dir` is then the iCloud folder, and
//! another device's files are carried away from its home channel
//! ([`relay::Home`]): an iCloud device's up to the drive, a drive device's
//! down into the iCloud folder (a coordinated write), never the other way,
//! so that no file gets a second writer where its owner writes it. A copy
//! only replaces one that has got less far (by event id, or `last_seen` for
//! a manifest), and none is ever deleted. Only one device relays; a standby
//! device's pass touches nothing on the drive, except once after it joined
//! iCloud, to put its own iCloud files over its drive ones. Shared files
//! removed from the iCloud folder are reported ([`PassReport::removed_here`])
//! instead of being fetched back, iCloud placeholders are neither read nor
//! written over, and a file iCloud has not downloaded yet waits.
//!
//! **Cost.** A quiet pass lists `logs/` and `devices/` only (two requests).
//! The four content folders are listed as well when a device file moved on
//! the drive (and for a few passes after, since a peer's new book or cover may
//! land a little after its log), when local content changed, after a pass that
//! did not finish, on "sync now", and every [`CONTENT_RELIST_EVERY_PASSES`]
//! passes regardless. The own manifest, which the engine rewrites on every
//! tick for its `last_seen`, goes up at most every
//! [`MANIFEST_MIN_INTERVAL`].

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use uuid::Uuid;

use super::paths::{classify, Classified, FileKind, Owner, MAX_UPLOAD_BYTES, SYNC_DIRS};
use super::relay::{self, Home, Newer, RelayCandidate};
use super::state::{Failure, LocalStamp, StateFile, Synced};
use super::store::{
    ChunkSink, Expect, RemoteEntry, RemoteError, RemoteResult, RemoteStore, UploadBody,
};
use crate::sync::log::MAX_LOG_EVENTS;

/// Content folders are listed at least this often even when nothing suggests
/// a change.
pub const CONTENT_RELIST_EVERY_PASSES: u64 = 10;
/// After a peer's log or snapshot came down, content folders are listed for
/// this many more passes.
pub const CONTENT_FOLLOW_UP_PASSES: u32 = 3;
/// A download cut off after at least this many bytes is kept and resumed;
/// smaller ones start over.
pub const RESUME_MIN_BYTES: u64 = 256 * 1024;
/// Queued remote deletions above this many need the user's confirmation.
pub const MAX_DELETES_WITHOUT_CONFIRMATION: usize = 5;
/// Nor more than this share of the files on the drive (only checked once the
/// drive holds at least [`DELETE_SHARE_MIN_FILES`]).
pub const MAX_DELETE_SHARE_PERCENT: usize = 10;
pub const DELETE_SHARE_MIN_FILES: usize = 20;
/// The own manifest changes on every engine tick (`last_seen`); it goes up at
/// most this often.
pub const MANIFEST_MIN_INTERVAL: Duration = Duration::from_secs(10 * 60);
/// Backoff for a file that failed on its own: first wait, doubled per
/// failure, capped.
pub const FILE_RETRY_FIRST: Duration = Duration::from_secs(60);
/// First wait for a file the server refused (an unexpected 4xx).
pub const FILE_REFUSAL_RETRY_FIRST: Duration = Duration::from_secs(6 * 60 * 60);
pub const FILE_RETRY_MAX: Duration = Duration::from_secs(24 * 60 * 60);
/// Suffix of a download in progress. Hidden (leading dot) and with an
/// extension the engine's watcher does not react to.
const DOWNLOAD_SUFFIX: &str = ".lantern-dl";

const CONTENT_DIRS: [&str; 4] = ["covers", "imported-fonts", "books", "sources"];

/// Says whether files named after another device id are written by this
/// device alone, so they follow the own-file rules (up only, stop on a change
/// made elsewhere). Package 12 supplies it: an imported export lives in the
/// sync folder as `logs/<derived id>.snapshot.json`, written only by the
/// device that imported it.
///
/// The second part, when given, says the answer cannot be trusted right now
/// (the record of what this device owns cannot be read). While it says so,
/// another device's snapshot that exists here is not downloaded over: it may
/// be this device's own newer file that has not gone up yet.
#[derive(Clone)]
pub struct AlsoOwned(
    pub Arc<dyn Fn(&Uuid) -> bool + Send + Sync>,
    pub Option<Arc<dyn Fn() -> bool + Send + Sync>>,
);

impl AlsoOwned {
    pub fn new(owns: impl Fn(&Uuid) -> bool + Send + Sync + 'static) -> Self {
        AlsoOwned(Arc::new(owns), None)
    }

    fn uncertain(&self) -> bool {
        self.1.as_ref().is_some_and(|uncertain| uncertain())
    }
}

impl std::fmt::Debug for AlsoOwned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AlsoOwned(..)")
    }
}

#[derive(Debug, Clone)]
pub struct TransferConfig {
    pub device_uuid: Uuid,
    /// The local sync folder, same layout as the iCloud one.
    pub data_dir: PathBuf,
    /// Where the transfer record lives (in the local app folder).
    pub state_path: PathBuf,
    /// [`super::webdav::WebDavConfig::account_key`].
    pub account: String,
    /// Fetch every book file as soon as it appears, instead of on demand.
    pub download_books: bool,
    /// Upload new book files. Off on a metered connection.
    pub upload_books: bool,
    /// Other device ids whose files are this device's to write. `None`: only
    /// `device_uuid` is.
    pub also_owned: Option<AlsoOwned>,
    /// Relay between iCloud and the drive; `data_dir` is the iCloud folder.
    pub relay: Option<RelayConfig>,
}

/// This device, as its relay heartbeat names it.
#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub name: String,
    pub platform: String,
}

/// What this device did as a relay this pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayRole {
    Active,
    /// Another device relays; nothing was done on the drive.
    Standby {
        device_uuid: String,
        name: String,
    },
}

impl TransferConfig {
    /// Classify `dir/name` with this device's ownership rule: its own id plus
    /// whatever [`TransferConfig::also_owned`] claims.
    pub fn classify(&self, dir: &str, name: &str) -> Option<Classified> {
        let mut class = classify(dir, name, &self.device_uuid)?;
        if let (Owner::Peer(id), Some(AlsoOwned(owns, _))) = (&class.owner, &self.also_owned) {
            if owns(id) {
                class.owner = Owner::Me;
            }
        }
        Some(class)
    }

    fn classify_rel(&self, rel: &str) -> Option<Classified> {
        let (dir, name) = rel.split_once('/')?;
        self.classify(dir, name)
    }
}

/// What one pass did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PassReport {
    pub listed_dirs: Vec<&'static str>,
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    /// Downloads that continued a part kept from an earlier pass.
    pub resumed: Vec<String>,
    /// Remote deletions carried out from the queue.
    pub deleted_remote: Vec<String>,
    /// Files not transferred for being over their size cap: path and size.
    pub refused: Vec<(String, u64)>,
    /// Files that failed on their own this pass or are waiting after an
    /// earlier failure: path and [`RemoteError::code`]. Permanent ones say
    /// "cannot sync" in the settings.
    pub failed: Vec<(String, String)>,
    /// Queued remote deletions waiting for the user's confirmation (too many
    /// for one pass); nothing of them was deleted. Everything else synced.
    pub held_deletions: Vec<String>,
    /// Other devices whose manifest went from the drive since the last pass
    /// ("remove device" on another device). Nothing was deleted here.
    pub peers_gone: Vec<Uuid>,
    /// Shared files removed from the drive and untouched here since they
    /// were in step. Kept here: the caller removes each one whose book is
    /// gone from the library and then calls [`Transfer::forget_removed`].
    pub removed_on_drive: Vec<String>,
    /// This device's own file that was changed on the drive by someone else.
    /// While set, own files are not uploaded.
    pub own_conflict: Option<String>,
    /// Book files on the drive that are not on this device (fetched on
    /// demand).
    pub remote_only_books: usize,
    pub bytes_up: u64,
    pub bytes_down: u64,
    /// Relay mode only: this device relayed or stood by.
    pub relay: Option<RelayRole>,
    /// Relay mode only: shared files gone from the iCloud folder and
    /// unchanged on the drive since they were in step. Neither fetched back
    /// nor deleted: the caller queues the remote deletion once the library
    /// no longer uses the file.
    pub removed_here: Vec<String>,
    /// Relay mode only: another device's file whose two copies could not be
    /// put in order (one unreadable, or no event in it). Left alone.
    pub relay_skipped: Vec<String>,
}

impl PassReport {
    pub fn changed_anything(&self) -> bool {
        !(self.uploaded.is_empty() && self.downloaded.is_empty() && self.deleted_remote.is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    Upload(Expect),
    /// This device's own file is on the drive in a version this device has
    /// no record of writing. Upload over it only if it is in fact this
    /// device's own earlier upload (equal, or for a log a prefix of the local
    /// one); otherwise stop own uploads.
    VerifyOwn(String),
    Download,
    /// From the explicit queue only.
    DeleteRemote,
    /// Relay mode, another device's file that is only here: send it up.
    RelayUp,
    /// Relay mode, another device's file that changed on either side (or
    /// is only on the drive): read both copies and carry the one from the
    /// owner's home over the other if it has got further.
    RelayCompare(Home),
    /// Both sides already agree; just record it.
    Adopt,
    Forget,
}

/// The only things [`decide_peer`] can ask for. Kept as its own type so that
/// uploading or deleting another device's file cannot be written by mistake.
enum PeerAction {
    Download,
    Forget,
}

impl From<PeerAction> for Action {
    fn from(action: PeerAction) -> Action {
        match action {
            PeerAction::Download => Action::Download,
            PeerAction::Forget => Action::Forget,
        }
    }
}

#[derive(Debug, Clone)]
struct Planned {
    rel: String,
    class: Classified,
    local: Option<LocalStamp>,
    remote: Option<RemoteEntry>,
    action: Action,
}

impl Planned {
    fn order(&self) -> u8 {
        if self.action == Action::DeleteRemote {
            return match self.class.kind {
                // Same order as `peers::delete_peer`: log, snapshot, manifest.
                FileKind::Log => 5,
                FileKind::Snapshot => 6,
                FileKind::Manifest => 7,
                _ => 8,
            };
        }
        match self.class.kind {
            FileKind::Cover | FileKind::Font => 0,
            FileKind::Snapshot => 1,
            FileKind::Log => 2,
            FileKind::Manifest => 3,
            FileKind::Book | FileKind::Source => 4,
        }
    }

    /// The version a failure is recorded against.
    fn version(&self) -> String {
        match self.action {
            Action::Download | Action::RelayCompare(Home::Drive) => self
                .remote
                .as_ref()
                .map(RemoteEntry::fingerprint)
                .unwrap_or_default(),
            _ => self
                .local
                .map(|l| format!("l:{}:{}", l.size, l.mtime_ns))
                .unwrap_or_default(),
        }
    }
}

pub struct Transfer<S: RemoteStore> {
    store: S,
    config: TransferConfig,
    state: StateFile,
    layout_ready: bool,
    passes: u64,
    content_follow_up: u32,
    /// List every folder on the next pass: set at start and after a pass
    /// that did not finish, and by "sync now".
    full_listing_due: bool,
    /// Own-file conflicts stay set across passes until the user decides.
    own_conflict: Option<String>,
    /// The user confirmed the queued deletions held back for being many.
    deletions_confirmed: bool,
    manifest_uploaded_at: Option<Instant>,
    /// The user chose this device's copies: the next pass overwrites own
    /// files on the drive whatever version they are in.
    take_over_pending: bool,
    /// Relay mode: when this device last wrote its heartbeat (unix millis),
    /// and whether it said it was relaying.
    heartbeat_at: Option<(i64, bool)>,
    /// Relay mode: who relays, pass after pass.
    election: relay::Election,
    /// Relay mode: [`PassReport::removed_here`] paths, reported on every pass
    /// until they are queued for deletion, come back, or leave the drive.
    /// Kept here so that the content folders need not be listed again for
    /// them (the library may still use a file when it is first reported).
    removed_here_pending: BTreeSet<String>,
    /// Relay mode: the device named in each imported export's header
    /// ([`Self::importer_of`]), by the version of the file it was read from.
    importers: BTreeMap<String, (String, Option<Uuid>)>,
    /// Whether book files may go up, shared with the runner's handle so that
    /// a metered connection stops them mid-pass (`config.upload_books` is
    /// only read when a pass plans).
    books_up: Arc<std::sync::atomic::AtomicBool>,
}

/// What a device's heartbeat and manifests say of its home.
enum ManifestHome {
    Home(Home),
    /// A manifest is there but cannot be read now, or two disagree.
    Unknown,
    /// No heartbeat and no manifest anywhere: not a device (an import).
    NoManifest,
}

impl<S: RemoteStore> Transfer<S> {
    pub fn new(store: S, config: TransferConfig) -> Self {
        let state = StateFile::load(&config.state_path, &config.account);
        let books_up = Arc::new(std::sync::atomic::AtomicBool::new(config.upload_books));
        Transfer {
            books_up,
            store,
            config,
            state,
            layout_ready: false,
            passes: 0,
            content_follow_up: 0,
            full_listing_due: true,
            own_conflict: None,
            deletions_confirmed: false,
            manifest_uploaded_at: None,
            take_over_pending: false,
            heartbeat_at: None,
            election: relay::Election::default(),
            removed_here_pending: BTreeSet::new(),
            importers: BTreeMap::new(),
        }
    }

    /// Start with the own files on the drive replaced by this device's,
    /// whatever version they are in: the device just switched channel, so
    /// its log started over, and the copies on the drive are its earlier
    /// ones (written by itself or relayed from iCloud).
    pub fn take_over_on_first_pass(&mut self) {
        self.take_over_pending = true;
    }

    /// Relay mode: say who relays, with the ids of the devices that have a
    /// heartbeat in the iCloud folder, and write this device's heartbeat when
    /// due or when its role changed.
    fn relay_role(&mut self, relay: &RelayConfig, now_ms: i64) -> (RelayRole, BTreeSet<String>) {
        let mut me = RelayCandidate {
            device_uuid: self.config.device_uuid.to_string(),
            name: relay.name.clone(),
            platform: relay.platform.clone(),
            last_seen: now_ms,
            active: false,
        };
        let candidates = relay::read_candidates(&self.config.data_dir);
        let mut with_heartbeat: BTreeSet<String> =
            candidates.iter().map(|c| c.device_uuid.clone()).collect();
        with_heartbeat.remove(&me.device_uuid);
        let winner = self.election.decide(&candidates, &me, now_ms);
        me.active = winner.device_uuid == me.device_uuid;
        let due = self.heartbeat_at.is_none_or(|(at, active)| {
            active != me.active || now_ms - at >= relay::RELAY_HEARTBEAT_MS
        });
        if due {
            match relay::write_heartbeat(&self.config.data_dir, &me) {
                Ok(()) => self.heartbeat_at = Some((now_ms, me.active)),
                Err(e) => log::warn!("[sync/remote] could not write the relay heartbeat: {e}"),
            }
        }
        let role = if me.active {
            RelayRole::Active
        } else {
            RelayRole::Standby {
                device_uuid: winner.device_uuid,
                name: winner.name,
            }
        };
        (role, with_heartbeat)
    }

    /// Relay mode: the home of each other device with a file in `paths`.
    /// A heartbeat in the iCloud folder means iCloud; otherwise its manifests
    /// say: the one here, and the one on the drive when there is none here or
    /// the drive's changed since they were in step (a device that just joined
    /// iCloud sends its new manifest up before iCloud brings it here). An
    /// imported export (a derived id with no manifest anywhere) lives where
    /// the device that imported it does, named in its snapshot's header. A
    /// device whose home cannot be told (a manifest evicted or unreadable,
    /// none anywhere, or the two disagreeing) is left out, and its files are
    /// left alone this pass.
    async fn homes(
        &mut self,
        paths: &BTreeSet<String>,
        with_heartbeat: &BTreeSet<String>,
        local: &BTreeMap<String, (Classified, LocalStamp)>,
        evicted: &BTreeSet<String>,
        remote: &BTreeMap<String, (Classified, RemoteEntry)>,
    ) -> RemoteResult<BTreeMap<Uuid, Home>> {
        let peers: BTreeSet<Uuid> = paths
            .iter()
            .filter_map(|rel| match self.config.classify_rel(rel)?.owner {
                Owner::Peer(id) => Some(id),
                _ => None,
            })
            .collect();
        let mut homes = BTreeMap::new();
        for id in peers {
            let home = match self
                .manifest_home(id, with_heartbeat, local, evicted, remote)
                .await?
            {
                ManifestHome::Home(home) => Some(home),
                ManifestHome::Unknown => None,
                ManifestHome::NoManifest => {
                    match self.importer_of(id, local, evicted, remote).await? {
                        // An import this device made is its own file
                        // (`also_owned`); one it no longer claims is left alone.
                        Some(importer) if importer != self.config.device_uuid => {
                            match self
                                .manifest_home(importer, with_heartbeat, local, evicted, remote)
                                .await?
                            {
                                ManifestHome::Home(home) => Some(home),
                                ManifestHome::Unknown | ManifestHome::NoManifest => None,
                            }
                        }
                        _ => None,
                    }
                }
            };
            if let Some(home) = home {
                homes.insert(id, home);
            }
        }
        Ok(homes)
    }

    /// The home of device `id` by its heartbeat or manifests ([`Self::homes`]).
    async fn manifest_home(
        &self,
        id: Uuid,
        with_heartbeat: &BTreeSet<String>,
        local: &BTreeMap<String, (Classified, LocalStamp)>,
        evicted: &BTreeSet<String>,
        remote: &BTreeMap<String, (Classified, RemoteEntry)>,
    ) -> RemoteResult<ManifestHome> {
        if with_heartbeat.contains(&id.to_string()) {
            return Ok(ManifestHome::Home(Home::Icloud));
        }
        let manifest = format!("devices/{id}.json");
        if evicted.contains(&manifest) {
            return Ok(ManifestHome::Unknown);
        }
        let here = match local.contains_key(&manifest) {
            true => {
                match read_device_file(&self.config.data_dir.join(&manifest), FileKind::Manifest)?
                    .and_then(|(bytes, _)| relay::home_from_manifest(&bytes))
                {
                    Some(home) => Some(home),
                    None => return Ok(ManifestHome::Unknown),
                }
            }
            false => None,
        };
        let drive_changed = remote.get(&manifest).filter(|(_, entry)| {
            here.is_none()
                || self
                    .state
                    .state
                    .synced
                    .get(&manifest)
                    .map(|s| s.remote.as_str())
                    != Some(entry.fingerprint().as_str())
        });
        let there = match drive_changed {
            Some((_, entry)) => {
                let mut sink = MemorySink::default();
                let fingerprint = entry.fingerprint();
                match self
                    .store
                    .get(
                        &manifest,
                        0,
                        Some(&fingerprint),
                        FileKind::Manifest.max_bytes(),
                        &mut sink,
                    )
                    .await
                {
                    Ok(_) => match relay::home_from_manifest(&sink.bytes) {
                        Some(home) => Some(home),
                        None => return Ok(ManifestHome::Unknown),
                    },
                    Err(
                        RemoteError::NotFound
                        | RemoteError::Precondition(_)
                        | RemoteError::TooLarge { .. },
                    ) => return Ok(ManifestHome::Unknown),
                    Err(error) => return Err(error),
                }
            }
            None => None,
        };
        Ok(match (here, there) {
            (Some(a), Some(b)) if a != b => ManifestHome::Unknown,
            (Some(home), _) | (None, Some(home)) => ManifestHome::Home(home),
            (None, None) if local.contains_key(&manifest) || remote.contains_key(&manifest) => {
                ManifestHome::Unknown
            }
            (None, None) => ManifestHome::NoManifest,
        })
    }

    /// The device that imported the export published under `id`, from the
    /// header of `logs/<id>.snapshot.json` (`sync::transfer::import`): the
    /// copy here, else the drive's. Read once per version of the file.
    async fn importer_of(
        &mut self,
        id: Uuid,
        local: &BTreeMap<String, (Classified, LocalStamp)>,
        evicted: &BTreeSet<String>,
        remote: &BTreeMap<String, (Classified, RemoteEntry)>,
    ) -> RemoteResult<Option<Uuid>> {
        let rel = format!("logs/{id}.snapshot.json");
        if evicted.contains(&rel) {
            return Ok(None);
        }
        let version = match (local.get(&rel), remote.get(&rel)) {
            (Some((_, stamp)), _) => format!("local:{}:{}", stamp.size, stamp.mtime_ns),
            (None, Some((_, entry))) => format!("remote:{}", entry.fingerprint()),
            (None, None) => return Ok(None),
        };
        if let Some((seen, importer)) = self.importers.get(&rel) {
            if *seen == version {
                return Ok(*importer);
            }
        }
        let bytes = match (local.contains_key(&rel), remote.get(&rel)) {
            (true, _) => read_device_file(&self.config.data_dir.join(&rel), FileKind::Snapshot)?
                .map(|(bytes, _)| bytes),
            (false, Some((_, entry))) => {
                let mut sink = MemorySink::default();
                let fingerprint = entry.fingerprint();
                match self
                    .store
                    .get(
                        &rel,
                        0,
                        Some(&fingerprint),
                        FileKind::Snapshot.max_bytes(),
                        &mut sink,
                    )
                    .await
                {
                    Ok(_) => Some(sink.bytes),
                    // Changed or gone since the listing: asked again next pass.
                    Err(RemoteError::NotFound | RemoteError::Precondition(_)) => return Ok(None),
                    Err(RemoteError::TooLarge { .. }) => None,
                    Err(error) => return Err(error),
                }
            }
            (false, None) => None,
        };
        let importer = bytes.as_deref().and_then(relay::importer_from_snapshot);
        self.importers.insert(rel, (version, importer));
        Ok(importer)
    }

    pub fn config(&self) -> &TransferConfig {
        &self.config
    }

    /// List the content folders on the next pass too ("sync now").
    pub fn list_everything_next_pass(&mut self) {
        self.full_listing_due = true;
    }

    /// Returns whether books were held back until now (back on Wi-Fi).
    pub fn set_upload_books(&mut self, allowed: bool) -> bool {
        // Back on Wi-Fi: the books that waited are found by a full listing.
        let resumed = allowed && !self.config.upload_books;
        if resumed {
            self.full_listing_due = true;
        }
        self.config.upload_books = allowed;
        self.books_up
            .store(allowed, std::sync::atomic::Ordering::SeqCst);
        resumed
    }

    /// The switch [`Self::set_upload_books`] turns, for a caller that must
    /// reach it while a pass runs (the runner's handle).
    pub fn books_up_switch(&self) -> Arc<std::sync::atomic::AtomicBool> {
        self.books_up.clone()
    }

    /// The user chose this device's copy over what is on the drive: forget
    /// what was last uploaded so the next pass overwrites the remote copies.
    pub fn take_over_own_files(&mut self) -> std::io::Result<()> {
        let config = &self.config;
        self.state.state.synced.retain(|rel, _| {
            !matches!(
                config.classify_rel(rel),
                Some(Classified {
                    owner: Owner::Me,
                    ..
                })
            )
        });
        self.state.state.failed.retain(|rel, _| {
            !matches!(
                config.classify_rel(rel),
                Some(Classified {
                    owner: Owner::Me,
                    ..
                })
            )
        });
        self.own_conflict = None;
        // Without a record the next pass would only verify; a take-over
        // means overwrite.
        self.take_over_pending = true;
        self.state.save()
    }

    /// Ask for `rel` to be removed from the drive on the next pass. For the
    /// engine's own deletions (a removed book's files, this device's manifest
    /// when sync is turned off) and package 12's cleared imports. Another
    /// device's log, snapshot or manifest is refused.
    pub fn queue_remote_delete(&mut self, rel: &str) -> RemoteResult<()> {
        match self.config.classify_rel(rel) {
            Some(Classified {
                owner: Owner::Peer(_),
                ..
            })
            | None => Err(RemoteError::Config(format!(
                "not deletable from this device: {rel}"
            ))),
            Some(_) => {
                self.state.state.pending_deletes.insert(rel.to_string());
                self.state.save()?;
                Ok(())
            }
        }
    }

    /// "Remove device", the one way another device's files leave the drive
    /// from here. Only the settings command calls it, never a pass. First
    /// brings that device's current log, snapshot and manifest down (so its
    /// events can reach this library and travel on in this device's
    /// snapshot); if any of them cannot be read, nothing is deleted. Then
    /// deletes them from the drive, each only if still unchanged: a device
    /// that wrote meanwhile is still in use, and the removal stops with
    /// [`RemoteError::Precondition`].
    ///
    /// A file over its read cap can never be read; with
    /// `delete_unreadable` (the user confirmed after being told its content
    /// cannot reach this library) it is deleted anyway. Without it the
    /// removal stops with [`RemoteError::PeerNotRead`].
    ///
    /// The caller runs an engine tick between this and `peers::delete_peer`
    /// (the local copies), so the content is in the library first.
    pub async fn remove_peer_remote(
        &mut self,
        device: &Uuid,
        delete_unreadable: bool,
    ) -> RemoteResult<()> {
        let rels = [
            format!("logs/{device}.jsonl"),
            format!("logs/{device}.snapshot.json"),
            format!("devices/{device}.json"),
        ];
        // Not this device, nor an id it writes for (package 12 imports).
        if !matches!(
            self.config.classify_rel(&rels[0]),
            Some(Classified {
                owner: Owner::Peer(_),
                ..
            })
        ) {
            return Err(RemoteError::Config("not another device".into()));
        }
        let mut read = Vec::new();
        for rel in &rels {
            let Some(entry) = self.store.stat(rel).await? else {
                continue;
            };
            let fingerprint = entry.fingerprint();
            let path = self.config.data_dir.join(rel);
            let in_step = self.state.state.synced.get(rel).is_some_and(|s| {
                s.remote == fingerprint && LocalStamp::of(&path).ok() == Some(s.local)
            });
            if !in_step {
                let class = self.config.classify_rel(rel).expect("peer path");
                let mut report = PassReport::default();
                let item = Planned {
                    rel: rel.clone(),
                    class,
                    local: None,
                    remote: Some(entry),
                    action: Action::Download,
                };
                self.download(&item, &mut report).await?;
                let read_now = self.state.state.synced.get(rel).map(|s| s.remote.as_str())
                    == Some(fingerprint.as_str());
                let over_cap = self.state.state.refused.get(rel) == Some(&fingerprint);
                if !read_now && !(over_cap && delete_unreadable) {
                    return Err(RemoteError::PeerNotRead(rel.clone()));
                }
            }
            read.push((rel.clone(), fingerprint));
        }
        for (rel, fingerprint) in read {
            self.store
                .delete(&rel, Expect::Fingerprint(fingerprint))
                .await?;
            self.state.state.synced.remove(&rel);
            self.state.save()?;
        }
        Ok(())
    }

    /// The caller removed a local copy listed in
    /// [`PassReport::removed_on_drive`]: drop its record.
    pub fn forget_removed(&mut self, rel: &str) -> std::io::Result<()> {
        self.forget(rel)
    }

    /// The user confirmed the queued deletions that were held back.
    pub fn confirm_deletions(&mut self) {
        self.deletions_confirmed = true;
    }

    /// A file marked "cannot sync" is tried again (the user pressed retry).
    pub fn retry_failed(&mut self) -> std::io::Result<()> {
        self.state.state.failed.clear();
        self.state.save()
    }

    async fn ensure_layout(&mut self) -> RemoteResult<()> {
        if self.layout_ready {
            return Ok(());
        }
        self.store.ensure_dir("").await?;
        for dir in SYNC_DIRS {
            self.store.ensure_dir(dir).await?;
        }
        self.layout_ready = true;
        Ok(())
    }

    fn local_content_changed(&self, local: &BTreeMap<String, (Classified, LocalStamp)>) -> bool {
        let in_content = |rel: &str| {
            CONTENT_DIRS
                .iter()
                .any(|dir| rel.starts_with(&format!("{dir}/")))
        };
        let synced: BTreeSet<&String> = self
            .state
            .state
            .synced
            .keys()
            .filter(|rel| in_content(rel))
            .collect();
        let here: BTreeSet<&String> = local.keys().filter(|rel| in_content(rel)).collect();
        // Removed here (iCloud removing a book on a relay) counts too, until
        // it is reported.
        synced
            .iter()
            .any(|rel| !here.contains(rel) && !self.removed_here_pending.contains(*rel))
            || here.iter().any(|rel| {
                !synced.contains(rel) || {
                    let (_, stamp) = &local[*rel];
                    self.state.state.synced.get(*rel).map(|s| &s.local) != Some(stamp)
                }
            })
    }

    async fn list_into(
        &self,
        dir: &'static str,
        remote: &mut BTreeMap<String, (Classified, RemoteEntry)>,
        missing: &mut Vec<&'static str>,
        leftovers: &mut Vec<String>,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        report.listed_dirs.push(dir);
        match self.store.list(dir).await? {
            Some(entries) => {
                for entry in entries {
                    if self.store.is_own_leftover(&entry.name) {
                        leftovers.push(format!("{dir}/{}", entry.name));
                    } else if let Some(class) = self.config.classify(dir, &entry.name) {
                        remote.insert(format!("{dir}/{}", entry.name), (class, entry));
                    }
                }
            }
            None => missing.push(dir),
        }
        Ok(())
    }

    /// Bring both sides into step once. Progress is recorded after every
    /// file, so an error part way loses nothing already done. Only a
    /// connection or account failure ends the pass early; the caller retries
    /// later.
    pub async fn run_pass(&mut self) -> RemoteResult<PassReport> {
        let mut report = PassReport::default();
        self.config.upload_books = self.books_up.load(std::sync::atomic::Ordering::SeqCst);
        // Standby, right after joining iCloud: only this device's own files,
        // put over its drive copies (written while it was on the drive
        // alone), so that the relay finds the two in step.
        let mut own_only = false;
        let mut with_heartbeat = BTreeSet::new();
        if let Some(relay) = self.config.relay.clone() {
            let (role, heartbeats) = self.relay_role(&relay, chrono::Utc::now().timestamp_millis());
            let standby = role != RelayRole::Active;
            report.relay = Some(role);
            with_heartbeat = heartbeats;
            if standby && !self.take_over_pending {
                // The relay carries this device's files with everyone
                // else's: they are in the iCloud folder it reads.
                return Ok(report);
            }
            own_only = standby;
        }
        self.ensure_layout().await?;
        let (local_all, unknown) = scan_local(&self.config, &self.state.state.partial)?;

        let mut remote: BTreeMap<String, (Classified, RemoteEntry)> = BTreeMap::new();
        // Folders that are gone on the drive. Their record is dropped and the
        // folder refilled from this device.
        let mut missing: Vec<&'static str> = Vec::new();
        let mut leftovers: Vec<String> = Vec::new();

        // Device files first; whether any of them moved decides whether the
        // content folders are worth listing this pass.
        for dir in ["logs", "devices"] {
            self.list_into(dir, &mut remote, &mut missing, &mut leftovers, &mut report)
                .await?;
        }
        let devices_moved = remote.iter().any(|(rel, (_, entry))| {
            self.state.state.synced.get(rel).map(|s| s.remote.as_str())
                != Some(entry.fingerprint().as_str())
        });
        let list_content = self.full_listing_due
            || devices_moved
            || !missing.is_empty()
            || self.content_follow_up > 0
            || !self.state.state.partial.is_empty()
            || !self.state.state.pending_deletes.is_empty()
            || self.passes.is_multiple_of(CONTENT_RELIST_EVERY_PASSES)
            || self.local_content_changed(&local_all);
        self.passes += 1;
        self.content_follow_up = self.content_follow_up.saturating_sub(1);
        // Stays set unless this pass gets to the end.
        self.full_listing_due = true;
        if list_content {
            for dir in CONTENT_DIRS {
                self.list_into(dir, &mut remote, &mut missing, &mut leftovers, &mut report)
                    .await?;
            }
        }
        if !missing.is_empty() {
            log::warn!("[sync/remote] remote folders missing, refilling them: {missing:?}");
            self.state.state.synced.retain(|rel, _| {
                !missing
                    .iter()
                    .any(|dir| rel.starts_with(&format!("{dir}/")))
            });
            self.state.save()?;
            self.layout_ready = false;
            self.ensure_layout().await?;
        }

        let listed: Vec<&'static str> = report.listed_dirs.clone();
        let under_listed = |rel: &str| listed.iter().any(|dir| rel.starts_with(&format!("{dir}/")));
        let mut paths: BTreeSet<String> = BTreeSet::new();
        paths.extend(remote.keys().cloned());
        paths.extend(local_all.keys().filter(|rel| under_listed(rel)).cloned());
        paths.extend(
            self.state
                .state
                .synced
                .keys()
                .filter(|rel| under_listed(rel))
                .cloned(),
        );

        let relaying = self.config.relay.is_some() && !own_only;
        let homes = if relaying {
            self.homes(&paths, &with_heartbeat, &local_all, &unknown, &remote)
                .await?
        } else {
            BTreeMap::new()
        };
        let mut plan = Vec::new();
        for rel in paths {
            let Some(class) = self.config.classify_rel(&rel) else {
                continue;
            };
            if own_only && class.owner != Owner::Me {
                continue;
            }
            if unknown.contains(&rel) {
                // Evicted by iCloud: neither missing nor readable. Ask for it
                // and look again next pass.
                crate::platform::icloud::trigger_download_file(&self.config.data_dir.join(&rel));
                continue;
            }
            let local = local_all.get(&rel).map(|(_, stamp)| *stamp);
            let remote_entry = remote.get(&rel).map(|(_, entry)| entry.clone());
            let synced = self.state.state.synced.get(&rel);
            let action = match &class.owner {
                Owner::Me => {
                    let claimed = !rel.contains(&self.config.device_uuid.hyphenated().to_string());
                    self.decide_own(&class, claimed, local, remote_entry.as_ref(), synced)
                }
                Owner::Peer(id) if relaying => homes
                    .get(id)
                    .and_then(|home| decide_relayed(*home, local, remote_entry.as_ref(), synced)),
                Owner::Peer(id) => {
                    let mut action = decide_peer(local, remote_entry.as_ref(), synced);
                    if class.kind == FileKind::Snapshot
                        && local.is_some()
                        && matches!(action, Some(PeerAction::Download))
                        && self
                            .config
                            .also_owned
                            .as_ref()
                            .is_some_and(AlsoOwned::uncertain)
                    {
                        // Maybe this device's own import, newer than the
                        // drive's copy: leave it until ownership is known.
                        action = None;
                    }
                    if class.kind == FileKind::Manifest
                        && matches!(action, Some(PeerAction::Forget))
                    {
                        // Removed from the drive ("remove device" elsewhere).
                        report.peers_gone.push(*id);
                    }
                    action.map(Action::from)
                }
                Owner::Shared => {
                    let removed_here = relaying
                        && local.is_none()
                        && matches!((&remote_entry, synced), (Some(r), Some(s)) if r.fingerprint() == s.remote);
                    if removed_here {
                        // Gone from the iCloud folder (a book removed on
                        // another Apple device): not fetched back.
                        self.removed_here_pending.insert(rel.clone());
                        None
                    } else {
                        self.removed_here_pending.remove(&rel);
                        decide_shared(&class, local, remote_entry.as_ref(), synced, &self.config)
                    }
                }
            };
            if class.kind.is_book_blob()
                && local.is_none()
                && remote_entry.is_some()
                && action.is_none()
            {
                report.remote_only_books += 1;
            }
            if class.owner == Owner::Shared
                && local.is_some()
                && remote_entry.is_none()
                && synced.is_some()
                && action.is_none()
            {
                report.removed_on_drive.push(rel.clone());
            }
            if let Some(action) = action {
                plan.push(Planned {
                    rel,
                    class,
                    local,
                    remote: remote_entry,
                    action,
                });
            }
        }

        if relaying {
            // Reported until the caller queues them (once the library no
            // longer uses the file), they come back, or they leave the drive.
            let state = &self.state.state;
            self.removed_here_pending.retain(|rel| {
                !local_all.contains_key(rel)
                    && !state.pending_deletes.contains(rel)
                    && state.synced.contains_key(rel)
            });
            report.removed_here = self.removed_here_pending.iter().cloned().collect();
        }

        // Queued deletions, checked against the brake before anything runs.
        let deletions: Vec<Planned> = self
            .state
            .state
            .pending_deletes
            .iter()
            .filter(|rel| under_listed(rel) && !own_only)
            .filter_map(|rel| {
                let class = self.config.classify_rel(rel)?;
                matches!(class.owner, Owner::Me | Owner::Shared).then(|| Planned {
                    rel: rel.clone(),
                    class,
                    local: None,
                    remote: remote.get(rel).map(|(_, e)| e.clone()),
                    action: Action::DeleteRemote,
                })
            })
            .collect();
        let on_drive = remote.len();
        let too_many = deletions.len() > MAX_DELETES_WITHOUT_CONFIRMATION
            || (on_drive >= DELETE_SHARE_MIN_FILES
                && deletions.len() * 100 > on_drive * MAX_DELETE_SHARE_PERCENT);
        // Queued paths are never fetched back or re-sent, held or not.
        let queued = self.state.state.pending_deletes.clone();
        plan.retain(|item| !queued.contains(&item.rel));
        if too_many && !self.deletions_confirmed {
            // Only the deletions wait; everything else syncs as usual.
            log::warn!(
                "[sync/remote] {} remote deletions held for confirmation",
                deletions.len()
            );
            report.held_deletions = deletions.iter().map(|d| d.rel.clone()).collect();
        } else {
            plan.extend(deletions);
        }
        plan.sort_by(|a, b| a.order().cmp(&b.order()).then_with(|| a.rel.cmp(&b.rel)));

        let now_ms = chrono::Utc::now().timestamp_millis();
        for item in plan {
            let rel = item.rel.clone();
            let version = item.version();
            if let Some(failure) = self.state.state.failed.get(&rel) {
                if failure.version == version && (failure.permanent || failure.retry_at_ms > now_ms)
                {
                    report.failed.push((rel, failure.code.clone()));
                    continue;
                }
            }
            let is_book = item.class.kind.is_book_blob();
            let uploading = matches!(item.action, Action::Upload(_) | Action::VerifyOwn(_));
            match self.execute(item, &mut report).await {
                Ok(()) => {
                    if self.state.state.failed.remove(&rel).is_some() {
                        self.state.save()?;
                    }
                }
                Err(error)
                    if error.stops_the_pass() && !matches!(error, RemoteError::Offline(_)) =>
                {
                    return Err(error)
                }
                Err(error) if error.stops_the_pass() && !(is_book && uploading) => {
                    return Err(error)
                }
                Err(error) => {
                    let stop = error.stops_the_pass();
                    log::warn!(
                        "[sync/remote] {rel} failed ({}), skipped for now",
                        error.code()
                    );
                    let attempts = self
                        .state
                        .state
                        .failed
                        .get(&rel)
                        .filter(|f| f.version == version)
                        .map_or(0, |f| f.attempts)
                        + 1;
                    let wait = if self.state.state.partial.contains_key(&rel) {
                        // Part of it is kept: continue on the next pass.
                        Duration::ZERO
                    } else {
                        let first = if error.is_refusal() {
                            FILE_REFUSAL_RETRY_FIRST
                        } else {
                            FILE_RETRY_FIRST
                        };
                        first
                            .saturating_mul(1 << (attempts - 1).min(16))
                            .min(FILE_RETRY_MAX)
                    };
                    self.state.state.failed.insert(
                        rel.clone(),
                        Failure {
                            version,
                            code: error.code().to_string(),
                            attempts,
                            retry_at_ms: now_ms + wait.as_millis() as i64,
                            permanent: error.is_permanent(),
                        },
                    );
                    self.state.save()?;
                    if stop {
                        // A book upload that timed out (reported as
                        // offline): backed off on its own so that it cannot
                        // keep every later pass busy, and the pass stops as
                        // for any connection failure.
                        return Err(error);
                    }
                    report.failed.push((rel, error.code().to_string()));
                }
            }
        }
        self.deletions_confirmed = false;

        for leftover in leftovers {
            // Best effort: a temporary upload of ours from a pass that was
            // cut off. Nothing else of this device's can be in flight now.
            let _ = self.store.delete(&leftover, Expect::Any).await;
        }
        if let Some(path) = &self.own_conflict {
            report.own_conflict = Some(path.clone());
        }
        self.full_listing_due = false;
        self.take_over_pending = false;
        Ok(report)
    }

    /// The decision for one of this device's own files.
    /// `claimed`: a file [`TransferConfig::also_owned`] gives this device
    /// (an import snapshot), not one named after its own id.
    fn decide_own(
        &self,
        class: &Classified,
        claimed: bool,
        local: Option<LocalStamp>,
        remote: Option<&RemoteEntry>,
        synced: Option<&Synced>,
    ) -> Option<Action> {
        let Some(local) = local else {
            // Missing here is never a reason to delete there (deletions come
            // from the queue). The local folder was wiped or replaced: bring
            // this device's own copy back down, so its history is not lost.
            return match remote {
                Some(_) => Some(Action::Download),
                None => synced.is_some().then_some(Action::Forget),
            };
        };
        match (remote, synced) {
            (None, _) => Some(Action::Upload(Expect::Absent)),
            (Some(r), Some(s)) if r.fingerprint() == s.remote => {
                if local == s.local {
                    return None;
                }
                if class.kind == FileKind::Log
                    && !self.own_snapshot_changed()
                    && !self.own_log_only_grew(s)
                {
                    // Without a compaction (which writes a new snapshot
                    // first) a log only grows. Anything else: the local
                    // folder was reset and the engine started over. Do not
                    // replace the history on the drive with it unchecked.
                    return Some(Action::VerifyOwn(s.remote.clone()));
                }
                if class.kind == FileKind::Manifest
                    && self
                        .manifest_uploaded_at
                        .is_some_and(|at| at.elapsed() < MANIFEST_MIN_INTERVAL)
                {
                    return None;
                }
                Some(Action::Upload(Expect::Fingerprint(s.remote.clone())))
            }
            // Changed on the drive since our upload, or there with no record
            // of our writing it.
            (Some(r), _) if self.take_over_pending => {
                Some(Action::Upload(Expect::Fingerprint(r.fingerprint())))
            }
            // A claimed file's derived id is (this device, source device):
            // no other install writes it, so a copy there this device has no
            // record of is its own from an earlier session (left by a
            // sign-out that could not delete it). Replace it; holding back
            // every own upload over it would stop sync for nothing. One that
            // changed since this device's recorded upload still stops it.
            (Some(r), None) if claimed => {
                Some(Action::Upload(Expect::Fingerprint(r.fingerprint())))
            }
            (Some(r), _) => Some(Action::VerifyOwn(r.fingerprint())),
        }
    }

    /// Fetch one book file (or any other shared file) now, whatever the
    /// eager-download setting. Returns `false` when the drive does not have
    /// it.
    pub async fn fetch(&mut self, rel: &str) -> RemoteResult<bool> {
        let class = self
            .config
            .classify_rel(rel)
            .filter(|class| class.owner != Owner::Me)
            .ok_or_else(|| RemoteError::Config(format!("not a sync path: {rel}")))?;
        // Being deleted (the book was removed here): not brought back.
        if self.state.state.pending_deletes.contains(rel) {
            return Ok(false);
        }
        let Some(entry) = self.store.stat(rel).await? else {
            return Ok(false);
        };
        let mut report = PassReport::default();
        let local = LocalStamp::of(&self.config.data_dir.join(rel)).ok();
        self.execute(
            Planned {
                rel: rel.to_string(),
                class,
                local,
                remote: Some(entry),
                action: Action::Download,
            },
            &mut report,
        )
        .await?;
        Ok(report.downloaded.iter().any(|path| path == rel))
    }

    fn record(&mut self, rel: &str, remote: String, local: LocalStamp) -> std::io::Result<()> {
        self.state.state.synced.insert(
            rel.to_string(),
            Synced {
                remote,
                local,
                sent_sha256: None,
            },
        );
        self.state.save()
    }

    fn forget(&mut self, rel: &str) -> std::io::Result<()> {
        if self.state.state.synced.remove(rel).is_some() {
            self.state.save()?;
        }
        Ok(())
    }

    async fn execute(&mut self, item: Planned, report: &mut PassReport) -> RemoteResult<()> {
        let rel = item.rel.as_str();
        let own_file = item.class.owner == Owner::Me;
        if own_file && self.own_conflict.is_some() && !matches!(item.action, Action::Forget) {
            return Ok(());
        }
        if self.config.relay.is_some()
            && matches!(
                item.action,
                Action::Upload(_)
                    | Action::VerifyOwn(_)
                    | Action::RelayUp
                    | Action::RelayCompare(_)
            )
            && item.local.is_some()
        {
            let path = self.config.data_dir.join(rel);
            if crate::platform::icloud::file_readability(&path)
                != crate::platform::icloud::FileAvailability::Available
            {
                // Reading a file iCloud has not downloaded blocks until it
                // has; ask for it and send it on a later pass.
                crate::platform::icloud::trigger_download_file(&path);
                return Ok(());
            }
        }
        match &item.action {
            Action::Forget => self.forget(rel)?,
            Action::RelayUp => self.relay_up(&item, report).await?,
            Action::RelayCompare(home) => self.relay_compare(&item, *home, report).await?,
            Action::Adopt => {
                let (Some(remote), Some(local)) = (&item.remote, item.local) else {
                    return Ok(());
                };
                self.record(rel, remote.fingerprint(), local)?;
            }
            Action::DeleteRemote => {
                let expect = match self.state.state.synced.get(rel) {
                    Some(s) => Expect::Fingerprint(s.remote.clone()),
                    None => Expect::Any,
                };
                match self.store.delete(rel, expect).await {
                    Ok(()) => {
                        report.deleted_remote.push(item.rel.clone());
                        self.state.state.pending_deletes.remove(rel);
                        // A shared file whose untouched copy is still here
                        // (an on-demand book that landed after the book was
                        // deleted): keep the record, so the next pass reads
                        // it as "removed on the drive, unchanged here" and
                        // does not send it up again.
                        let untouched_here = !own_file
                            && self.state.state.synced.get(rel).is_some_and(|s| {
                                LocalStamp::of(&self.config.data_dir.join(rel))
                                    .is_ok_and(|l| l == s.local)
                            });
                        if !untouched_here {
                            self.state.state.synced.remove(rel);
                        }
                        self.state.save()?;
                    }
                    Err(RemoteError::Precondition(_)) if own_file => {
                        self.own_conflict = Some(item.rel.clone());
                    }
                    // Changed on the drive since: whoever changed it wants it
                    // kept. Drop the request.
                    Err(RemoteError::Precondition(_)) => {
                        self.state.state.pending_deletes.remove(rel);
                        self.state.save()?;
                    }
                    Err(error) => return Err(error),
                }
            }
            Action::Download => {
                // Structural guard: an own file only comes down to restore a
                // missing local copy, never over one.
                if own_file && self.config.data_dir.join(rel).exists() {
                    return Ok(());
                }
                self.download(&item, report).await?
            }
            // A book planned for upload waits when the connection became
            // metered since the pass planned it.
            Action::Upload(_)
                if item.class.kind.is_book_blob()
                    && !self.books_up.load(std::sync::atomic::Ordering::SeqCst) => {}
            Action::Upload(expect) => self.upload(&item, expect.clone(), true, report).await?,
            Action::VerifyOwn(fingerprint) => {
                if self.remote_is_own_earlier_upload(&item).await? {
                    self.upload(
                        &item,
                        Expect::Fingerprint(fingerprint.clone()),
                        false,
                        report,
                    )
                    .await?;
                } else {
                    log::warn!("[sync/remote] {rel} was changed on the drive by another install; own uploads paused");
                    self.own_conflict = Some(item.rel.clone());
                }
            }
        }
        Ok(())
    }

    /// Relay mode: another device's file that is only in the iCloud folder
    /// goes up, if it has an event (or a `last_seen`) to order it by.
    async fn relay_up(&mut self, item: &Planned, report: &mut PassReport) -> RemoteResult<()> {
        let path = self.config.data_dir.join(&item.rel);
        let (bytes, stamp) = match read_device_file(&path, item.class.kind)? {
            Some(read) => read,
            None => return Ok(()),
        };
        if relay::progress(item.class.kind, &bytes).is_none() {
            report.relay_skipped.push(item.rel.clone());
            return Ok(());
        }
        self.relay_put(item, bytes, stamp, Expect::Absent, report)
            .await
    }

    /// Relay mode: another device's file changed on either side, or is only
    /// on the drive. The copy from the owner's home replaces the other if it
    /// has got further; nothing is ever carried into the home channel.
    async fn relay_compare(
        &mut self,
        item: &Planned,
        home: Home,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        let rel = item.rel.as_str();
        let Some(remote) = &item.remote else {
            return Ok(());
        };
        let path = self.config.data_dir.join(rel);
        let here = read_device_file(&path, item.class.kind)?;
        if here.is_none()
            && (home == Home::Icloud || crate::platform::icloud::exists_or_placeholder(&path))
        {
            return Ok(());
        }
        let fingerprint = remote.fingerprint();
        let cap = item.class.kind.max_bytes();
        if remote.size > cap {
            return self
                .refuse(rel, &fingerprint, remote.size, report)
                .map_err(Into::into);
        }
        let mut there = MemorySink::default();
        match self
            .store
            .get(rel, 0, Some(&fingerprint), cap, &mut there)
            .await
        {
            Ok(_) => {}
            // Gone or replaced since the listing: the next pass looks again.
            Err(RemoteError::NotFound) | Err(RemoteError::Precondition(_)) => return Ok(()),
            Err(RemoteError::TooLarge { size, .. }) => {
                return self
                    .refuse(rel, &fingerprint, size, report)
                    .map_err(Into::into);
            }
            Err(error) => return Err(error),
        }
        let kind = item.class.kind;
        let there_progress = relay::progress(kind, &there.bytes);
        let Some((here, stamp)) = here else {
            // Only on the drive, at home there: bring it into iCloud.
            if there_progress.is_none() {
                report.relay_skipped.push(item.rel.clone());
                return Ok(());
            }
            return self.relay_down(item, &path, None, &there.bytes, fingerprint, report);
        };
        match (
            home,
            relay::newer(
                relay::progress(kind, &here).as_deref(),
                there_progress.as_deref(),
            ),
        ) {
            (_, Newer::Unknown) => {
                report.relay_skipped.push(item.rel.clone());
                Ok(())
            }
            (Home::Icloud, Newer::Here) => {
                self.relay_put(item, here, stamp, Expect::Fingerprint(fingerprint), report)
                    .await
            }
            (Home::Drive, Newer::There) => {
                self.relay_down(item, &path, Some(stamp), &there.bytes, fingerprint, report)
            }
            // In step; or the copy from home has not got as far yet (iCloud
            // has not brought this device the owner's latest), and is carried
            // once it has.
            _ => {
                self.record(rel, fingerprint, stamp)?;
                Ok(())
            }
        }
    }

    /// Write a drive device's file into the iCloud folder, unless iCloud
    /// changed it since it was read (`stamp`; `None`: it was not there).
    fn relay_down(
        &mut self,
        item: &Planned,
        path: &Path,
        stamp: Option<LocalStamp>,
        bytes: &[u8],
        fingerprint: String,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        let now = match LocalStamp::of(path) {
            Ok(now) => Some(now),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        // A log's stamp counts its whole lines only, so the time tells.
        let unchanged = match (stamp, now) {
            (None, None) => !crate::platform::icloud::exists_or_placeholder(path),
            (Some(read), Some(now)) => read.mtime_ns == now.mtime_ns && now.size >= read.size,
            _ => false,
        };
        if !unchanged {
            return Ok(());
        }
        crate::platform::icloud::replace_coordinated(path, bytes)?;
        self.record(&item.rel, fingerprint, LocalStamp::of(path)?)?;
        report.downloaded.push(item.rel.clone());
        report.bytes_down += bytes.len() as u64;
        self.content_follow_up = CONTENT_FOLLOW_UP_PASSES;
        Ok(())
    }

    /// Put another device's file on the drive. Relay mode only; the plain
    /// transfer never sends another device's file ([`Self::upload`]).
    async fn relay_put(
        &mut self,
        item: &Planned,
        bytes: Vec<u8>,
        stamp: LocalStamp,
        expect: Expect,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        if self.config.relay.is_none() || !matches!(item.class.owner, Owner::Peer(_)) {
            return Ok(());
        }
        let len = bytes.len() as u64;
        let cap = item.class.kind.max_bytes().min(MAX_UPLOAD_BYTES);
        if len > cap {
            report.refused.push((item.rel.clone(), len));
            return Err(RemoteError::TooLarge { size: len, cap });
        }
        match self
            .store
            .put(&item.rel, UploadBody::Bytes(bytes), expect)
            .await
        {
            Ok(entry) => {
                // The size recorded is what was read, so a file that grew
                // while it was sent goes up again on the next pass.
                self.state.state.synced.insert(
                    item.rel.clone(),
                    Synced {
                        remote: entry.fingerprint(),
                        local: stamp,
                        sent_sha256: None,
                    },
                );
                self.state.save()?;
                report.uploaded.push(item.rel.clone());
                report.bytes_up += len;
                Ok(())
            }
            // Changed on the drive since it was read: compared again next pass.
            Err(RemoteError::Precondition(_)) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Whether the remote copy of an own file is something this device
    /// wrote: equal to the local file, or for a log a prefix of it (the log
    /// only grew since).
    async fn remote_is_own_earlier_upload(&self, item: &Planned) -> RemoteResult<bool> {
        let path = self.config.data_dir.join(&item.rel);
        let local = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        let mut sink = MemorySink::default();
        match self
            .store
            .get(&item.rel, 0, None, item.class.kind.max_bytes(), &mut sink)
            .await
        {
            Ok(_) => {}
            Err(RemoteError::NotFound) | Err(RemoteError::TooLarge { .. }) => return Ok(false),
            Err(error) => return Err(error),
        }
        Ok(match item.class.kind {
            FileKind::Log => local.starts_with(&sink.bytes),
            _ => local == sink.bytes,
        })
    }

    /// `may_recheck`: on a refused precondition for an own file, look once
    /// whether the remote copy is our own earlier upload and try again.
    async fn upload(
        &mut self,
        item: &Planned,
        expect: Expect,
        may_recheck: bool,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        // Structural guard: another device's files never go up.
        if matches!(item.class.owner, Owner::Peer(_)) {
            return Ok(());
        }
        let rel = item.rel.as_str();
        let path = self.config.data_dir.join(rel);
        let stamp = match LocalStamp::of(&path) {
            Ok(stamp) => stamp,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if item.class.kind == FileKind::Log && item.class.owner == Owner::Me {
            // A compaction may have rewritten the snapshot after this pass
            // was planned: the log on disk now starts where that snapshot
            // ends, so the snapshot has to be on the drive first.
            if self.own_snapshot_is_behind(rel) {
                return Ok(());
            }
        }
        let mut sent_sha256 = None;
        let (body, recorded) = if item.class.kind.is_device_file() {
            let mut bytes = fs::read(&path)?;
            if item.class.kind == FileKind::Log {
                // The engine may be appending right now: send whole lines
                // only. Recording the shorter size makes the next pass send
                // the rest.
                let whole = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
                bytes.truncate(whole);
                if bytes.is_empty() {
                    return Ok(());
                }
                let lines = bytes.iter().filter(|&&b| b == b'\n').count();
                if lines > MAX_LOG_EVENTS {
                    // Readers skip a log over the event cap whole.
                    report.refused.push((item.rel.clone(), bytes.len() as u64));
                    return Ok(());
                }
                if item.class.owner == Owner::Me {
                    sent_sha256 = Some(sha256_hex(&bytes));
                }
            }
            let recorded = LocalStamp {
                size: bytes.len() as u64,
                mtime_ns: stamp.mtime_ns,
            };
            (UploadBody::Bytes(bytes), recorded)
        } else {
            (
                UploadBody::File {
                    path: path.clone(),
                    len: stamp.size,
                },
                stamp,
            )
        };
        let cap = item.class.kind.max_bytes().min(MAX_UPLOAD_BYTES);
        if body.len() > cap {
            // Peers would skip it, or the drive would refuse it: do not spend
            // the upload.
            if !report.refused.iter().any(|(path, _)| path == rel) {
                report.refused.push((item.rel.clone(), body.len()));
            }
            return Err(RemoteError::TooLarge {
                size: body.len(),
                cap,
            });
        }
        let len = body.len();
        match self.store.put(rel, body, expect).await {
            Ok(entry) => {
                // The file may have changed while it was read; if so the
                // stamp recorded here is already stale and the next pass
                // uploads again.
                self.state.state.synced.insert(
                    rel.to_string(),
                    Synced {
                        remote: entry.fingerprint(),
                        local: recorded,
                        sent_sha256,
                    },
                );
                self.state.save()?;
                if item.class.kind == FileKind::Manifest {
                    self.manifest_uploaded_at = Some(Instant::now());
                }
                report.uploaded.push(item.rel.clone());
                report.bytes_up += len;
                Ok(())
            }
            Err(RemoteError::Precondition(_)) if item.class.owner == Owner::Me && may_recheck => {
                let fingerprint = self
                    .store
                    .stat(rel)
                    .await?
                    .map(|entry| entry.fingerprint())
                    .unwrap_or_default();
                let verify = Planned {
                    action: Action::VerifyOwn(fingerprint.clone()),
                    ..item.clone()
                };
                if !fingerprint.is_empty() && self.remote_is_own_earlier_upload(&verify).await? {
                    // Our own earlier upload after all; one more try.
                    Box::pin(self.upload(item, Expect::Fingerprint(fingerprint), false, report))
                        .await
                } else {
                    log::warn!("[sync/remote] {rel} was changed on the drive by another install; own uploads paused");
                    self.own_conflict = Some(item.rel.clone());
                    Ok(())
                }
            }
            Err(RemoteError::Precondition(_)) if item.class.owner == Owner::Me => {
                self.own_conflict = Some(item.rel.clone());
                Ok(())
            }
            // Someone else changed a shared file since the listing; the next
            // pass compares again.
            Err(RemoteError::Precondition(_)) => Ok(()),
            Err(RemoteError::TooLarge { .. }) => {
                // The drive refused the size (413).
                report.refused.push((item.rel.clone(), len));
                Err(RemoteError::TooLarge { size: len, cap: 0 })
            }
            Err(error) => Err(error),
        }
    }

    /// Whether the own log on disk still starts with exactly the bytes last
    /// uploaded. Unknown (an older record) counts as yes.
    fn own_log_only_grew(&self, synced: &Synced) -> bool {
        let Some(expected) = &synced.sent_sha256 else {
            return true;
        };
        let path = self
            .config
            .data_dir
            .join(format!("logs/{}.jsonl", self.config.device_uuid));
        let Ok(bytes) = fs::read(path) else {
            return false;
        };
        let Some(prefix) = bytes.get(..synced.local.size as usize) else {
            return false;
        };
        &sha256_hex(prefix) == expected
    }

    fn own_snapshot_changed(&self) -> bool {
        let rel = format!("logs/{}.snapshot.json", self.config.device_uuid);
        match LocalStamp::of(&self.config.data_dir.join(&rel)) {
            Ok(stamp) => self.state.state.synced.get(&rel).map(|s| s.local) != Some(stamp),
            Err(_) => false,
        }
    }

    /// Whether this device's snapshot on disk differs from the one last put
    /// on the drive (so its log must wait).
    fn own_snapshot_is_behind(&self, log_rel: &str) -> bool {
        let Some(snapshot_rel) = log_rel
            .strip_suffix(".jsonl")
            .map(|stem| format!("{stem}.snapshot.json"))
        else {
            return false;
        };
        let Ok(stamp) = LocalStamp::of(&self.config.data_dir.join(&snapshot_rel)) else {
            return false;
        };
        self.state.state.synced.get(&snapshot_rel).map(|s| s.local) != Some(stamp)
    }

    async fn download(&mut self, item: &Planned, report: &mut PassReport) -> RemoteResult<()> {
        let rel = item.rel.as_str();
        let Some(remote) = &item.remote else {
            return Ok(());
        };
        let fingerprint = remote.fingerprint();
        let cap = item.class.kind.max_bytes();
        if remote.size > cap || self.state.state.refused.get(rel) == Some(&fingerprint) {
            self.refuse(rel, &fingerprint, remote.size, report)?;
            return Ok(());
        }
        let dest = self.config.data_dir.join(rel);
        let temp = download_temp(&dest);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let resume_from = match self.state.state.partial.get(rel) {
            Some(kept) if kept == &fingerprint => fs::metadata(&temp).map(|m| m.len()).unwrap_or(0),
            _ => 0,
        };
        if resume_from == 0 {
            let _ = fs::remove_file(&temp);
        }
        let mut sink = FileSink::open(&temp, resume_from > 0)?;
        let result = self
            .store
            .get(rel, resume_from, Some(&fingerprint), cap, &mut sink)
            .await;
        sink.flush()?;
        drop(sink);
        match result {
            Ok(outcome) => {
                let got = fs::metadata(&temp)?.len();
                if self.state.state.partial.remove(rel).is_some() {
                    self.state.save()?;
                }
                if item.class.owner == Owner::Me {
                    // Restoring a missing own file: never over one the
                    // engine wrote meanwhile.
                    if !place_new(&temp, &dest)? {
                        return Ok(());
                    }
                } else {
                    fs::rename(&temp, &dest)?;
                }
                let stamp = LocalStamp::of(&dest)?;
                if got == remote.size || remote.size == 0 {
                    self.record(rel, fingerprint, stamp)?;
                } else {
                    // The file changed between the listing and the read. Keep
                    // what arrived (it is whole: uploads replace atomically)
                    // but do not record it, so the next pass looks again.
                    self.forget(rel)?;
                }
                if outcome.resumed {
                    report.resumed.push(item.rel.clone());
                }
                report.downloaded.push(item.rel.clone());
                report.bytes_down += got - if outcome.resumed { resume_from } else { 0 };
                if matches!(item.class.kind, FileKind::Log | FileKind::Snapshot) {
                    self.content_follow_up = CONTENT_FOLLOW_UP_PASSES;
                }
                Ok(())
            }
            Err(RemoteError::TooLarge { size, .. }) => {
                let _ = fs::remove_file(&temp);
                self.refuse(rel, &fingerprint, size.max(remote.size), report)?;
                Ok(())
            }
            Err(RemoteError::NotFound) => {
                let _ = fs::remove_file(&temp);
                Ok(())
            }
            Err(error) => {
                let kept = fs::metadata(&temp).map(|m| m.len()).unwrap_or(0);
                if error.is_transient() && kept >= RESUME_MIN_BYTES && fingerprint.starts_with("e:")
                {
                    self.state
                        .state
                        .partial
                        .insert(item.rel.clone(), fingerprint);
                } else {
                    let _ = fs::remove_file(&temp);
                    self.state.state.partial.remove(rel);
                }
                self.state.save()?;
                Err(error)
            }
        }
    }

    fn refuse(
        &mut self,
        rel: &str,
        fingerprint: &str,
        size: u64,
        report: &mut PassReport,
    ) -> std::io::Result<()> {
        if self.state.state.refused.get(rel).map(String::as_str) != Some(fingerprint) {
            log::warn!("[sync/remote] not fetching {rel}: {size} bytes is over its limit");
            self.state
                .state
                .refused
                .insert(rel.to_string(), fingerprint.to_string());
            self.state.save()?;
        }
        report.refused.push((rel.to_string(), size));
        Ok(())
    }
}

/// Another device's log, snapshot or manifest: down only. Whatever happened
/// to the local copy (touched, rewritten, deleted), the drive's version is
/// fetched again; whatever happened on the drive (removed), the local copy is
/// left for the engine. There is no upload and no deletion to choose from.
fn decide_peer(
    local: Option<LocalStamp>,
    remote: Option<&RemoteEntry>,
    synced: Option<&Synced>,
) -> Option<PeerAction> {
    match (remote, synced) {
        (None, Some(_)) => Some(PeerAction::Forget),
        (None, None) => None,
        (Some(r), Some(s)) if r.fingerprint() == s.remote && local == Some(s.local) => None,
        (Some(_), _) => Some(PeerAction::Download),
    }
}

/// Relay mode: another device's log, snapshot or manifest, carried away from
/// its owner's `home` and never deleted. A copy only at home is sent to the
/// other side, unless it was in step and so was removed there on purpose (a
/// device removed in the settings, or one that turned sync off); a copy only
/// on the other side is left alone (it waits for the owner, or for iCloud to
/// bring the home copy here). A change on either side is settled by reading
/// both copies ([`Action::RelayCompare`]).
fn decide_relayed(
    home: Home,
    local: Option<LocalStamp>,
    remote: Option<&RemoteEntry>,
    synced: Option<&Synced>,
) -> Option<Action> {
    match (local, remote, synced) {
        (None, None, Some(_)) => Some(Action::Forget),
        (None, None, None) => None,
        (None, Some(r), Some(s)) if r.fingerprint() == s.remote => None,
        (None, Some(_), _) => (home == Home::Drive).then_some(Action::RelayCompare(home)),
        (Some(l), None, Some(s)) if l == s.local => None,
        (Some(_), None, _) => (home == Home::Icloud).then_some(Action::RelayUp),
        (Some(l), Some(r), Some(s)) if l == s.local && r.fingerprint() == s.remote => None,
        (Some(_), Some(_), _) => Some(Action::RelayCompare(home)),
    }
}

/// Read a device file whole, a log up to its last complete line, with the
/// stamp it had when read. `None` when it is gone.
fn read_device_file(path: &Path, kind: FileKind) -> std::io::Result<Option<(Vec<u8>, LocalStamp)>> {
    let stamp = match LocalStamp::of(path) {
        Ok(stamp) => stamp,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if stamp.size > kind.max_bytes() {
        return Ok(None);
    }
    let mut bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if kind == FileKind::Log {
        let whole = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        bytes.truncate(whole);
    }
    let recorded = LocalStamp {
        size: bytes.len() as u64,
        mtime_ns: stamp.mtime_ns,
    };
    Ok(Some((bytes, recorded)))
}

/// Shared content: covers, fonts, books. Three-way, never deleting.
fn decide_shared(
    class: &Classified,
    local: Option<LocalStamp>,
    remote: Option<&RemoteEntry>,
    synced: Option<&Synced>,
    config: &TransferConfig,
) -> Option<Action> {
    let book = class.kind.is_book_blob();
    let may_upload = !book || config.upload_books;
    let may_download = !book || config.download_books;
    let upload = |expect: Expect| may_upload.then_some(Action::Upload(expect));
    match (local, remote, synced) {
        (None, None, Some(_)) => Some(Action::Forget),
        (None, None, None) => None,

        // Only there. Missing here means "fetch", never "delete there". A
        // book fetched earlier and since removed here becomes remote-only.
        (None, Some(_), Some(_)) if book && !config.download_books => Some(Action::Forget),
        (None, Some(_), _) => may_download.then_some(Action::Download),

        // Only here.
        (Some(l), None, Some(s)) => {
            if l == s.local {
                // Removed on the drive and untouched here: the engine is
                // about to delete it (a book removed on another device), so
                // do not put it back. Keep the record; a local change
                // uploads it again.
                None
            } else {
                upload(Expect::Absent)
            }
        }
        (Some(_), None, None) => upload(Expect::Absent),

        // On both sides.
        (Some(l), Some(r), None) => {
            if l.size == r.size {
                Some(Action::Adopt)
            } else {
                Some(Action::Download)
            }
        }
        (Some(l), Some(r), Some(s)) => {
            let remote_changed = r.fingerprint() != s.remote;
            let local_changed = l != s.local;
            if remote_changed {
                Some(Action::Download)
            } else if local_changed {
                upload(Expect::Fingerprint(s.remote.clone()))
            } else {
                None
            }
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

fn download_temp(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download");
    dest.with_file_name(format!(".{name}{DOWNLOAD_SUFFIX}"))
}

/// Every file in the mirrored folders that may travel, by relative path.
/// Removes leftover partial downloads that are no longer being resumed.
/// In relay mode also the paths iCloud has evicted (`.name.icloud`
/// placeholders), which are neither here nor missing.
#[allow(clippy::type_complexity)]
fn scan_local(
    config: &TransferConfig,
    partial: &BTreeMap<String, String>,
) -> std::io::Result<(BTreeMap<String, (Classified, LocalStamp)>, BTreeSet<String>)> {
    let mut out = BTreeMap::new();
    let mut evicted = BTreeSet::new();
    for dir in SYNC_DIRS {
        let entries = match fs::read_dir(config.data_dir.join(dir)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            let meta = match entry.metadata() {
                Ok(meta) if meta.is_file() => meta,
                _ => continue,
            };
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if config.relay.is_some() {
                if let Some(target) = name
                    .strip_prefix('.')
                    .and_then(|rest| rest.strip_suffix(".icloud"))
                {
                    if config.classify(dir, target).is_some() {
                        evicted.insert(format!("{dir}/{target}"));
                    }
                    continue;
                }
            }
            if let Some(target) = name
                .strip_prefix('.')
                .and_then(|rest| rest.strip_suffix(DOWNLOAD_SUFFIX))
            {
                if !partial.contains_key(&format!("{dir}/{target}")) {
                    let _ = fs::remove_file(entry.path());
                }
                continue;
            }
            if let Some(class) = config.classify(dir, &name) {
                out.insert(
                    format!("{dir}/{name}"),
                    (class, LocalStamp::from_meta(&meta)),
                );
            }
        }
    }
    for rel in &evicted {
        out.remove(rel);
    }
    Ok((out, evicted))
}

struct FileSink {
    path: PathBuf,
    file: fs::File,
}

impl FileSink {
    fn open(path: &Path, append: bool) -> std::io::Result<Self> {
        let file = fs::OpenOptions::new()
            .create(true)
            .append(append)
            .write(true)
            .truncate(!append)
            .open(path)?;
        Ok(FileSink {
            path: path.to_path_buf(),
            file,
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

impl ChunkSink for FileSink {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.file.write_all(chunk)
    }

    fn restart(&mut self) -> std::io::Result<()> {
        self.file = fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&self.path)?;
        Ok(())
    }
}

#[derive(Default)]
struct MemorySink {
    bytes: Vec<u8>,
}

impl ChunkSink for MemorySink {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }

    fn restart(&mut self) -> std::io::Result<()> {
        self.bytes.clear();
        Ok(())
    }
}

/// Move `temp` to `dest` only when `dest` does not exist yet; `false` (and
/// `temp` removed) when it does. A hard link fails on an existing name, so
/// where links work there is no window between the check and the move.
/// Android forbids hard links to apps (SELinux `neverallow ... link`) and
/// some file systems have none: there it falls back to check, then rename,
/// whose window is only the engine writing that same own file in between.
pub(crate) fn place_new(temp: &Path, dest: &Path) -> std::io::Result<bool> {
    place_new_with(temp, dest, |from, to| fs::hard_link(from, to))
}

fn place_new_with(
    temp: &Path,
    dest: &Path,
    link: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<bool> {
    match link(temp, dest) {
        Ok(()) => {
            let _ = fs::remove_file(temp);
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(temp);
            Ok(false)
        }
        Err(_) => {
            if dest.exists() {
                let _ = fs::remove_file(temp);
                return Ok(false);
            }
            fs::rename(temp, dest)?;
            Ok(true)
        }
    }
}

#[cfg(test)]
mod place_tests {
    use super::*;

    fn denied(_: &Path, _: &Path) -> std::io::Result<()> {
        Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
    }

    #[test]
    fn places_a_missing_file_with_or_without_hard_links() {
        for with_links in [true, false] {
            let dir = tempfile::TempDir::new().unwrap();
            let (temp, dest) = (dir.path().join("t"), dir.path().join("d"));
            fs::write(&temp, b"restored").unwrap();
            let placed = if with_links {
                place_new(&temp, &dest)
            } else {
                place_new_with(&temp, &dest, denied)
            };
            assert!(placed.unwrap());
            assert_eq!(fs::read(&dest).unwrap(), b"restored");
            assert!(!temp.exists());
        }
    }

    #[test]
    fn never_replaces_a_file_written_meanwhile() {
        for with_links in [true, false] {
            let dir = tempfile::TempDir::new().unwrap();
            let (temp, dest) = (dir.path().join("t"), dir.path().join("d"));
            fs::write(&temp, b"old").unwrap();
            fs::write(&dest, b"new").unwrap();
            let placed = if with_links {
                place_new(&temp, &dest)
            } else {
                place_new_with(&temp, &dest, denied)
            };
            assert!(!placed.unwrap());
            assert_eq!(fs::read(&dest).unwrap(), b"new");
            assert!(!temp.exists());
        }
    }
}
