//! The transfer program: one pass brings the local sync folder and the cloud
//! drive's `Lantern/` folder into step.
//!
//! The sync engine is not touched. A device that syncs through a cloud drive
//! points its `data_dir` at an ordinary local folder laid out exactly like the
//! iCloud one; the engine reads and writes there as it always does, and this
//! program carries files between that folder and the drive. A file it brings
//! down lands by rename, so the engine's watcher sees it and runs a tick.
//!
//! **Rules per file** (see `paths.rs` for who owns what):
//! - This device's own log, snapshot and manifest go up only. Each upload says
//!   which remote version it replaces; if the remote copy changed since the
//!   last pass, another install is writing under this device's id, and own
//!   uploads stop until the user decides ([`Transfer::take_over_own_files`]).
//! - Everything else is compared three ways against the last-synced record
//!   (`state.rs`). A change on one side is copied to the other, deletions
//!   included; a change on both sides is settled for the remote copy.
//! - Book files come down only when asked ([`Transfer::fetch`]) unless the
//!   transfer is set to fetch them eagerly, and go up only while uploading
//!   books is allowed (off on a metered connection, package 10).
//! - A remote file over its size cap is not fetched (the engine would skip it
//!   whole anyway) and is reported once per version.
//!
//! **Order.** Covers and fonts first, then snapshots before logs before
//! manifests, then books, then deletions. Snapshot before log matters: after a
//! compaction the log starts where the new snapshot ends, so a reader holding
//! the new log with the old snapshot would miss the events in between.
//!
//! **Cost.** A quiet pass lists `logs/` and `devices/` only (two requests).
//! The four content folders are listed as well when a device file moved on
//! the drive (and for a few passes after, since a peer's new book or cover may
//! land a little after its log), when local content changed, after a pass that
//! did not finish, on "sync now", and every [`CONTENT_RELIST_EVERY_PASSES`]
//! passes regardless.
//!
//! **A folder gone on the drive** (someone deleted `Lantern/` by hand) is
//! recreated and refilled from this device; it is not mirrored as "delete
//! everything here". Ordinary deletions, file by file, are mirrored.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use uuid::Uuid;

use super::paths::{classify, Classified, FileKind, Owner, SYNC_DIRS};
use super::state::{LocalStamp, StateFile, Synced};
use super::store::{ChunkSink, Expect, RemoteEntry, RemoteError, RemoteResult, RemoteStore, UploadBody};

/// Content folders are listed at least this often even when nothing suggests
/// a change.
pub const CONTENT_RELIST_EVERY_PASSES: u64 = 10;
/// After a peer's log or snapshot came down, content folders are listed for
/// this many more passes.
pub const CONTENT_FOLLOW_UP_PASSES: u32 = 3;
/// A download cut off after at least this many bytes is kept and resumed;
/// smaller ones start over.
pub const RESUME_MIN_BYTES: u64 = 256 * 1024;
/// Suffix of a download in progress. Hidden (leading dot) and with an
/// extension the engine's watcher does not react to.
const DOWNLOAD_SUFFIX: &str = ".lantern-dl";

const CONTENT_DIRS: [&str; 4] = ["covers", "imported-fonts", "books", "sources"];

/// Says whether files named after another device id are written by this
/// device alone, so they follow the own-file rules (up only, stop on a change
/// made elsewhere). Package 12 supplies it: an imported export lives in the
/// sync folder as `logs/<derived id>.snapshot.json`, written only by the
/// device that imported it.
#[derive(Clone)]
pub struct AlsoOwned(pub Arc<dyn Fn(&Uuid) -> bool + Send + Sync>);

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
}

