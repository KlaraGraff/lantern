//! Sync commands exposed to the frontend.
//!
//! - `sync_status` — read-only snapshot for the settings UI.
//! - `sync_enable` — move binaries to iCloud, stamp marker, boot engine.
//! - `sync_disable` — stop engine, copy binaries back, remove marker.
//! - `sync_now` — manual replay tick.
//! - `sync_compact` — trigger log compaction.
//! - `sync_remove_peer` — remove a peer's log/snapshot/manifest.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::device::DeviceIdentity;
use crate::sync::log::EventLog;
use crate::sync::peers;
use crate::sync::replay::{self as replay, ReplayEngine, ReplayReport};
use crate::sync::snapshot::{self, CompactReport, Snapshot};
// `Snapshot` is referenced from the `publish_bootstrap_snapshot` helper.
use crate::sync::watcher::{self, WatcherHandle};
use crate::sync::writer::SyncWriter;
use crate::{sync, LocalDir};

#[cfg(not(test))]
const DISABLE_COPY_PLACEHOLDER_TIMEOUT: Duration = Duration::from_secs(120);
#[cfg(test)]
const DISABLE_COPY_PLACEHOLDER_TIMEOUT: Duration = Duration::from_millis(50);
#[cfg(not(test))]
const DISABLE_COPY_PLACEHOLDER_POLL: Duration = Duration::from_millis(500);
#[cfg(test)]
const DISABLE_COPY_PLACEHOLDER_POLL: Duration = Duration::from_millis(5);

/// Live sync engine + watcher handles, swappable from `sync_enable` /
/// `sync_disable`. Stored in Tauri state once at setup and read by
/// every sync-aware command. We can't put `Option<Arc<ReplayEngine>>`
/// in state directly because Tauri state is read-only after `manage`
/// — the `Mutex` is what makes `enable` and `disable` swap them.
pub struct SyncState {
    pub engine: Mutex<Option<Arc<ReplayEngine>>>,
    /// `WatcherHandle` is dropped on `sync_disable`; the `Drop` impl
    /// signals the watcher thread to stop and joins it.
    pub watcher: Mutex<Option<WatcherHandle>>,
}

impl SyncState {
    pub fn new(engine: Option<Arc<ReplayEngine>>, watcher: Option<WatcherHandle>) -> Self {
        Self {
            engine: Mutex::new(engine),
            watcher: Mutex::new(watcher),
        }
    }

    /// Lock-free read for `sync_now` and `sync_status`. Holding the
    /// mutex across an entire replay tick would serialize unrelated
    /// commands, so we clone the `Arc` out and drop the lock.
    pub fn engine_snapshot(&self) -> AppResult<Option<Arc<ReplayEngine>>> {
        Ok(self
            .engine
            .lock()
            .map_err(|e| AppError::Other(format!("sync engine mutex: {e}")))?
            .as_ref()
            .map(Arc::clone))
    }
}

/// Wire shape for the settings UI. Matches the JSON described in
/// `docs/impls/archive/sync/q31-sync.md` Step 9. Camel-cased on the frontend
/// via serde's default snake_case → the React component reads
/// `device_uuid`, `last_seen`, etc. directly.
#[derive(Debug, Serialize)]
pub struct SyncStatus {
    /// True when the engine is booted in this process (writes are
    /// publishing to the log, watcher is running). Not the same as
    /// "iCloud is signed in" — see `available`.
    pub enabled: bool,
    /// True when a user-selected sync folder is recorded and writable.
    pub available: bool,
    /// True when the user has enabled iCloud sync via the settings toggle.
    pub sync_enabled: bool,
    pub shared_dir: Option<String>,
    pub shared_dir_configured: bool,
    pub device_uuid: String,
    pub device_name: String,
    pub peers: Vec<PeerInfo>,
    pub pending_events: i64,
    pub last_replay_at: Option<i64>,
    /// Set while this device's edits are held back from other devices:
    /// `"too_large"` (the snapshot is over the limit) or `"compaction_failed"`.
    pub upload_paused: Option<&'static str>,
    /// This device's own sync data in the shared folder, in bytes. While
    /// paused for size, the size of the snapshot that was refused.
    pub sync_data_bytes: Option<u64>,
    pub sync_data_limit_bytes: u64,
    /// The channels this device syncs through: `"icloud"`, `"webdav"` (a
    /// cloud drive), both (relaying between them), or none while sync is off.
    pub channels: Vec<&'static str>,
    /// Devices that left this folder for another channel (their manifest
    /// says `moved_to`). Not in `peers`.
    pub moved_peers: Vec<MovedPeer>,
}

#[derive(Debug, Serialize)]
pub struct MovedPeer {
    pub device_uuid: String,
    pub name: String,
    pub platform: String,
    /// The channel it moved to: `"webdav"`.
    pub moved_to: String,
    /// When it left (Unix millis).
    pub moved_at: i64,
}

#[derive(Debug, Serialize)]
pub struct PeerInfo {
    pub device_uuid: String,
    pub name: String,
    pub platform: String,
    pub app_version: String,
    /// Highest event envelope schema this peer advertises as replayable.
    pub max_event_schema: u32,
    pub last_seen: i64,
    /// Number of events from this peer that haven't been applied to
    /// our local DB yet (peer log line count − our `_replay_state`
    /// watermark). Approximate — counts the line bytes, not
    /// individual events. Good enough for the UI's "N pending" pill.
    pub pending_events: i64,
    /// The peer reads a newer sync format than this build, so some of its
    /// changes wait here until this app is updated.
    pub newer_than_this: bool,
    /// The peer reads an older sync format than this build, so some changes
    /// made here wait on it until it is updated.
    pub older_than_this: bool,
    /// Why this peer's snapshot could not be read on the last tick:
    /// `"waiting"` (not downloaded yet) or `"unreadable"`. `None` when fine.
    /// While it is set, the peer's changes wait.
    pub snapshot_problem: Option<String>,
    /// When the current `snapshot_problem` started (unix millis).
    pub snapshot_problem_since: Option<i64>,
    /// The peer syncs through the other channel and a relay carries its
    /// files into this folder. Removing it here does not hold: the relay
    /// brings it back with its next change, so the list offers no removal.
    pub relayed: bool,
}

/// JSON-friendly mirror of `ReplayReport`. We keep it explicit (rather
/// than deriving `Serialize` on `ReplayReport` directly) so internal
/// renames don't leak into the wire shape.
#[derive(Debug, Serialize)]
pub struct SyncNowResult {
    pub outbox_flushed: usize,
    pub snapshots_applied: usize,
    pub events_applied: usize,
    pub peers_seen: usize,
}

impl From<ReplayReport> for SyncNowResult {
    fn from(r: ReplayReport) -> Self {
        Self {
            outbox_flushed: r.outbox_flushed,
            snapshots_applied: r.snapshots_applied,
            events_applied: r.events_applied,
            peers_seen: r.peers_seen,
        }
    }
}