impl TransferConfig {
    /// Classify `dir/name` with this device's ownership rule: its own id plus
    /// whatever [`TransferConfig::also_owned`] claims.
    pub fn classify(&self, dir: &str, name: &str) -> Option<Classified> {
        let mut class = classify(dir, name, &self.device_uuid)?;
        if let (Owner::Peer(id), Some(AlsoOwned(owns))) = (&class.owner, &self.also_owned) {
            if owns(id) {
                class.owner = Owner::Me;
            }
        }
        Some(class)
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
    pub deleted_remote: Vec<String>,
    pub deleted_local: Vec<String>,
    /// Files not transferred for being over their size cap: path and size.
    pub refused: Vec<(String, u64)>,
    /// This device's own file that was changed on the drive by someone else.
    /// While set, own files are not uploaded.
    pub own_conflict: Option<String>,
    /// Book files on the drive that are not on this device (fetched on
    /// demand).
    pub remote_only_books: usize,
    pub bytes_up: u64,
    pub bytes_down: u64,
}

impl PassReport {
    pub fn changed_anything(&self) -> bool {
        !(self.uploaded.is_empty()
            && self.downloaded.is_empty()
            && self.deleted_remote.is_empty()
            && self.deleted_local.is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    Upload(Expect),
    /// This device's own file changed on the drive. Check whether the remote
    /// copy is in fact what this device last uploaded (a crash after the
    /// upload and before the record was saved); upload if so, stop if not.
    VerifyOwn(String),
    Download,
    DeleteRemote(Expect),
    DeleteLocal,
    /// Both sides already agree; just record it.
    Adopt,
    Forget,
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
        let deleting = matches!(self.action, Action::DeleteRemote(_) | Action::DeleteLocal);
        match (self.class.kind, deleting) {
            (FileKind::Cover | FileKind::Font, false) => 0,
            (FileKind::Snapshot, false) => 1,
            (FileKind::Log, false) => 2,
            (FileKind::Manifest, false) => 3,
            (FileKind::Book | FileKind::Source, false) => 4,
            // Same order as `peers::delete_peer`: log, snapshot, manifest.
            (FileKind::Log, true) => 5,
            (FileKind::Snapshot, true) => 6,
            (FileKind::Manifest, true) => 7,
            (_, true) => 8,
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
}

impl<S: RemoteStore> Transfer<S> {
    pub fn new(store: S, config: TransferConfig) -> Self {
        let state = StateFile::load(&config.state_path, &config.account);
        Transfer {
            store,
            config,
            state,
            layout_ready: false,
            passes: 0,
            content_follow_up: 0,
            full_listing_due: true,
            own_conflict: None,
        }
    }

    pub fn config(&self) -> &TransferConfig {
        &self.config
    }

    /// List the content folders on the next pass too ("sync now").
    pub fn list_everything_next_pass(&mut self) {
        self.full_listing_due = true;
    }

    pub fn set_upload_books(&mut self, allowed: bool) {
        self.config.upload_books = allowed;
    }

    /// The user chose this device's copy over what is on the drive: forget
    /// what was last uploaded so the next pass overwrites the remote copies.
    pub fn take_over_own_files(&mut self) -> std::io::Result<()> {
        let config = &self.config;
        self.state.state.synced.retain(|rel, _| {
            let (dir, name) = rel.split_once('/').unwrap_or(("", rel));
            !matches!(config.classify(dir, name), Some(Classified { owner: Owner::Me, .. }))
        });
        self.own_conflict = None;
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
        let in_content = |rel: &str| CONTENT_DIRS.iter().any(|dir| rel.starts_with(&format!("{dir}/")));
        let synced: BTreeSet<&String> = self
            .state
            .state
            .synced
            .keys()
            .filter(|rel| in_content(rel))
            .collect();
        let here: BTreeSet<&String> = local.keys().filter(|rel| in_content(rel)).collect();
        if synced != here {
            // Something new here, or something synced is gone. A remote-only
            // book is in neither set, so it does not count.
            return here.iter().any(|rel| !synced.contains(rel))
                || synced.iter().any(|rel| !here.contains(rel));
        }
        here.iter().any(|rel| {
            let (_, stamp) = &local[*rel];
            self.state.state.synced.get(*rel).map(|s| &s.local) != Some(stamp)
        })
    }

    async fn list_into(
        &self,
        dir: &'static str,
        remote: &mut BTreeMap<String, (Classified, RemoteEntry)>,
        missing: &mut Vec<&'static str>,
        report: &mut PassReport,
    ) -> RemoteResult<()> {
        report.listed_dirs.push(dir);
        match self.store.list(dir).await? {
            Some(entries) => {
                for entry in entries {
                    if let Some(class) = self.config.classify(dir, &entry.name) {
                        remote.insert(format!("{dir}/{}", entry.name), (class, entry));
                    }
                }
            }
            None => missing.push(dir),
        }
        Ok(())
    }

    /// Bring both sides into step once. Progress is recorded after every
    /// file, so an error part way loses nothing already done; the error is
    /// returned and the caller retries later.
    pub async fn run_pass(&mut self) -> RemoteResult<PassReport> {
        self.ensure_layout().await?;
        let local_all = scan_local(&self.config, &self.state.state.partial)?;

        let mut report = PassReport::default();
        let mut remote: BTreeMap<String, (Classified, RemoteEntry)> = BTreeMap::new();
        // Folders that are gone on the drive. Their record is dropped instead
        // of mirroring the loss as deletions here: a wiped folder is refilled
        // from this device, not the other way round.
        let mut missing: Vec<&'static str> = Vec::new();

        // Device files first; whether any of them moved decides whether the
        // content folders are worth listing this pass.
        for dir in ["logs", "devices"] {
            self.list_into(dir, &mut remote, &mut missing, &mut report).await?;
        }
        let devices_moved = remote.iter().any(|(rel, (_, entry))| {
            self.state.state.synced.get(rel).map(|s| s.remote.as_str()) != Some(entry.fingerprint().as_str())
        }) || self.state.state.synced.keys().any(|rel| {
            (rel.starts_with("logs/") || rel.starts_with("devices/")) && !remote.contains_key(rel)
        });
        let list_content = self.full_listing_due
            || devices_moved
            || !missing.is_empty()
            || self.content_follow_up > 0
            || !self.state.state.partial.is_empty()
            || self.passes.is_multiple_of(CONTENT_RELIST_EVERY_PASSES)
            || self.local_content_changed(&local_all);
        self.passes += 1;
        self.content_follow_up = self.content_follow_up.saturating_sub(1);
        // Stays set unless this pass gets to the end.
        self.full_listing_due = true;
        if list_content {
            for dir in CONTENT_DIRS {
                self.list_into(dir, &mut remote, &mut missing, &mut report).await?;
            }
        }
        if !missing.is_empty() {
            log::warn!("[sync/remote] remote folders missing, refilling them: {missing:?}");
            self.state
                .state
                .synced
                .retain(|rel, _| !missing.iter().any(|dir| rel.starts_with(&format!("{dir}/"))));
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

        let mut plan = Vec::new();
        for rel in paths {
            let (dir, name) = rel.split_once('/').expect("relative paths have a folder");
            let Some(class) = self.config.classify(dir, name) else {
                continue;
            };
            let local = local_all.get(&rel).map(|(_, stamp)| *stamp);
            let remote_entry = remote.get(&rel).map(|(_, entry)| entry.clone());
            let synced = self.state.state.synced.get(&rel);
            let action = decide(&class, local, remote_entry.as_ref(), synced, &self.config);
            if class.kind.is_book_blob() && local.is_none() && remote_entry.is_some() && action.is_none() {
                report.remote_only_books += 1;
            }
            if let Some(action) = action {
                plan.push(Planned { rel, class, local, remote: remote_entry, action });
            }
        }
        plan.sort_by(|a, b| a.order().cmp(&b.order()).then_with(|| a.rel.cmp(&b.rel)));

        for item in plan {
            self.execute(item, &mut report).await?;
        }
        if let Some(path) = &self.own_conflict {
            report.own_conflict = Some(path.clone());
        }
        self.full_listing_due = false;
        Ok(report)
    }

    /// Fetch one book file (or any other shared file) now, whatever the
    /// eager-download setting. Returns `false` when the drive does not have
    /// it.
    pub async fn fetch(&mut self, rel: &str) -> RemoteResult<bool> {
        let (dir, name) = rel
            .split_once('/')
            .ok_or_else(|| RemoteError::Config(format!("not a sync path: {rel}")))?;
        let class = self.config.classify(dir, name)
            .filter(|class| class.owner != Owner::Me)
            .ok_or_else(|| RemoteError::Config(format!("not a sync path: {rel}")))?;
        let Some(entry) = self.store.stat(rel).await? else {
            return Ok(false);
        };
        let mut report = PassReport::default();
        let local = LocalStamp::of(&self.config.data_dir.join(rel)).ok();
        self.execute(
            Planned { rel: rel.to_string(), class, local, remote: Some(entry), action: Action::Download },
            &mut report,
        )
        .await?;
        Ok(report.downloaded.iter().any(|path| path == rel))
    }

    fn record(&mut self, rel: &str, remote: String, local: LocalStamp) -> std::io::Result<()> {
        self.state.state.synced.insert(rel.to_string(), Synced { remote, local });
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
        match &item.action {
            Action::Forget => self.forget(rel)?,
            Action::Adopt => {
                let (Some(remote), Some(local)) = (&item.remote, item.local) else {
                    return Ok(());
                };
                self.record(rel, remote.fingerprint(), local)?;
            }
            Action::DeleteLocal => {
                let path = self.config.data_dir.join(rel);
                let unchanged = self.state.state.synced.get(rel).map(|s| s.local) == LocalStamp::of(&path).ok();
                if unchanged {
                    match fs::remove_file(&path) {
                        Ok(()) => report.deleted_local.push(item.rel.clone()),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                    self.forget(rel)?;
                }
            }
            Action::DeleteRemote(expect) => match self.store.delete(rel, expect.clone()).await {
                Ok(()) => {
                    report.deleted_remote.push(item.rel.clone());
                    self.forget(rel)?;
                }
                Err(RemoteError::Precondition(_)) if own_file => {
                    self.own_conflict = Some(item.rel.clone());
                }
                // Changed on the drive since the listing: the next pass sees
                // the new version and brings it down instead.
                Err(RemoteError::Precondition(_)) => {}
                Err(error) => return Err(error),
            },
            Action::Download => self.download(&item, report).await?,
            Action::Upload(expect) => self.upload(&item, expect.clone(), true, report).await?,
            Action::VerifyOwn(fingerprint) => {
                if self.remote_is_own_earlier_upload(&item).await? {
                    self.upload(&item, Expect::Fingerprint(fingerprint.clone()), false, report).await?;
                } else {
                    log::warn!("[sync/remote] {rel} was changed on the drive by another install; own uploads paused");
                    self.own_conflict = Some(item.rel.clone());
                }
            }
        }
        Ok(())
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
        let rel = item.rel.as_str();
        let path = self.config.data_dir.join(rel);
        let stamp = match LocalStamp::of(&path) {
            Ok(stamp) => stamp,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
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
            }
            let recorded = LocalStamp { size: bytes.len() as u64, mtime_ns: stamp.mtime_ns };
            (UploadBody::Bytes(bytes), recorded)
        } else {
            (UploadBody::File { path: path.clone(), len: stamp.size }, stamp)
        };
        let cap = item.class.kind.max_bytes();
        if body.len() > cap {
            // Peers would skip it whole; do not spend the upload.
            if !report.refused.iter().any(|(path, _)| path == rel) {
                report.refused.push((item.rel.clone(), body.len()));
            }
            return Ok(());
        }
        let len = body.len();
        match self.store.put(rel, body, expect).await {
            Ok(entry) => {
                // The file may have changed while it was read; if so the
                // stamp recorded here is already stale and the next pass
                // uploads again.
                self.record(rel, entry.fingerprint(), recorded)?;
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
                let verify = Planned { action: Action::VerifyOwn(fingerprint.clone()), ..item.clone() };
                if !fingerprint.is_empty() && self.remote_is_own_earlier_upload(&verify).await? {
                    // Our own earlier upload after all; one more try.
                    Box::pin(self.upload(item, Expect::Fingerprint(fingerprint), false, report)).await
                } else {
                    log::warn!("[sync/remote] {rel} was changed on the drive by another install; own uploads paused");
                    self.own_conflict = Some(item.rel.clone());
                    Ok(())
                }
            }
            // Someone else changed a shared file since the listing; the next
            // pass compares again.
            Err(RemoteError::Precondition(_)) if item.class.owner == Owner::Me => {
                self.own_conflict = Some(item.rel.clone());
                Ok(())
            }
            Err(RemoteError::Precondition(_)) => Ok(()),
            Err(error) => Err(error),
        }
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
                fs::rename(&temp, &dest)?;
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
                if error.is_transient() && kept >= RESUME_MIN_BYTES && fingerprint.starts_with("e:") {
                    self.state.state.partial.insert(item.rel.clone(), fingerprint);
                } else {
                    let _ = fs::remove_file(&temp);
                    self.state.state.partial.remove(rel);
                }
                self.state.save()?;
                Err(error)
            }
        }
    }

    fn refuse(&mut self, rel: &str, fingerprint: &str, size: u64, report: &mut PassReport) -> std::io::Result<()> {
        if self.state.state.refused.get(rel).map(String::as_str) != Some(fingerprint) {
            log::warn!("[sync/remote] not fetching {rel}: {size} bytes is over its limit");
            self.state.state.refused.insert(rel.to_string(), fingerprint.to_string());
            self.state.save()?;
        }
        report.refused.push((rel.to_string(), size));
        Ok(())
    }
}

/// The three-way decision for one path. `None` means nothing to do.
fn decide(
    class: &Classified,
    local: Option<LocalStamp>,
    remote: Option<&RemoteEntry>,
    synced: Option<&Synced>,
    config: &TransferConfig,
) -> Option<Action> {
    let own = class.owner == Owner::Me;
    let book = class.kind.is_book_blob();
    let may_upload = !book || config.upload_books;
    let local_changed = match (local, synced) {
        (Some(l), Some(s)) => l != s.local,
        (None, None) => false,
        _ => true,
    };
    let remote_changed = match (remote, synced) {
        (Some(r), Some(s)) => r.fingerprint() != s.remote,
        (None, None) => false,
        _ => true,
    };
    let upload = |expect: Expect| may_upload.then_some(Action::Upload(expect));
    match (local, remote, synced) {
        (None, None, Some(_)) => Some(Action::Forget),
        (None, None, None) => None,
        _ if !local_changed && !remote_changed => None,

        // On both sides, never recorded: the first pass after sign-in, or a
        // lost record.
        (Some(l), Some(r), None) => {
            if own {
                // Only this device writes these; its copy is the truth.
                Some(Action::Upload(Expect::Any))
            } else if class.owner == Owner::Shared && l.size == r.size {
                // Content files are named by content or by book.
                Some(Action::Adopt)
            } else {
                Some(Action::Download)
            }
        }
        (Some(_), Some(r), Some(s)) => {
            if own {
                if remote_changed {
                    Some(Action::VerifyOwn(r.fingerprint()))
                } else {
                    Some(Action::Upload(Expect::Fingerprint(s.remote.clone())))
                }
            } else if remote_changed {
                Some(Action::Download)
            } else {
                upload(Expect::Fingerprint(s.remote.clone()))
            }
        }

        // Only here.
        (Some(_), None, Some(_)) => {
            if own || local_changed {
                upload(Expect::Absent)
            } else {
                Some(Action::DeleteLocal)
            }
        }
        // New here. Includes another device's files placed by hand (an
        // imported export, package 12), which the rest of the group needs.
        (Some(_), None, None) => upload(Expect::Absent),

        // Only there.
        (None, Some(_), Some(s)) => {
            if own {
                Some(Action::DeleteRemote(Expect::Fingerprint(s.remote.clone())))
            } else if remote_changed {
                (!book || config.download_books).then_some(Action::Download)
            } else {
                Some(Action::DeleteRemote(Expect::Fingerprint(s.remote.clone())))
            }
        }
        (None, Some(_), None) => {
            if own {
                // A leftover from an earlier install with this id; the next
                // write here replaces it.
                None
            } else if book && !config.download_books {
                None
            } else {
                Some(Action::Download)
            }
        }
    }
}

fn download_temp(dest: &Path) -> PathBuf {
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("download");
    dest.with_file_name(format!(".{name}{DOWNLOAD_SUFFIX}"))
}

/// Every file in the mirrored folders that may travel, by relative path.
/// Removes leftover partial downloads that are no longer being resumed.
fn scan_local(
    config: &TransferConfig,
    partial: &BTreeMap<String, String>,
) -> std::io::Result<BTreeMap<String, (Classified, LocalStamp)>> {
    let mut out = BTreeMap::new();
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
                out.insert(format!("{dir}/{name}"), (class, LocalStamp::from_meta(&meta)));
            }
        }
    }
    Ok(out)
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
        Ok(FileSink { path: path.to_path_buf(), file })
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