/// JSON shape for the "Compact log" button feedback. Mirrors
/// `CompactReport` from `sync::snapshot`.
#[derive(Debug, Serialize)]
pub struct SyncCompactResult {
    pub events_folded: usize,
    pub snapshot_written: bool,
    pub bytes_freed: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncDisableProgress {
    pub phase: String,
    pub copied: usize,
    pub total: usize,
    pub current: Option<String>,
}

impl From<CompactReport> for SyncCompactResult {
    fn from(r: CompactReport) -> Self {
        Self {
            events_folded: r.events_folded,
            snapshot_written: r.snapshot_written,
            bytes_freed: r.bytes_freed,
        }
    }
}

#[tauri::command]
pub async fn sync_status(
    local: State<'_, LocalDir>,
    db: State<'_, Db>,
    device: State<'_, DeviceIdentity>,
    sync_state: State<'_, SyncState>,
) -> AppResult<SyncStatus> {
    let local_dir = local.0.clone();
    let db = db.inner().clone();
    let device_uuid = device.device_uuid.clone();
    let engine = sync_state.engine_snapshot()?;
    let enabled = engine.is_some();

    tokio::task::spawn_blocking(move || {
        let sync_enabled = sync::migration::is_sync_enabled(&local_dir);
        let shared_dir = sync::migration::recorded_data_dir(&local_dir);
        let usable_shared_dir = sync::migration::recorded_usable_sync_dir(&local_dir);
        let available = usable_shared_dir.is_some();

        // Peer list + outbox count when the user has sync enabled (even
        // if the engine hasn't booted yet — e.g. during async boot or
        // offline queue-only mode). Skip when fully disabled.
        let (upload_paused, sync_data_bytes) = if sync_enabled {
            sync_data_status(
                usable_shared_dir.as_deref(),
                &device_uuid,
                engine.as_ref().map(|e| e.own_log.as_ref()),
            )
        } else {
            (None, None)
        };

        let (peer_infos, moved_peers, pending_events, last_replay_at) = if sync_enabled {
            let peers = match usable_shared_dir.as_ref() {
                Some(dir) => peers::list_peers(dir, &device_uuid).unwrap_or_else(|e| {
                    log::warn!("sync_status: list_peers failed: {e}");
                    Vec::new()
                }),
                None => Vec::new(),
            };
            let folder_channel = usable_shared_dir.as_deref().map(peers::folder_via);
            let (moved, peers): (Vec<_>, Vec<_>) =
                peers.into_iter().partition(|p| p.moved_to.is_some());
            let moved: Vec<MovedPeer> = moved
                .into_iter()
                .map(|p| MovedPeer {
                    device_uuid: p.device_uuid,
                    name: p.name,
                    platform: p.platform,
                    moved_to: p.moved_to.unwrap_or_default(),
                    moved_at: p.last_seen,
                })
                .collect();
            let problems = read_snapshot_problems(&db).unwrap_or_default();
            let infos: Vec<PeerInfo> = peers
                .into_iter()
                .map(|p| PeerInfo {
                    snapshot_problem: problems.get(&p.device_uuid).map(|(w, _)| w.clone()),
                    snapshot_problem_since: problems.get(&p.device_uuid).map(|(_, t)| *t),
                    relayed: folder_channel
                        .is_some_and(|channel| peers::peer_channel(&p) != channel),
                    device_uuid: p.device_uuid,
                    name: p.name,
                    platform: p.platform,
                    app_version: p.app_version,
                    newer_than_this: p.max_event_schema > crate::sync::compat::READER_EVENT_VERSION
                        || p.max_snapshot_schema
                            .is_some_and(|v| v > crate::sync::compat::READER_SNAPSHOT_VERSION),
                    older_than_this: p.max_event_schema < crate::sync::compat::READER_EVENT_VERSION
                        || p.max_snapshot_schema
                            .is_some_and(|v| v < crate::sync::compat::READER_SNAPSHOT_VERSION),
                    max_event_schema: p.max_event_schema,
                    last_seen: p.last_seen,
                    pending_events: 0,
                })
                .collect();
            let pending = count_local_outbox(&db).unwrap_or(0);
            let last = read_last_replay_at(&db).unwrap_or(None);
            (infos, moved, pending, last)
        } else {
            (Vec::new(), Vec::new(), 0, None)
        };
        let channels: Vec<&'static str> = if !sync_enabled {
            Vec::new()
        } else {
            match super::remote_sync::drive_mode(&local_dir) {
                Some(super::remote_sync::DriveMode::Alone) => vec![sync::migration::METHOD_WEBDAV],
                Some(super::remote_sync::DriveMode::AlongsideIcloud) => {
                    vec!["icloud", sync::migration::METHOD_WEBDAV]
                }
                None if sync::migration::is_webdav(&local_dir) => {
                    vec![sync::migration::METHOD_WEBDAV]
                }
                None => vec!["icloud"],
            }
        };

        Ok(SyncStatus {
            enabled,
            available,
            sync_enabled,
            shared_dir: shared_dir.map(|p| p.to_string_lossy().into_owned()),
            shared_dir_configured: sync::migration::recorded_data_dir(&local_dir).is_some(),
            device_uuid,
            device_name: peers::device_name(),
            peers: peer_infos,
            pending_events,
            last_replay_at,
            upload_paused,
            sync_data_bytes,
            sync_data_limit_bytes: snapshot::MAX_SNAPSHOT_BYTES,
            channels,
            moved_peers,
        })
    })
    .await
    .map_err(|e| AppError::Other(format!("sync_status worker failed: {e}")))?
}

/// Show the sync folder in the file manager.
///
/// This is what replaced choosing the folder. Sync lives in a location
/// Lantern picks and the user cannot move
/// ([D-015](../../../docs/roadmap/archive/mobile-ios.md)), which removes the reason a
/// picker existed but not the question it happened to answer — "where are my
/// books?". A button that opens the folder answers that directly, and unlike a
/// picker it cannot leave sync pointing somewhere the phone can never reach.
///
/// Reads the recorded path rather than recomputing the root, so what opens is
/// the directory sync is actually using.
#[tauri::command]
pub fn sync_reveal_folder(app: AppHandle, local: State<'_, LocalDir>) -> AppResult<()> {
    let dir = sync::migration::recorded_data_dir(&local.0)
        .ok_or_else(|| AppError::Other("SYNC_FOLDER_NOT_CONFIGURED".to_string()))?;
    if !dir.is_dir() {
        return Err(AppError::Other("SYNC_FOLDER_NOT_FOUND".to_string()));
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::Other(format!("open sync dir: {e}")))?;
    Ok(())
}

#[tauri::command(async)]
pub fn sync_enable(
    app: tauri::AppHandle,
    local: State<'_, LocalDir>,
    db: State<'_, Db>,
    device: State<'_, DeviceIdentity>,
    sync_writer: State<'_, SyncWriter>,
    sync_state: State<'_, SyncState>,
) -> AppResult<()> {
    // Idempotent — already on means already on.
    if sync_state.engine_snapshot()?.is_some() {
        return Ok(());
    }
    let _transition = sync_writer.begin_transition()?;

    // ---- Phase 1: fallible preparation with no durable state writes ----
    // Everything that can fail (iCloud discovery, snapshot generation,
    // log open, watcher spawn) happens here FIRST so we never return an
    // error after the user's disk has been told "sync is on". If any
    // step below this line fails, the durable state is still "sync
    // off" and the user can retry with a clean slate.

    // There is exactly one folder sync can use and Lantern is the one that
    // created it ([D-015](../../../docs/roadmap/archive/mobile-ios.md)), so anything
    // recorded that no longer holds up is stale rather than a decision worth
    // protecting: recreate the folder instead of asking the user to go find it.
    // `create_default_icloud_dir` is idempotent, and reports the failures that
    // are actually the user's to fix — iCloud Drive off, or the folder not
    // writable.
    let (icloud_dir, record_default_dir) = match sync::migration::recorded_data_dir(&local.0) {
        Some(dir) if sync::migration::is_usable_icloud_dir(&dir) => (dir, false),
        _ => (sync::migration::create_default_icloud_dir()?, true),
    };
    let local_dir = local.0.clone();
    enable_in_folder(
        &app,
        &local.0,
        &db,
        &device,
        &sync_writer,
        &sync_state,
        icloud_dir,
        move |dir| {
            if record_default_dir {
                sync::migration::set_shared_dir(&local_dir, dir)?;
            }
            Ok(())
        },
    )?;
    Ok(())
}

/// The part of turning sync on that does not depend on how the folder
/// reaches other devices: lay the folder out, open the log, start the engine
/// and watcher, publish this device, move the local blobs in, and start the
/// first tick. `record` writes the channel-specific marker before sync is
/// marked on. The caller holds the transition lock. Returns the engine.
#[allow(clippy::too_many_arguments)]
pub(crate) fn enable_in_folder(
    app: &AppHandle,
    local_dir: &Path,
    db: &Db,
    device: &DeviceIdentity,
    sync_writer: &SyncWriter,
    sync_state: &SyncState,
    icloud_dir: PathBuf,
    record: impl FnOnce(&Path) -> AppResult<()>,
) -> AppResult<Arc<ReplayEngine>> {
    app.asset_protocol_scope()
        .allow_directory(&icloud_dir, true)
        .map_err(|error| AppError::Other(format!("SYNC_FOLDER_ASSET_ACCESS_FAILED: {error}")))?;

    fs::create_dir_all(icloud_dir.join("logs"))?;
    fs::create_dir_all(icloud_dir.join("devices"))?;
    fs::create_dir_all(icloud_dir.join("books"))?;
    fs::create_dir_all(icloud_dir.join("covers"))?;
    fs::create_dir_all(icloud_dir.join("sources"))?;
    // Imported fonts replicate as plain files like the other blobs; only the
    // catalog row goes through the event log.
    fs::create_dir_all(icloud_dir.join("imported-fonts"))?;

    // Open the EventLog. `EventLog::open` touches the log file with
    // `create(true).append(true)` — technically a mutation, but an
    // empty log file is recoverable: nothing references it until we
    // write the manifest, so an orphan empty jsonl is indistinguishable
    // from "sync was never enabled." Still rolled back on failure below.
    let log_path = icloud_dir
        .join("logs")
        .join(format!("{}.jsonl", device.device_uuid));
    let log = Arc::new(EventLog::open(&log_path, &device.device_uuid, true)?);

    let engine = Arc::new(
        ReplayEngine::new(
            icloud_dir.clone(),
            device.device_uuid.clone(),
            Arc::clone(&log),
        )
        .with_app_handle(app.clone()),
    );

    // Watcher spawn is the most likely failure point — do it before
    // any durable write. If it fails, we abort cleanly; the log file
    // creation above is orphaned but harmless.
    let watcher_handle = watcher::spawn(icloud_dir.clone(), db.clone(), Arc::clone(&engine))?;

    // ---- Phase 2: durable-state commit ----
    // Order is load-bearing: small idempotent files first, then the
    // marker (the "we are on" commit), then `data_dir` repoint
    // (in-memory but the source of truth for blob path resolution),
    // then the binary move LAST.
    //
    // `move_dir_contents` is a real move, not a copy — it `fs::rename`s
    // within a filesystem and falls back to `copy + remove` cross-
    // device. If we moved first and then a later step failed, the
    // books would already be in iCloud while `data_dir` still
    // resolved against local — the library would appear empty until
    // the next launch booted the engine. Doing the move after
    // `data_dir` repoint means a partial-move failure still leaves
    // the app correctly resolving the moved entries out of iCloud;
    // only the un-moved tail in local is invisible until a retry.
    // PR #190's fourth-pass review caught the pre-fix order, where
    // every iCloud-side write between the move and the data_dir
    // update was a potential data-loss path.

    publish_bootstrap_snapshot(db, &icloud_dir, &device.device_uuid)?;

    peers::write_own_manifest(
        &icloud_dir,
        &device.device_uuid,
        &peers::device_name(),
        peers::current_platform(),
        env!("CARGO_PKG_VERSION"),
        chrono::Utc::now().timestamp_millis(),
    )?;

    record(&icloud_dir)?;
    sync::migration::set_sync_enabled(local_dir, true)?;

    {
        let mut data_dir = db
            .data_dir
            .lock()
            .map_err(|e| AppError::Other(format!("data_dir mutex: {e}")))?;
        *data_dir = icloud_dir.clone();
    }

    // Wire the writer's queue immediately so any commands the user
    // fires off during the binary move below durably persist into
    // `_pending_publish`. The log handle stays None until move
    // completes — we don't want to publish to peers before our
    // binaries are visible to them. If the move fails, this leaves
    // the writer in queue-only mode (correct for the partial state).
    sync_writer.set_should_queue(true);

    // First-time enable: move local binaries into the ubiquity container
    // so peers can read them. Re-enable after a disable just shuffles
    // whatever the user has imported in the meantime — usually a no-op
    // since the binaries are already in iCloud.
    //
    // Move runs BEFORE the SyncState engine/watcher store so that a
    // move failure leaves `engine_snapshot()` returning None — which
    // means the early-guard at the top of `sync_enable` re-enters
    // cleanly on the user's next click. The previous order stored
    // engine first, so the guard short-circuited every retry to
    // `Ok(())` and the leftover blobs stayed stranded until restart.
    // Launch-time `reconcile_local_blobs_to_ubiquity` still backstops
    // restart recovery; this fix gives the user a working in-session
    // retry too. PR #190's seventh review pass.
    move_dir_contents(&local_dir.join("books"), &icloud_dir.join("books"))?;
    move_dir_contents(&local_dir.join("covers"), &icloud_dir.join("covers"))?;
    move_dir_contents(&local_dir.join("sources"), &icloud_dir.join("sources"))?;
    move_dir_contents(
        &local_dir.join("imported-fonts"),
        &icloud_dir.join("imported-fonts"),
    )?;

    // Move succeeded — wire the log so post-commit flushes drain to
    // peers, and store the engine + watcher in app state so the rest
    // of the app sees sync as on.
    sync_writer.set_log(Some(Arc::clone(&log)));
    sync_writer.spawn_cover_writer();
    sync_writer.spawn_flush_worker(db.clone(), Arc::clone(&log));
    sync_writer.backfill_cover_files(db);
    {
        let mut g = sync_state
            .engine
            .lock()
            .map_err(|e| AppError::Other(format!("engine mutex: {e}")))?;
        *g = Some(Arc::clone(&engine));
    }
    {
        let mut g = sync_state
            .watcher
            .lock()
            .map_err(|e| AppError::Other(format!("watcher mutex: {e}")))?;
        *g = Some(watcher_handle);
    }

    // Fire the initial tick on a background thread so sync_enable
    // returns immediately — the UI stays responsive while the tick
    // applies peer snapshots and events. Same pattern as startup boot.
    let returned = Arc::clone(&engine);
    let bg_db = db.clone();
    let bg_handle = app.clone();
    std::thread::Builder::new()
        .name("sync-enable-tick".into())
        .spawn(move || {
            let result = engine.tick_with_progress(&bg_db, Some(&bg_handle));
            let _ = tauri::Emitter::emit(&bg_handle, "sync-initial-tick-done", ());
            if let Err(e) = result {
                log::warn!("sync_enable: initial tick failed: {e}");
            }
        })
        .ok();

    Ok(returned)
}

#[tauri::command]
pub async fn sync_disable(app: AppHandle) -> AppResult<()> {
    // The drive relays from the iCloud folder; it cannot outlive it. It
    // stops first and is forgotten only once iCloud is off.
    let alongside = super::remote_sync::pause_alongside(&app);
    let result = disable_current(&app, None, false).await;
    if alongside {
        match &result {
            Ok(()) => super::remote_sync::finish_alongside(&app),
            Err(_) => super::remote_sync::resume_alongside(&app),
        }
    }
    result
}

/// Turn sync off in whichever folder it runs: copy the books back to the
/// local library, stop the engine, and take this device off the folder's
/// device list. With `moved_to` (a channel name) the device's manifest is
/// rewritten as a note that it moved there instead of being deleted, so the
/// devices left behind can say where it went (switching an Apple device from
/// iCloud to the cloud drive; `docs/impls/sync-channel-switches.md`).
/// `switching`: sync goes on in another channel at once, which takes the
/// import snapshots this device published along
/// ([`sync::transfer::carry_imports`]); they are not removed and their
/// records are kept.
pub(crate) async fn disable_current(
    app: &AppHandle,
    moved_to: Option<&str>,
    switching: bool,
) -> AppResult<()> {
    let local = app.state::<LocalDir>();
    let db = app.state::<Db>();
    let device = app.state::<DeviceIdentity>();
    let sync_writer = app.state::<SyncWriter>();
    let sync_state = app.state::<SyncState>();
    let _transition = sync_writer.begin_transition()?;
    let engine = sync_state.engine_snapshot()?;
    let local_dir = local.0.clone();
    log::info!("sync_disable: requested");

    // Validate before touching the running engine. A temporarily unavailable
    // selected folder must leave this session in its existing queue-only or
    // active state, so the user can retry after iCloud is reachable again.
    let ubiquity_dir = sync::migration::recorded_usable_sync_dir(&local_dir)
        .ok_or_else(|| AppError::Other("SYNC_FOLDER_NOT_WRITABLE".to_string()))?;

    // Stop new watcher ticks first, then cancel any tick already in
    // flight before joining the watcher thread.
    let old_watcher = {
        let mut g = sync_state
            .watcher
            .lock()
            .map_err(|e| AppError::Other(format!("watcher mutex: {e}")))?;
        if let Some(watcher) = g.as_ref() {
            watcher.request_stop();
        }
        g.take()
    };
    let had_watcher = old_watcher.is_some();
    if let Some(engine) = engine.as_ref() {
        engine.cancel();
    }
    drop(old_watcher);
    replay::tick_mutex_wait();
    log::info!(
        "sync_disable: watcher stopped had_engine={} had_watcher={}",
        engine.is_some(),
        had_watcher
    );

    // ---- Phase 1: fallible binary copy-back with no durable state change ----
    // If this fails (e.g. iCloud-evicted files, disk full), return an
    // error without touching any session or marker state. The user
    // sees "disable failed, please retry" and the system is still in
    // the "sync on" state — matching reality. The previous shape tore
    // down engine + writer first, so a mid-copy failure produced a
    // session that thought sync was off while the marker stayed on,
    // which then silently re-enabled on the next launch.

    log::info!("sync_disable: copy-back starting");
    let app = app.clone();
    let jobs = vec![
        (ubiquity_dir.join("books"), local_dir.join("books")),
        (ubiquity_dir.join("covers"), local_dir.join("covers")),
        (ubiquity_dir.join("sources"), local_dir.join("sources")),
        (
            ubiquity_dir.join("imported-fonts"),
            local_dir.join("imported-fonts"),
        ),
    ];
    let copy_result =
        tokio::task::spawn_blocking(move || copy_disable_files_with_progress(&app, &jobs))
            .await
            .map_err(|e| AppError::Other(format!("sync_disable copy worker failed: {e}")))?;
    if let Err(e) = copy_result {
        log::warn!("sync_disable: copy-back failed; keeping sync enabled: {e}");
        if had_watcher {
            if let Some(engine) = engine.as_ref() {
                let ub = &ubiquity_dir;
                match watcher::spawn(ub.clone(), db.inner().clone(), Arc::clone(engine)) {
                    Ok(watcher) => match sync_state.watcher.lock() {
                        Ok(mut g) => *g = Some(watcher),
                        Err(lock_err) => {
                            log::error!("sync_disable: failed to restore watcher: {lock_err}");
                        }
                    },
                    Err(restart_err) => {
                        log::error!(
                            "sync_disable: failed to restore watcher after copy-back error: {restart_err}"
                        );
                    }
                }
            }
        }
        return Err(e);
    }
    log::info!("sync_disable: copy-back complete; tearing down sync");

    // ---- Phase 2: teardown + marker removal ----
    // Every step from here is non-fatal or explicitly logged. The
    // fallible copy-back above succeeded, so we're committed to
    // turning sync off.

    // Watcher already dropped above. Drop the engine.
    {
        let mut g = sync_state
            .engine
            .lock()
            .map_err(|e| AppError::Other(format!("engine mutex: {e}")))?;
        *g = None;
    }

    // Stop publishing. Future `with_tx` calls neither queue into
    // `_pending_publish` nor try to drain it.
    sync_writer.set_log(None);
    sync_writer.set_should_queue(false);
    sync_writer.set_cover_tx(None);
    sync_writer.set_flush_tx(None);

    // Repoint data_dir at local now that the binary copy-back has
    // finished. Mid-flight reads during phase 1 still resolved
    // against iCloud, which is correct (the files haven't moved yet).
    {
        let mut data_dir = db
            .data_dir
            .lock()
            .map_err(|e| AppError::Other(format!("data_dir mutex: {e}")))?;
        *data_dir = local_dir.clone();
    }

    // Remove the manifest so other peers don't see a stuck "Last
    // seen" — they'll just see this device drop off the list. Best-
    // effort; failure is logged but doesn't block disable.
    let manifest = match moved_to {
        None => peers::delete_own_manifest(&ubiquity_dir, &device.device_uuid),
        Some(channel) => peers::write_moved_manifest(
            &ubiquity_dir,
            &device.device_uuid,
            &peers::device_name(),
            peers::current_platform(),
            env!("CARGO_PKG_VERSION"),
            chrono::Utc::now().timestamp_millis(),
            channel,
        ),
    };
    if let Err(e) = manifest {
        log::warn!("sync_disable: failed to update own peer manifest: {e}");
    }
    // The import snapshots this device published are its files too, and no
    // other device would ever remove them. A switch carries them instead.
    if !switching {
        if let Err(e) = sync::transfer::remove_owned_imports(&local_dir, Some(&ubiquity_dir)) {
            log::warn!("sync_disable: failed to remove published imports: {e}");
        }
    }

    // Keep the user-authorized folder after disabling. This lets a user
    // pause sync without repeating the macOS folder permission flow.
    sync::migration::set_sync_enabled(&local_dir, false)?;

    // Final sweep: if the async boot thread installed an engine/watcher
    // between our initial snapshot and the marker removal, clear it now.
    // Without this, a boot that races with disable can leave a watcher
    // thread alive after sync is "off."
    {
        let mut eg = sync_state
            .engine
            .lock()
            .map_err(|e| AppError::Other(format!("engine mutex: {e}")))?;
        let mut wg = sync_state
            .watcher
            .lock()
            .map_err(|e| AppError::Other(format!("watcher mutex: {e}")))?;
        if eg.is_some() || wg.is_some() {
            log::warn!("sync_disable: boot thread installed engine during disable — clearing");
            *eg = None;
            *wg = None;
            sync_writer.set_log(None);
            sync_writer.set_flush_tx(None);
        }
    }

    log::info!("sync_disable: completed; sync is off and data_dir is local");
    Ok(())
}

/// Stop this session's sync for 重置全部数据: no more ticks, no more
/// publishing. Unlike `sync_disable` it copies nothing back and touches
/// nothing in the shared folder — the reset leaves the iCloud copy as it is,
/// and the local files it would copy into are about to be wiped.
pub(crate) fn stop_for_reset(
    local_dir: &Path,
    sync_writer: &SyncWriter,
    sync_state: &SyncState,
) -> AppResult<()> {
    let old_watcher = sync_state
        .watcher
        .lock()
        .map_err(|e| AppError::Other(format!("watcher mutex: {e}")))?
        .take();
    if let Some(watcher) = old_watcher.as_ref() {
        watcher.request_stop();
    }
    if let Some(engine) = sync_state.engine_snapshot()? {
        engine.cancel();
    }
    drop(old_watcher);
    replay::tick_mutex_wait();
    *sync_state
        .engine
        .lock()
        .map_err(|e| AppError::Other(format!("engine mutex: {e}")))? = None;
    sync_writer.set_log(None);
    sync_writer.set_should_queue(false);
    sync_writer.set_cover_tx(None);
    sync_writer.set_flush_tx(None);
    if sync::migration::is_sync_enabled(local_dir) {
        // Everything else this device wrote to the sync folder stays (other
        // devices still read it), but the imports it published go: the reset
        // wipes the record of them, and nothing would remove them later. On
        // a cloud drive this removes the local copies only; the drive keeps
        // its copies (harmless: they hold rows the group already has).
        let shared = sync::migration::recorded_usable_sync_dir(local_dir);
        if let Err(e) = sync::transfer::remove_owned_imports(local_dir, shared.as_deref()) {
            log::warn!("reset: failed to remove published imports: {e}");
        }
        sync::migration::set_sync_enabled(local_dir, false)?;
    }
    Ok(())
}

#[tauri::command]
pub fn sync_cancel(app: tauri::AppHandle, sync_state: State<'_, SyncState>) -> AppResult<()> {
    if let Some(engine) = sync_state.engine_snapshot()? {
        engine.cancel();
    }
    let _ = tauri::Emitter::emit(&app, "sync-initial-tick-done", ());
    Ok(())
}

// `async` keeps a full tick (iCloud reads, file coordination, one transaction
// per event) off the main thread: there it froze the window, kept the
// `sync-progress` events it emits from painting, and queued `sync_cancel`
// behind the very run it was meant to stop. Same reason for enable/compact.
#[tauri::command(async)]
pub fn sync_now(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    sync_state: State<'_, SyncState>,
) -> AppResult<SyncNowResult> {
    let engine = sync_state
        .engine_snapshot()?
        .ok_or_else(|| AppError::Other("sync is not enabled on this device".into()))?;
    let result = engine.tick_with_progress(&db, Some(&app));
    let _ = tauri::Emitter::emit(&app, "sync-initial-tick-done", ());
    Ok(result?.into())
}

/// Manually trigger a compaction of the device's own log. Folds the
/// existing snapshot + every log event into a fresh snapshot, then
/// truncates the log. Idempotent — pressing the button on an already-
/// compacted log returns `events_folded = 0`.
///
/// Returns an error when sync isn't enabled in this process — the
/// settings UI surfaces it as a toast.
#[tauri::command(async)]
pub fn sync_compact(
    sync_state: State<'_, SyncState>,
    db: State<'_, Db>,
) -> AppResult<SyncCompactResult> {
    let engine = sync_state
        .engine_snapshot()?
        .ok_or_else(|| AppError::Other("sync is not enabled on this device".into()))?;
    let report = snapshot::compact_own_log(&engine.shared_dir, &engine.own_log, &db)?;
    Ok(report.into())
}

/// Remove a peer device's footprint from the shared folder. Deletes
/// the peer's manifest, event log, and snapshot. Used by the settings
/// UI's per-device trash button to clean up orphaned entries (e.g. an
/// uninstalled app whose UUID is still publishing a stale `last_seen`).
///
/// Idempotent — re-deleting an already-removed peer returns Ok. No-op
/// when the device_uuid matches the local device (defense in depth;
/// the UI doesn't render self in the peer list to begin with).
///
/// Resolves the shared dir the same way `sync_status` does so the
/// command works whether or not the engine is currently booted in this
/// process. Returns an error only when no shared dir can be resolved
/// (iCloud unavailable AND no recorded marker).
#[tauri::command]
pub async fn sync_remove_peer(
    app: AppHandle,
    device_uuid: String,
    // Cloud drive only: the user confirmed removing a device whose data is
    // too large to read here (it can never reach this library).
    delete_unreadable: Option<bool>,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
) -> AppResult<()> {
    // On a cloud-drive device the files also go from the drive, in the
    // transfer's own order.
    if sync::migration::is_webdav(&local.0) {
        return super::remote_sync::remove_peer(
            &app,
            &device_uuid,
            delete_unreadable.unwrap_or(false),
        )
        .await;
    }
    let shared_dir = sync::migration::recorded_usable_sync_dir(&local.0)
        .ok_or_else(|| AppError::Other("SYNC_FOLDER_NOT_CONFIGURED".into()))?;
    peers::delete_peer(&shared_dir, &device_uuid, &device.device_uuid)
}

// ---------------------------------------------------------------------------
// Helpers — kept private to this module since they're only used here.
// ---------------------------------------------------------------------------

/// Snapshot the current local DB into `<shared>/logs/<uuid>.snapshot.json`
/// so peers can bootstrap from it. Called by `sync_enable` for both
/// first-time enable and re-enable after disable.
///
/// Why on every enable, not just first-time:
/// - **First-time enable.** The local DB has every book/highlight/chat
///   the user ever created locally; sync was off when they were
///   written, so no `book.import` / `highlight.add` events exist for
///   those rows. Without a snapshot, peers see an empty library.
/// - **Re-enable after disable.** During disable, `should_queue` is
///   off in `SyncWriter`, so any rows the user added or edited while
///   sync was off never made it into the outbox. A fresh snapshot
///   captures that delta and republishes it.
///
/// The snapshot replaces the previous one. Peers detect a new
/// `snapshot.id` and apply it via `apply_peer` — idempotent under the
/// LWW + tombstone rules in `merge.rs`, so this is safe even when
/// peers have already seen most of the entities individually.
fn publish_bootstrap_snapshot(db: &Db, shared_dir: &Path, device_uuid: &str) -> AppResult<()> {
    let path = shared_dir
        .join("logs")
        .join(format!("{device_uuid}.snapshot.json"));
    let conn = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
    let snap = Snapshot::from_legacy_db(&conn, device_uuid)?;
    snap.write_atomic(&path)?;
    Ok(())
}

/// Upload pause and own sync-data size for `sync_status`. The settings page
/// calls it on open, so it only reads file sizes and the log's in-memory
/// compaction health: never a snapshot's content, never a database dump.
///
/// While uploads are paused because the snapshot is too large, the size is
/// that of the refused snapshot. The one on disk is the older, smaller one,
/// and showing it would understate how far over the limit the data is.
fn sync_data_status(
    shared_dir: Option<&Path>,
    device_uuid: &str,
    own_log: Option<&EventLog>,
) -> (Option<&'static str>, Option<u64>) {
    let pause = own_log.and_then(snapshot::upload_pause);
    let reason = pause.map(|p| match p {
        snapshot::UploadPause::SnapshotTooLarge { .. } => "too_large",
        snapshot::UploadPause::CompactionFailing => "compaction_failed",
    });
    if let Some(snapshot::UploadPause::SnapshotTooLarge { snapshot_bytes }) = pause {
        return (reason, Some(snapshot_bytes));
    }
    let Some(shared_dir) = shared_dir else {
        return (reason, None);
    };
    let logs = shared_dir.join("logs");
    let size = |name: String| fs::metadata(logs.join(name)).map(|m| m.len()).unwrap_or(0);
    let bytes = size(format!("{device_uuid}.snapshot.json")) + size(format!("{device_uuid}.jsonl"));
    (reason, Some(bytes))
}

fn count_local_outbox(db: &Db) -> AppResult<i64> {
    let conn = db.reader();
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
        .unwrap_or(0);
    Ok(n)
}

/// Peers whose snapshot could not be read on the last tick: reason and since.
fn read_snapshot_problems(db: &Db) -> AppResult<std::collections::HashMap<String, (String, i64)>> {
    let conn = db.reader();
    let mut stmt = conn.prepare(
        "SELECT peer_device, snapshot_problem, snapshot_problem_since
         FROM _replay_state WHERE snapshot_problem IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            (
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?.unwrap_or(0),
            ),
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn read_last_replay_at(db: &Db) -> AppResult<Option<i64>> {
    let conn = db.reader();
    let v: Option<i64> = conn
        .query_row("SELECT MAX(updated_at) FROM _replay_state", [], |r| {
            r.get(0)
        })
        .ok()
        .flatten();
    Ok(v)
}

struct DisableCopyProgressEmitter {
    app: Option<AppHandle>,
    copied: usize,
    total: usize,
}

impl DisableCopyProgressEmitter {
    fn new(app: Option<AppHandle>, total: usize) -> Self {
        Self {
            app,
            copied: 0,
            total,
        }
    }

    fn emit(&self, phase: &str, current: Option<String>) {
        if let Some(app) = self.app.as_ref() {
            let _ = app.emit(
                "sync-disable-progress",
                SyncDisableProgress {
                    phase: phase.to_string(),
                    copied: self.copied,
                    total: self.total,
                    current,
                },
            );
        }
    }

    fn complete(&mut self, phase: &str, current: Option<String>) {
        self.copied = self.copied.saturating_add(1).min(self.total);
        self.emit(phase, current);
    }
}

fn copy_disable_files_with_progress(app: &AppHandle, jobs: &[(PathBuf, PathBuf)]) -> AppResult<()> {
    let total = jobs.iter().try_fold(0usize, |acc, (src, _)| {
        count_copy_entries(src).map(|n| acc + n)
    })?;
    log::info!("sync_disable: copy-back total_files={total}");
    let mut progress = DisableCopyProgressEmitter::new(Some(app.clone()), total);
    progress.emit("preparing", None);
    for (src, dst) in jobs {
        copy_dir_contents_with_progress(src, dst, Some(&mut progress))?;
    }
    progress.emit("done", None);
    log::info!(
        "sync_disable: copy-back finished copied_files={} total_files={}",
        progress.copied,
        progress.total
    );
    Ok(())
}

fn count_copy_entries(src: &Path) -> AppResult<usize> {
    if !src.exists() {
        return Ok(0);
    }
    let mut total = 0usize;
    for entry in fs::read_dir(src)? {
        let _ = entry?;
        total += 1;
    }
    Ok(total)
}

fn display_file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(String::from)
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// True when `name` matches the iCloud-evicted-placeholder pattern
/// `.<realname>.icloud`. macOS replaces the contents of an evicted
/// file with a tiny stub at this name; the real file disappears from
/// `read_dir` until a download is triggered. Treating placeholders as
/// "the file is here, just not downloaded" is what keeps the sync
/// disable/re-enable cycle from clobbering local copies.
fn is_icloud_placeholder(name: &std::ffi::OsStr) -> bool {
    match name.to_str() {
        Some(s) => s.starts_with('.') && s.ends_with(".icloud"),
        None => false,
    }
}

/// Move every entry under `src` into `dst`, creating `dst` if needed.
/// Renames within the same filesystem, falls back to copy + remove
/// across filesystems. Skipped when `src` doesn't exist.
///
/// **iCloud placeholder handling:** for every source entry we also
/// check whether `dst` holds either the real file OR an evicted
/// placeholder (`<dst>/.foo.epub.icloud` for `<src>/foo.epub`). If
/// either is present we skip the move. Without this check, an evicted
/// peer file at `dst/.foo.epub.icloud` made `dst/foo.epub` look
/// missing, so `move_dir_contents` clobbered our real local copy on
/// top of the placeholder — local lost the file, iCloud kept the
/// placeholder + the now-moved real file. The smoke test caught
/// exactly this against a 1.1G iCloud library with evicted contents.
fn move_dir_contents(src: &Path, dst: &Path) -> AppResult<()> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let target = dst.join(entry.file_name());
        if target.exists() {
            // Don't clobber peer-imported books that already share a
            // filename with ours (rare; UUID-suffixed filenames make
            // this unlikely).
            continue;
        }
        if let Some(p) = crate::icloud::icloud_placeholder_path(&target) {
            if p.exists() {
                // Evicted iCloud placeholder lives at `.<name>.icloud`;
                // the real entry isn't present at the destination but
                // logically the file IS there from iCloud's view. Skip
                // so we don't move our real local copy on top of the
                // placeholder and lose it from local.
                continue;
            }
        }
        if let Err(rename_err) = fs::rename(entry.path(), &target) {
            // Cross-device rename → copy then remove.
            fs::copy(entry.path(), &target)?;
            if let Err(e) = fs::remove_file(entry.path()) {
                log::warn!(
                    "sync_enable: failed to remove source after copy ({}): {e} (rename err: {rename_err})",
                    entry.path().display()
                );
            }
        }
    }
    Ok(())
}

pub(crate) fn reconcile_local_blobs_to_ubiquity(
    local_dir: &Path,
    shared_dir: &Path,
) -> AppResult<()> {
    move_dir_contents(&local_dir.join("books"), &shared_dir.join("books"))?;
    move_dir_contents(&local_dir.join("covers"), &shared_dir.join("covers"))?;
    move_dir_contents(&local_dir.join("sources"), &shared_dir.join("sources"))?;
    move_dir_contents(
        &local_dir.join("imported-fonts"),
        &shared_dir.join("imported-fonts"),
    )?;
    Ok(())
}

/// Copy every entry from `src` to `dst`, replacing incomplete or stale copies. Skipped
/// when `src` doesn't exist.
///
/// **iCloud placeholder handling:** evicted iCloud entries appear in
/// `read_dir` as tiny stub files named `.<realname>.icloud`. Copying
/// the stub to local would silently corrupt the local copy — the user
/// would then open what looks like a book and get unreadable bytes.
/// We detect placeholders, trigger iCloud download for their real file,
/// wait for materialization, then copy the real bytes.
///
/// Returning Err is load-bearing for `sync_disable`: the caller's `?`
/// aborts before the marker removal / `data_dir` repoint, so sync
/// stays on if iCloud cannot materialize a file within the bounded wait.
/// Without this, disable would silently finish with `data_dir` pointing
/// at local while some books were only in iCloud — making them
/// unreachable until re-enable. PR #190's fifth review pass caught the
/// silent-skip path.
#[cfg(test)]
fn copy_dir_contents(src: &Path, dst: &Path) -> AppResult<()> {
    copy_dir_contents_with_progress(src, dst, None)
}

fn copy_dir_contents_with_progress(
    src: &Path,
    dst: &Path,
    mut progress: Option<&mut DisableCopyProgressEmitter>,
) -> AppResult<()> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_icloud_placeholder(&name) {
            // A stray file named `.icloud` names nothing to bring back: skip
            // it rather than abort the whole copy-back.
            let Some(real) = icloud_real_from_placeholder(src, name) else {
                log::warn!(
                    "skipping invalid iCloud placeholder under {}",
                    src.display()
                );
                continue;
            };
            let file_name = real.file_name().ok_or_else(|| {
                AppError::Other(format!("invalid iCloud file path: {}", real.display()))
            })?;
            let target = dst.join(file_name);
            if let Some(p) = progress.as_deref() {
                p.emit("downloading", Some(display_file_name(&real)));
            }
            trigger_download(&real);
            wait_for_icloud_file(&real)?;
            copy_one_disable_file(&real, &target, progress.as_deref_mut())?;
            continue;
        }
        copy_one_disable_file(&entry.path(), &dst.join(&name), progress.as_deref_mut())?;
    }
    Ok(())
}

fn copy_one_disable_file(
    src: &Path,
    dst: &Path,
    progress: Option<&mut DisableCopyProgressEmitter>,
) -> AppResult<()> {
    let name = display_file_name(src);
    if disable_files_match(src, dst)? {
        if let Some(p) = progress {
            p.complete("skipped", Some(name));
        }
        return Ok(());
    }
    if let Some(p) = progress.as_deref() {
        p.emit("copying", Some(name.clone()));
    }
    atomic_copy_disable_file(src, dst, |source, temporary| {
        std::io::copy(&mut fs::File::open(source)?, temporary)
    })?;
    if let Some(p) = progress {
        p.complete("copying", Some(name));
    }
    Ok(())
}

// Existence and length cannot distinguish a complete copy from an interrupted
// or stale one. Keep memory bounded even for large PDFs.
fn disable_files_match(src: &Path, dst: &Path) -> std::io::Result<bool> {
    let mut source = fs::File::open(src)?;
    let mut destination = match fs::File::open(dst) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let mut remaining = source.metadata()?.len();
    if remaining != destination.metadata()?.len() {
        return Ok(false);
    }
    let mut source_buffer = [0; 64 * 1024];
    let mut destination_buffer = [0; 64 * 1024];
    while remaining > 0 {
        let count = remaining.min(source_buffer.len() as u64) as usize;
        source.read_exact(&mut source_buffer[..count])?;
        destination.read_exact(&mut destination_buffer[..count])?;
        if source_buffer[..count] != destination_buffer[..count] {
            return Ok(false);
        }
        remaining -= count as u64;
    }
    Ok(source.read(&mut source_buffer[..1])? == 0
        && destination.read(&mut destination_buffer[..1])? == 0)
}

fn atomic_copy_disable_file(
    src: &Path,
    dst: &Path,
    copy: impl FnOnce(&Path, &mut fs::File) -> std::io::Result<u64>,
) -> AppResult<()> {
    let parent = dst
        .parent()
        .ok_or_else(|| AppError::Other(format!("invalid local copy path: {}", dst.display())))?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    copy(src, temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    if !disable_files_match(src, temporary.path())? {
        return Err(AppError::Other(format!(
            "Cannot disable sync: copied file failed verification: {}",
            src.display()
        )));
    }
    temporary.persist(dst).map_err(|error| error.error)?;
    Ok(())
}

// Test seam for the iCloud download trigger. The materialization test
// installs a hook here so the "downloaded" file appears in response to
// the wait loop's own trigger calls — deterministic, instead of a
// background thread racing the (test-shortened) wait deadline on a
// loaded CI runner.
#[cfg(test)]
type DownloadTrigger = Box<dyn FnMut(&Path)>;

#[cfg(test)]
thread_local! {
    static TEST_DOWNLOAD_TRIGGER: std::cell::RefCell<Option<DownloadTrigger>> =
        const { std::cell::RefCell::new(None) };
}

fn trigger_download(path: &Path) {
    #[cfg(test)]
    {
        let hooked = TEST_DOWNLOAD_TRIGGER.with(|hook| match hook.borrow_mut().as_mut() {
            Some(hook) => {
                hook(path);
                true
            }
            None => false,
        });
        if hooked {
            return;
        }
    }
    crate::icloud::trigger_download_file(path);
}

fn wait_for_icloud_file(path: &Path) -> AppResult<()> {
    let started = Instant::now();
    log::info!(
        "sync_disable: waiting for iCloud download file={}",
        display_file_name(path)
    );
    while !path.exists() {
        if started.elapsed() >= DISABLE_COPY_PLACEHOLDER_TIMEOUT {
            log::warn!(
                "sync_disable: iCloud download timed out file={} elapsed_ms={}",
                display_file_name(path),
                started.elapsed().as_millis()
            );
            return Err(AppError::Other(format!(
                "Cannot disable sync: iCloud has not downloaded {} yet. Downloads have been triggered; try again once iCloud finishes.",
                path.display(),
            )));
        }
        trigger_download(path);
        thread::sleep(DISABLE_COPY_PLACEHOLDER_POLL);
    }
    log::info!(
        "sync_disable: iCloud download materialized file={} elapsed_ms={}",
        display_file_name(path),
        started.elapsed().as_millis()
    );
    Ok(())
}

/// `<dir>/.foo.epub.icloud` → `<dir>/foo.epub`. None when the
/// filename doesn't match the placeholder pattern.
fn icloud_real_from_placeholder(
    parent: &Path,
    placeholder_name: std::ffi::OsString,
) -> Option<PathBuf> {
    let s = placeholder_name.to_str()?;
    if !s.starts_with('.') || !s.ends_with(".icloud") {
        return None;
    }
    // A bare `.icloud` satisfies the pattern but wraps no file name; slicing
    // it would index `1..0` and panic.
    let real = s
        .get(1..s.len() - ".icloud".len())
        .filter(|s| !s.is_empty())?;
    Some(parent.join(real))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn stop_for_reset_turns_sync_off_and_leaves_the_shared_folder_alone() {
        let tmp = TempDir::new().unwrap();
        let local = tmp.path().join("local");
        let shared = tmp.path().join("shared");
        fs::create_dir_all(&local).unwrap();
        fs::create_dir_all(shared.join("books")).unwrap();
        fs::write(shared.join("books/a.epub"), b"book").unwrap();
        sync::migration::write_sync_settings(&local, Some(&shared)).unwrap();

        let writer = SyncWriter::new("dev-reset".into());
        let log = EventLog::open(&shared.join("logs/dev-reset.jsonl"), "dev-reset", false).unwrap();
        writer.set_log(Some(Arc::new(log)));
        writer.set_should_queue(true);
        let state = SyncState::new(None, None);

        stop_for_reset(&local, &writer, &state).unwrap();

        assert!(!sync::migration::is_sync_enabled(&local));
        assert!(!writer.is_sync_enabled());
        assert!(state.engine_snapshot().unwrap().is_none());
        assert_eq!(fs::read(shared.join("books/a.epub")).unwrap(), b"book");
        // Idempotent: a second press after a failed relaunch is harmless.
        stop_for_reset(&local, &writer, &state).unwrap();
    }

    #[test]
    fn move_dir_contents_skips_missing_src() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        move_dir_contents(&src, &dst).unwrap();
        assert!(
            !dst.exists(),
            "dst should not be created when src is missing"
        );
    }

    #[test]
    fn move_dir_contents_moves_files() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.epub"), b"a").unwrap();
        fs::write(src.join("b.epub"), b"b").unwrap();

        move_dir_contents(&src, &dst).unwrap();
        assert!(dst.join("a.epub").exists());
        assert!(dst.join("b.epub").exists());
        assert!(!src.join("a.epub").exists());
        assert!(!src.join("b.epub").exists());
    }

    #[test]
    fn move_dir_contents_skips_clashing_files() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("a.epub"), b"local").unwrap();
        fs::write(dst.join("a.epub"), b"peer").unwrap();

        move_dir_contents(&src, &dst).unwrap();
        // Existing dst entry is preserved; src entry is left untouched
        // because we don't overwrite peers' files.
        assert_eq!(fs::read(dst.join("a.epub")).unwrap(), b"peer");
        assert!(src.join("a.epub").exists());
    }

    /// Regression for the smoke-test finding: a file present at `dst`
    /// only as an iCloud-evicted placeholder (`<dst>/.foo.epub.icloud`)
    /// should make `move_dir_contents` skip the matching `src` entry,
    /// not move it on top of the placeholder. Before this fix, the
    /// re-enable cycle on a real iCloud library moved 5 local files
    /// into iCloud (which still had them as placeholders), leaving
    /// local without those files and iCloud holding both the
    /// placeholder and the moved real copy.
    #[test]
    fn move_dir_contents_skips_when_icloud_placeholder_at_dst() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("local");
        let dst = tmp.path().join("icloud");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("real.epub"), b"local-real-content").unwrap();
        fs::write(dst.join(".real.epub.icloud"), b"icloud-stub").unwrap();

        move_dir_contents(&src, &dst).unwrap();

        assert!(
            src.join("real.epub").exists(),
            "src must keep the real file when dst has only an iCloud placeholder",
        );
        assert!(
            dst.join(".real.epub.icloud").exists(),
            "the iCloud placeholder must remain at dst",
        );
        assert!(
            !dst.join("real.epub").exists(),
            "we must not have moved the real file on top of the placeholder",
        );
    }

    /// Regression for the same smoke-test finding, copy direction:
    /// an iCloud-evicted entry in `src` (`.foo.epub.icloud`) is a
    /// stub, not real content. Copying it as if it were the real file
    /// would silently corrupt the local library. If iCloud never
    /// materializes the real file, disable must still abort Phase 1
    /// (markers stay, `data_dir` stays at iCloud) instead of finishing
    /// with books only in iCloud and the app resolving against local.
    #[test]
    fn copy_dir_contents_returns_err_on_icloud_placeholder_entries() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("icloud");
        let dst = tmp.path().join("local");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("good.epub"), b"good").unwrap();
        fs::write(src.join(".evicted.epub.icloud"), b"stub").unwrap();

        let result = copy_dir_contents(&src, &dst);
        assert!(
            result.is_err(),
            "must Err when placeholders are present so disable aborts cleanly",
        );

        // `read_dir` order is filesystem-dependent; this test only
        // requires that the placeholder stub is never copied under
        // either name before the operation aborts.
        assert!(
            !dst.join(".evicted.epub.icloud").exists(),
            "placeholder stub must not be copied to local — that'd masquerade as the real file",
        );
        assert!(
            !dst.join("evicted.epub").exists(),
            "no fake real file should land at the translated name either",
        );
    }

    /// The real file materializes via the download-trigger test seam:
    /// absent on the first trigger (the one before the wait), written on
    /// the second (the wait loop's first poll). That forces at least one
    /// wait-loop iteration with no wall-clock race — the old version
    /// wrote the file from a sleeping thread, which lost against the
    /// test-shortened wait deadline on loaded CI runners.
    #[test]
    fn copy_dir_contents_waits_for_icloud_placeholder_materialization() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("icloud");
        let dst = tmp.path().join("local");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join(".evicted.epub.icloud"), b"stub").unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("evicted.epub"), b"stale copy").unwrap();

        let real = src.join("evicted.epub");
        let real_for_hook = real.clone();
        let mut trigger_calls = 0u32;
        TEST_DOWNLOAD_TRIGGER.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |_path| {
                trigger_calls += 1;
                if trigger_calls == 2 {
                    fs::write(&real_for_hook, b"downloaded").unwrap();
                }
            }));
        });

        let result = copy_dir_contents(&src, &dst);
        TEST_DOWNLOAD_TRIGGER.with(|hook| hook.borrow_mut().take());

        result.unwrap();
        assert_eq!(fs::read(dst.join("evicted.epub")).unwrap(), b"downloaded");
        assert!(real.exists(), "copy-back must keep the iCloud source file");
    }

    /// A file literally named `.icloud` satisfies `is_icloud_placeholder`
    /// (starts with `.`, ends with `.icloud`) but names no real file. Slicing
    /// off both ends used to index `1..0` and panic, taking the whole
    /// sync-disable copy-back with it instead of reporting the bad entry.
    #[test]
    fn placeholder_with_empty_stem_is_rejected_instead_of_panicking() {
        let tmp = TempDir::new().unwrap();
        assert!(icloud_real_from_placeholder(tmp.path(), ".icloud".into()).is_none());
        assert_eq!(
            icloud_real_from_placeholder(tmp.path(), ".foo.epub.icloud".into()),
            Some(tmp.path().join("foo.epub")),
        );
    }

    #[test]
    fn is_icloud_placeholder_pattern_matching() {
        use std::ffi::OsStr;
        assert!(is_icloud_placeholder(OsStr::new(".foo.epub.icloud")));
        assert!(is_icloud_placeholder(OsStr::new(".x.icloud")));
        assert!(!is_icloud_placeholder(OsStr::new("foo.epub")));
        assert!(!is_icloud_placeholder(OsStr::new(".dotfile")));
        assert!(!is_icloud_placeholder(OsStr::new(".icloud.txt")));
    }

    #[test]
    fn copy_dir_contents_copies_files_and_keeps_src() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.epub"), b"a").unwrap();

        copy_dir_contents(&src, &dst).unwrap();
        assert!(dst.join("a.epub").exists());
        assert!(src.join("a.epub").exists(), "copy must not delete source");
    }

    #[test]
    fn disable_copy_replaces_partial_and_same_length_stale_destinations() {
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("source.epub");
        let destination = tmp.path().join("local.epub");
        fs::write(&source, b"complete book").unwrap();
        for stale in [b"partial".as_slice(), b"wrong content".as_slice()] {
            fs::write(&destination, stale).unwrap();
            copy_one_disable_file(&source, &destination, None).unwrap();
            assert_eq!(fs::read(&destination).unwrap(), b"complete book");
            assert_eq!(fs::read(&source).unwrap(), b"complete book");
        }
    }

    #[test]
    fn disable_copy_interruption_preserves_destination_and_retry_succeeds() {
        use std::io::Write;
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("source.epub");
        let destination = tmp.path().join("local.epub");
        fs::write(&source, b"complete book").unwrap();
        for previous in [None, Some(b"previous book".as_slice())] {
            if let Some(bytes) = previous {
                fs::write(&destination, bytes).unwrap();
            } else if destination.exists() {
                fs::remove_file(&destination).unwrap();
            }
            let result = atomic_copy_disable_file(&source, &destination, |_, temporary| {
                temporary.write_all(b"partial")?;
                Err(std::io::Error::other("injected interruption"))
            });
            assert!(result.is_err());
            assert_eq!(fs::read(&destination).ok().as_deref(), previous);
            assert_eq!(
                fs::read_dir(tmp.path()).unwrap().count(),
                1 + usize::from(previous.is_some())
            );
            copy_one_disable_file(&source, &destination, None).unwrap();
            assert_eq!(fs::read(&destination).unwrap(), b"complete book");
            assert_eq!(fs::read(&source).unwrap(), b"complete book");
        }
    }

    #[test]
    fn disable_copy_rejects_incomplete_success_before_publish() {
        use std::io::Write;
        let tmp = TempDir::new().unwrap();
        let source = tmp.path().join("source.epub");
        let destination = tmp.path().join("local.epub");
        fs::write(&source, b"complete book").unwrap();
        let result = atomic_copy_disable_file(&source, &destination, |_, temporary| {
            temporary.write_all(b"partial")?;
            Ok(7)
        });
        assert!(result.is_err());
        assert!(!destination.exists());
    }

    /// Regression for PR #193's review finding: enabling sync on a
    /// non-empty local library must publish a snapshot so peers can
    /// see the existing rows. Without this, the user toggles sync on
    /// and other devices see an empty library — every book they ever
    /// imported locally stays invisible to peers.
    ///
    /// We test the snapshot helper directly (bypassing the Tauri
    /// State plumbing) since the snapshot publish is the only
    /// behavior the regression covers; the rest of `sync_enable`
    /// (binary move, marker write, engine boot) is exercised by
    /// integration testing on a real iCloud account.
    #[test]
    fn publish_bootstrap_snapshot_publishes_existing_local_rows() {
        use crate::sync::snapshot::Snapshot;

        let tmp = TempDir::new().unwrap();
        let local = tmp.path().join("local");
        let shared = tmp.path().join("shared");
        fs::create_dir_all(&local).unwrap();
        fs::create_dir_all(shared.join("logs")).unwrap();

        // Seed a non-empty local library.
        let db = crate::db::Db::init(&local).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, status, progress,
                  created_at, updated_at, updated_by_device)
                 VALUES ('b1', 'Existing Book', 'Author', 'books/b1.epub',
                         'epub', 'unread', 0, 1000, 1000, 'self')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO highlights
                 (id, book_id, cfi_range, color, created_at, updated_at, updated_by_device)
                 VALUES ('h1', 'b1', 'cfi', 'yellow', 1000, 1000, 'self')",
                [],
            )
            .unwrap();
        }

        // Snapshot bootstrap.
        publish_bootstrap_snapshot(&db, &shared, "self").unwrap();

        // The snapshot must exist and round-trip onto a fresh peer DB
        // with the seeded rows visible — same path peer devices use
        // when they pick up the snapshot via `apply_peer`.
        let snap_path = shared.join("logs").join("self.snapshot.json");
        assert!(snap_path.exists());
        let snap = Snapshot::read_from(&snap_path).unwrap();

        let peer_dir = tmp.path().join("peer");
        fs::create_dir_all(&peer_dir).unwrap();
        let peer_db = crate::db::Db::init(&peer_dir).unwrap();
        {
            let mut conn = peer_db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            snap.apply_peer(&tx, "self").unwrap();
            tx.commit().unwrap();
        }
        let conn = peer_db.conn.lock().unwrap();
        let title: String = conn
            .query_row("SELECT title FROM books WHERE id = 'b1'", [], |r| r.get(0))
            .expect("peer should see the bootstrapped book");
        assert_eq!(title, "Existing Book");
        let n_hl: i64 = conn
            .query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_hl, 1, "peer should see the bootstrapped highlight");
    }

    /// Companion regression: re-enable after disable picks up edits
    /// the user made while sync was off. Sync_disable turns
    /// `should_queue` off, so events made while disabled don't
    /// accumulate in `_pending_publish` — without a fresh snapshot
    /// on re-enable they'd never reach peers.
    #[test]
    fn publish_bootstrap_snapshot_picks_up_edits_made_while_disabled() {
        use crate::sync::snapshot::Snapshot;

        let tmp = TempDir::new().unwrap();
        let local = tmp.path().join("local");
        let shared = tmp.path().join("shared");
        fs::create_dir_all(&local).unwrap();
        fs::create_dir_all(shared.join("logs")).unwrap();

        let db = crate::db::Db::init(&local).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, status, progress,
                  created_at, updated_at, updated_by_device)
                 VALUES ('b1', 'Pre-disable', 'Author', 'books/b1.epub',
                         'epub', 'unread', 0, 1000, 1000, 'self')",
                [],
            )
            .unwrap();
        }
        publish_bootstrap_snapshot(&db, &shared, "self").unwrap();
        let first_id = Snapshot::read_from(&shared.join("logs/self.snapshot.json"))
            .unwrap()
            .id;

        // Simulate edits made while sync was disabled — direct SQL,
        // no events emitted.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, status, progress,
                  created_at, updated_at, updated_by_device)
                 VALUES ('b2', 'Added while disabled', 'Author',
                         'books/b2.epub', 'epub', 'unread', 0, 2000, 2000, 'self')",
                [],
            )
            .unwrap();
        }

        // Re-enable.
        publish_bootstrap_snapshot(&db, &shared, "self").unwrap();
        let second = Snapshot::read_from(&shared.join("logs/self.snapshot.json")).unwrap();
        assert_ne!(second.id, first_id, "re-enable must mint a new snapshot id");

        // Apply on a peer; it should see both books.
        let peer_dir = tmp.path().join("peer");
        fs::create_dir_all(&peer_dir).unwrap();
        let peer_db = crate::db::Db::init(&peer_dir).unwrap();
        {
            let mut conn = peer_db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            second.apply_peer(&tx, "self").unwrap();
            tx.commit().unwrap();
        }
        let conn = peer_db.conn.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "peer should see both pre- and post-disable books");
    }

    /// The settings page calls `sync_status` on open, so the sync-data part
    /// must cost file sizes only. A FIFO where the snapshot lives blocks any
    /// read until something writes to it, so a call that read the snapshot's
    /// content would hang here instead of returning.
    #[cfg(unix)]
    #[test]
    fn sync_data_status_reads_sizes_never_the_snapshot() {
        let dir = tempfile::TempDir::new().unwrap();
        let logs = dir.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let fifo = logs.join("dev-a.snapshot.json");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(made.success());
        fs::write(logs.join("dev-a.jsonl"), vec![b'x'; 1234]).unwrap();

        let started = Instant::now();
        let (paused, bytes) = sync_data_status(Some(dir.path()), "dev-a", None);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(paused, None);
        assert_eq!(bytes, Some(1234), "log bytes plus a zero-length FIFO");
    }

    /// The pause reason and size come from the log's compaction health. While
    /// paused for size, the size is the refused snapshot's, not the files on
    /// disk; any other pause still reports the files.
    #[test]
    fn sync_data_status_reports_the_pause_and_the_refused_size() {
        let dir = tempfile::TempDir::new().unwrap();
        let logs = dir.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        fs::write(logs.join("dev-a.snapshot.json"), vec![b'{'; 100]).unwrap();
        let log = EventLog::open(&logs.join("dev-a.jsonl"), "dev-a", false).unwrap();
        let shared = Some(dir.path());

        assert_eq!(
            sync_data_status(shared, "dev-a", Some(&log)),
            (None, Some(100))
        );

        log.compaction_health().upload_paused = true;
        assert_eq!(
            sync_data_status(shared, "dev-a", Some(&log)),
            (Some("compaction_failed"), Some(100))
        );

        log.compaction_health().refused_snapshot_bytes = Some(70_000_000);
        assert_eq!(
            sync_data_status(shared, "dev-a", Some(&log)),
            (Some("too_large"), Some(70_000_000))
        );
    }
}
