use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use ulid::Ulid;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::log::{EventLog, MAX_LOG_EVENTS, MAX_LOG_FILE_BYTES};
use crate::sync::merge;

use super::apply::dump_state;
use super::rows::{CompactReport, Snapshot};
use super::{
    COMPACT_AGE_THRESHOLD_MS, COMPACT_LOG_BYTE_THRESHOLD, COMPACT_LOG_EVENT_THRESHOLD,
    MAX_SNAPSHOT_BYTES, SNAPSHOT_SCHEMA_VERSION,
};

/// Wire form of a snapshot as written; see `Snapshot::stamped`. Field order
/// and names match `Snapshot`.
#[derive(serde::Serialize)]
pub(crate) struct StampedSnapshot<'a> {
    v: u32,
    device: &'a str,
    id: &'a str,
    generated_at: i64,
    /// Set only on an export imported as a peer ([`Snapshot::write_import_atomic`]).
    /// Information for a relay, never read by the merge. This struct is not in
    /// `compat_fingerprint` (only `snapshot/rows.rs` is): a header field that
    /// older readers must not skip needs a `sync::compat` entry by hand.
    #[serde(skip_serializing_if = "Option::is_none")]
    imported_by: Option<&'a str>,
    truncated_before: &'a Option<String>,
    state: &'a super::rows::SnapshotState,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_reader: Option<u32>,
    writer_v: u32,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    sections: std::collections::BTreeMap<String, super::rows::SectionWire>,
}

impl Snapshot {
    /// Atomic write — temp file, fsync, rename, parent-dir fsync.
    /// Crash-safe: when this returns, the snapshot's contents AND its
    /// new directory entry are both on disk. Without the parent-dir
    /// fsync, a power loss between `rename` and the next implicit
    /// directory flush can resurrect the previous snapshot at the
    /// path — which would silently corrupt compaction (the caller
    /// would proceed to truncate the source log against a snapshot
    /// that's no longer on disk).
    ///
    /// Refuses, before touching the disk, a snapshot larger than
    /// `MAX_SNAPSHOT_BYTES`: every reader (peers, and this device's next
    /// compaction reading its prior snapshot) rejects such a file, so writing
    /// it would replace a readable snapshot with an unreadable one and let
    /// compaction empty the log behind it. Refused, compaction fails and the
    /// log keeps its events.
    pub fn write_atomic(&self, path: &Path) -> AppResult<()> {
        self.write_atomic_capped(path, MAX_SNAPSHOT_BYTES)
    }

    pub(super) fn write_atomic_capped(&self, path: &Path, max_bytes: u64) -> AppResult<()> {
        match self.encode_capped(max_bytes)? {
            Ok(bytes) => write_bytes_atomic(path, &bytes),
            Err(len) => Err(snapshot_too_large(len, max_bytes)),
        }
    }

    /// [`Self::write_atomic`] for an export imported as a peer
    /// (`sync::transfer`): the header also says which device imported it
    /// (`imported_by`). A device relaying between iCloud and a cloud drive
    /// goes by it to tell which side the file lives on, as the derived id has
    /// no manifest. Header only: nothing in the merge reads it, and readers
    /// ignore keys they do not know.
    pub fn write_import_atomic(&self, path: &Path, importer: &str) -> AppResult<()> {
        let mut stamped = self.stamped();
        stamped.imported_by = Some(importer);
        let bytes = serde_json::to_vec(&stamped)
            .map_err(|e| AppError::Other(format!("snapshot serialize: {e}")))?;
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(snapshot_too_large(bytes.len() as u64, MAX_SNAPSHOT_BYTES));
        }
        write_bytes_atomic(path, &bytes)
    }

    /// The serialised snapshot, or `Err(len)` when it is over `max_bytes`.
    pub(crate) fn encode_capped(&self, max_bytes: u64) -> AppResult<Result<Vec<u8>, u64>> {
        let bytes = serde_json::to_vec(&self.stamped())
            .map_err(|e| AppError::Other(format!("snapshot serialize: {e}")))?;
        let len = bytes.len() as u64;
        Ok(if len > max_bytes { Err(len) } else { Ok(bytes) })
    }

    /// The snapshot as this build writes it: `v`, `min_reader` and `sections`
    /// come from what the state asks of a reader (`compat`), not from the
    /// fields on `self`, and `writer_v` is this build's version. Borrowed, so
    /// a large state is not copied.
    pub(crate) fn stamped(&self) -> StampedSnapshot<'_> {
        let req = crate::sync::compat::snapshot_requirement(&self.state);
        StampedSnapshot {
            v: req.v,
            device: &self.device,
            id: &self.id,
            generated_at: self.generated_at,
            imported_by: None,
            truncated_before: &self.truncated_before,
            state: &self.state,
            min_reader: (req.min_reader != req.v).then_some(req.min_reader),
            writer_v: SNAPSHOT_SCHEMA_VERSION,
            sections: crate::sync::compat::snapshot_wire_sections(&self.state)
                .into_iter()
                .map(|(name, req)| {
                    (
                        name,
                        super::rows::SectionWire {
                            v: req.v,
                            min_reader: (req.min_reader != req.v).then_some(req.min_reader),
                        },
                    )
                })
                .collect(),
        }
    }

    pub fn read_from(path: &Path) -> AppResult<Self> {
        let bytes = read_snapshot_bytes(path)?;
        serde_json::from_slice(&bytes).map_err(|e| AppError::Other(format!("snapshot parse: {e}")))
    }

    /// Like `read_from` but skips iCloud-evicted files and applies a
    /// timeout. Returns `None` when the file is evicted or the read
    /// exceeds `timeout`.
    ///
    /// `on_stall` / `on_success` callbacks let the caller track stalled
    /// paths and skip them on subsequent ticks. `on_thread_done` runs
    /// inside the spawned thread when `fs::read` completes — used for
    /// in-flight tracking.
    pub fn read_from_with_timeout(
        path: &Path,
        timeout: std::time::Duration,
        on_stall: impl FnOnce(&Path),
        on_success: impl FnOnce(&Path),
        on_thread_done: impl FnOnce() + Send + 'static,
    ) -> AppResult<Option<Self>> {
        use crate::icloud;
        if !path.exists() {
            if icloud::has_icloud_placeholder(path) {
                log::info!(
                    "sync: peer snapshot {} is iCloud-evicted — triggering download, skipping",
                    path.display(),
                );
                icloud::trigger_download_file(path);
            }
            return Ok(None);
        }
        let path_buf = path.to_path_buf();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = read_snapshot_bytes(&path_buf);
            on_thread_done();
            let _ = tx.send(result);
        });
        match rx.recv_timeout(timeout) {
            Ok(Ok(bytes)) => {
                on_success(path);
                let snap: Self = serde_json::from_slice(&bytes)
                    .map_err(|e| AppError::Other(format!("snapshot parse: {e}")))?;
                Ok(Some(snap))
            }
            Ok(Err(AppError::Io(e))) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Ok(Err(e)) => Err(e),
            Err(_) => {
                log::warn!(
                    "sync: timed out reading peer snapshot {} after {}s — backing off",
                    path.display(),
                    timeout.as_secs(),
                );
                on_stall(path);
                Ok(None)
            }
        }
    }
}

fn snapshot_too_large(len: u64, max_bytes: u64) -> AppError {
    AppError::Other(format!(
        "SYNC_SNAPSHOT_TOO_LARGE: snapshot is {len} bytes, over the {max_bytes}-byte limit readers accept; not written"
    ))
}

/// Temp file, fsync, rename, parent-dir fsync — see `Snapshot::write_atomic`.
fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("snapshot.json.tmp");
    let mut f = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)?;
    fsync_parent_dir(path)?;
    Ok(())
}

/// Why this device's edits are not reaching other devices right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadPause {
    /// Compaction refused a snapshot over `MAX_SNAPSHOT_BYTES`;
    /// `snapshot_bytes` is the size of the refused one.
    SnapshotTooLarge { snapshot_bytes: u64 },
    /// Compaction failed for another reason.
    CompactionFailing,
}

/// The upload pause on `log`, from its in-memory compaction health. Reads no
/// file.
pub fn upload_pause(log: &EventLog) -> Option<UploadPause> {
    let health = log.compaction_health();
    if !health.upload_paused {
        return None;
    }
    Some(match health.refused_snapshot_bytes {
        Some(snapshot_bytes) => UploadPause::SnapshotTooLarge { snapshot_bytes },
        None => UploadPause::CompactionFailing,
    })
}

fn read_snapshot_bytes(path: &Path) -> AppResult<Vec<u8>> {
    let metadata = fs::metadata(path)?;
    if metadata.len() > MAX_SNAPSHOT_BYTES {
        return Err(AppError::Other(format!(
            "SYNC_SNAPSHOT_TOO_LARGE: snapshot exceeds {MAX_SNAPSHOT_BYTES} byte limit: {}",
            path.display()
        )));
    }
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_SNAPSHOT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
        return Err(AppError::Other(format!(
            "SYNC_SNAPSHOT_TOO_LARGE: snapshot exceeds {MAX_SNAPSHOT_BYTES} byte limit: {}",
            path.display()
        )));
    }
    Ok(bytes)
}

/// Open the parent directory of `path` and `fsync` it. POSIX requires
/// this for a preceding `rename` to actually survive a power cut: the
/// data write + `fsync` makes the temp file durable, the rename
/// updates the in-memory directory, but the directory entry only
/// hits the disk when the directory itself is fsynced. Without it,
/// `compact_own_log` could leave the empty log entry durable while
/// the snapshot's new directory entry is still in cache, dropping
/// every event the log held.
///
/// Best-effort no-op on Windows — we don't ship sync there in v1, and
/// `File::open(parent)` on a directory has different semantics that
/// would need a separate `CreateFileW` path.
#[cfg(unix)]
fn fsync_parent_dir(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        let dir = fs::File::open(parent)?;
        dir.sync_all()?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn fsync_parent_dir(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

// ---------------------------------------------------------------------------
// Compaction — fold prior snapshot + log into a fresh snapshot, truncate log.
// ---------------------------------------------------------------------------

/// True when the device's own log meets any compaction threshold:
/// size > 2 MB, > 5000 events, or last snapshot is older than 30 days
/// (and the log has at least one event to fold). Cheap — only `stat`s
/// the log + reads the snapshot header, never the full event stream.
///
/// `false` when the log doesn't exist yet (fresh enable, no events
/// emitted) or every threshold is below the limit.
pub fn should_compact(shared_dir: &Path, device: &str) -> bool {
    let log_path = shared_dir.join("logs").join(format!("{device}.jsonl"));
    let snap_path = shared_dir
        .join("logs")
        .join(format!("{device}.snapshot.json"));

    let Ok(meta) = fs::metadata(&log_path) else {
        return false;
    };
    if meta.len() > COMPACT_LOG_BYTE_THRESHOLD {
        return true;
    }

    // Cheap line count via byte scan — avoids deserializing every event
    // just to decide whether compaction is needed.
    let log_lines =
        count_lines_bounded(&log_path, COMPACT_LOG_EVENT_THRESHOLD + 1).unwrap_or_default();
    if log_lines > COMPACT_LOG_EVENT_THRESHOLD {
        return true;
    }
    if log_lines == 0 {
        return false;
    }

    // The age trigger only applies when a snapshot exists. The
    // first-snapshot case is owned by `sync_enable` /
    // `migration::run_migration`; if neither has run yet, compaction
    // staying out of the way is the right move (compacting an empty
    // pre-bootstrap state would just publish a snapshot of nothing).
    if let Ok(snap) = Snapshot::read_from(&snap_path) {
        let now = chrono::Utc::now().timestamp_millis();
        if now - snap.generated_at > COMPACT_AGE_THRESHOLD_MS {
            return true;
        }
    }

    false
}

fn count_lines_bounded(path: &Path, stop_after: usize) -> std::io::Result<usize> {
    let mut file = fs::File::open(path)?;
    let mut buffer = [0_u8; 16 * 1024];
    let mut lines = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(lines);
        }
        lines += buffer[..read].iter().filter(|byte| **byte == b'\n').count();
        if lines >= stop_after {
            return Ok(lines);
        }
    }
}

/// Compact the device's own log: fold this device's local view, the
/// existing snapshot and every event currently in the log into a fresh
/// snapshot, then truncate the log to events past the new watermark
/// (typically empty).
///
/// The fold starts from `db`'s synced tables (the same dump
/// `Snapshot::from_legacy_db` publishes, minus cover blobs). Own events
/// routinely touch rows another device created: reading progress on a
/// peer's book, a highlight in it, a recolour of a peer's highlight.
/// Folding them into an empty database dropped the updates (the target
/// row is not there, so the `UPDATE` matched nothing) and failed the
/// whole compaction on inserts (the parent row is not there, so the
/// foreign key rejects them). Either way the edit could only reach a
/// device that catches up later through the log, and the log is what
/// compaction truncates. Seeding with the local view gives every event
/// its target; the prior snapshot and the log events are still folded
/// on top, so an event the local database somehow lacks is not lost
/// either. All three are merged with the same last-writer-wins rules
/// peers use, so the order does not matter.
///
/// The local dump is read before the log lock is taken and the reader
/// connection is released straight away, so neither frontend reads nor
/// writers wait on the iCloud write below. A local write that lands
/// after the dump appends its event after the new watermark, so peers
/// still replay it from the log.
///
/// Concurrency: the read-fold-write-truncate sequence runs inside
/// `EventLog::with_locked_log`, so concurrent `append`s from
/// `SyncWriter` block until compaction finishes. Compaction is rare
/// (every few minutes/days at most) so the brief stall is fine.
///
/// Idempotent: running compaction twice on an unchanged log is a
/// no-op the second time (log is already empty after the first run).
pub fn compact_own_log(
    shared_dir: &Path,
    log_handle: &EventLog,
    db: &Db,
) -> AppResult<CompactReport> {
    let snap_path = shared_dir
        .join("logs")
        .join(format!("{}.snapshot.json", log_handle.device()));
    attempt_compaction(&snap_path, log_handle, db)
}

/// From this many failures in a row the log line is an error: the own log
/// is no longer being trimmed, and once it passes the peer read caps this
/// device's edits stop reaching other devices.
const FAILURES_BEFORE_ERROR: u32 = 3;

/// After a failed compaction, how long the outbox flush skips its own
/// attempts. Every local write wakes the flush, and an attempt dumps the
/// whole library, so a compaction that keeps failing would otherwise cost a
/// full dump (and an error line) per page turn. The tick still tries on its
/// own schedule, and so does the settings button.
const FLUSH_RETRY_AFTER: Duration = Duration::from_secs(60);

/// Run one compaction of `log_handle` and keep its health up to date: count
/// the attempt, reset the streak on success, and on failure log the reason
/// with how many failed in a row, so the app log says why the own log is not
/// shrinking. No UI — this is the sync diagnostics the log already carries.
fn attempt_compaction(
    snap_path: &Path,
    log_handle: &EventLog,
    db: &Db,
) -> AppResult<CompactReport> {
    {
        let mut health = log_handle.compaction_health();
        health.attempts += 1;
        // Set again by `fold_log_into_snapshot` if this attempt is refused.
        health.refused_snapshot_bytes = None;
    }
    let result = fold_log_into_snapshot(snap_path, log_handle, db);
    let mut health = log_handle.compaction_health();
    match &result {
        Ok(_) => {
            health.failures_in_a_row = 0;
            health.last_failure = None;
            health.upload_paused = false;
        }
        Err(e) => {
            health.failures_in_a_row += 1;
            health.last_failure = Some(Instant::now());
            let in_a_row = health.failures_in_a_row;
            if in_a_row >= FAILURES_BEFORE_ERROR {
                log::error!(
                    "sync: compaction failed ({in_a_row} in a row, own log is not shrinking): {e}"
                );
            } else {
                log::warn!("sync: compaction failed ({in_a_row} in a row): {e}");
            }
        }
    }
    result
}

/// Snapshot path that belongs to `log`: `<shared>/logs/<device>.jsonl` sits
/// next to `<shared>/logs/<device>.snapshot.json`.
fn snapshot_path_beside(log: &EventLog) -> PathBuf {
    log.path()
        .with_file_name(format!("{}.snapshot.json", log.device()))
}

/// Largest batch the outbox flush hands to one append, in bytes. Half the
/// byte threshold, so one batch on top of an empty log never trips it.
pub const MAX_APPEND_BATCH_BYTES: u64 = COMPACT_LOG_BYTE_THRESHOLD / 2;
/// Largest batch the outbox flush hands to one append, in events.
pub const MAX_APPEND_BATCH_EVENTS: usize = 1_000;

/// Make room in the own log for an append of `add_bytes` / `add_events`.
///
/// If the log plus the batch would cross a compaction threshold, compact
/// first — so however many events a command or a long offline stretch
/// queued, they reach the log in batches with compaction in between, and the
/// log stays near the thresholds, far under the caps peers read with.
///
/// After a failed compaction the flush does not try again for
/// `FLUSH_RETRY_AFTER`; it goes straight to the cap check below.
///
/// Returns `false` when the batch must not be appended now: compaction did
/// not bring the log far enough down and the append would push it past a
/// peer read cap (`MAX_LOG_FILE_BYTES` / `MAX_LOG_EVENTS`), which would make
/// every peer skip the whole file. The rows stay in the outbox for a later
/// try.
pub fn make_room_for_append(
    log_handle: &EventLog,
    db: &Db,
    add_bytes: u64,
    add_events: usize,
) -> AppResult<bool> {
    let path = log_handle.path();
    let bytes = log_bytes(path)?;
    // A missing log is empty; any other read error is reported, so the caller
    // appends nothing and the batch stays in the outbox.
    let lines = match count_lines_bounded(path, COMPACT_LOG_EVENT_THRESHOLD + 1) {
        Ok(n) => n,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(e.into()),
    };
    if lines == 0
        || (bytes + add_bytes <= COMPACT_LOG_BYTE_THRESHOLD
            && lines + add_events <= COMPACT_LOG_EVENT_THRESHOLD)
    {
        log_handle.compaction_health().upload_paused = false;
        return Ok(true);
    }

    let backing_off = log_handle
        .compaction_health()
        .last_failure
        .is_some_and(|at| at.elapsed() < FLUSH_RETRY_AFTER);
    if !backing_off {
        // A failure is logged by `attempt_compaction`; whether to append
        // anyway is decided on what is on disk afterwards, as after a success.
        let _ = attempt_compaction(&snapshot_path_beside(log_handle), log_handle, db);
    }

    let bytes = log_bytes(path)?;
    let lines = match count_lines_bounded(path, MAX_LOG_EVENTS + 1) {
        Ok(n) => n,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(e.into()),
    };
    let room = bytes + add_bytes <= MAX_LOG_FILE_BYTES && lines + add_events <= MAX_LOG_EVENTS;
    log_handle.compaction_health().upload_paused = !room;
    if !room && !backing_off {
        log::error!(
            "sync: own log is full ({bytes} bytes, {lines} events) and could not be compacted; queued events wait in the outbox"
        );
    }
    Ok(room)
}

fn log_bytes(path: &Path) -> AppResult<u64> {
    match fs::metadata(path) {
        Ok(m) => Ok(m.len()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e.into()),
    }
}

fn fold_log_into_snapshot(
    snap_path: &Path,
    log_handle: &EventLog,
    db: &Db,
) -> AppResult<CompactReport> {
    let local_state = {
        let conn = db.reader();
        dump_state(&conn)?
    };
    let device = log_handle.device().to_string();
    let snap_path = snap_path.to_path_buf();

    let pre_log_size = fs::metadata(log_handle.path())
        .map(|m| m.len() as i64)
        .unwrap_or(0);
    let pre_snap_size = fs::metadata(&snap_path)
        .map(|m| m.len() as i64)
        .unwrap_or(0);

    let report = log_handle.with_locked_log(|log_path, events| {
        if events.is_empty() {
            return Ok(CompactReport::default());
        }

        // Fold the local view + the prior snapshot (if any) + every log
        // event into a fresh in-memory DB, then dump as the new
        // snapshot. Same engine peers use for snapshots and events —
        // guarantees the snapshot reflects the same state a peer would
        // compute.
        let prior = if snap_path.exists() {
            Some(Snapshot::read_from(&snap_path)?)
        } else {
            None
        };

        let local = Snapshot {
            v: SNAPSHOT_SCHEMA_VERSION,
            device: device.clone(),
            id: Ulid::new().to_string(),
            generated_at: chrono::Utc::now().timestamp_millis(),
            truncated_before: None,
            state: local_state,
            min_reader: None,
            writer_v: None,
            sections: Default::default(),
        };

        let mut conn = Connection::open_in_memory()?;
        Db::run_migrations_on_scratch(&conn)?;
        {
            let tx = conn.transaction()?;
            local.apply_peer(&tx, &device)?;
            if let Some(s) = &prior {
                // `apply_peer` records a replay watermark for `device`
                // and skips any later snapshot whose id sits below it.
                // Both snapshots are folded here under the same device
                // key, so the seed's fresh id would hide the prior one.
                // Watermarks mean nothing in this scratch database.
                tx.execute("DELETE FROM _replay_state", [])?;
                s.apply_peer(&tx, &device)?;
            }
            for ev in events {
                merge::apply_event(&tx, ev)?;
            }
            tx.commit()?;
        }
        let state = dump_state(&conn)?;

        // The new snapshot's watermark is the highest event id we
        // just folded. After truncation the log is empty, so any
        // peer reading the snapshot has no log tail to consume —
        // exactly the post-compaction invariant we want.
        let new_truncated = events
            .iter()
            .map(|e| e.id.clone())
            .max()
            .or_else(|| prior.as_ref().and_then(|s| s.truncated_before.clone()));

        let new_snap = Snapshot {
            v: SNAPSHOT_SCHEMA_VERSION,
            device: device.clone(),
            id: new_truncated
                .clone()
                .unwrap_or_else(|| Ulid::new().to_string()),
            generated_at: chrono::Utc::now().timestamp_millis(),
            truncated_before: new_truncated,
            state,
            min_reader: None,
            writer_v: None,
            sections: Default::default(),
        };
        // Step 1: durably commit the new snapshot. `write_atomic`
        // includes a parent-dir fsync — when it returns, the snapshot's
        // directory entry survives a power cut. THIS MUST HAPPEN
        // BEFORE the log is truncated; otherwise a crash window where
        // the empty-log rename is durable but the snapshot rename is
        // not loses every event the log held.
        let bytes = match new_snap.encode_capped(MAX_SNAPSHOT_BYTES)? {
            Ok(bytes) => bytes,
            Err(len) => {
                log_handle.compaction_health().refused_snapshot_bytes = Some(len);
                return Err(snapshot_too_large(len, MAX_SNAPSHOT_BYTES));
            }
        };
        write_bytes_atomic(&snap_path, &bytes)?;

        // Step 2: truncate the log. Atomic temp + rename + fsync of
        // the empty file AND the parent dir so the truncation itself
        // is durable. Without these fsyncs, a crash here can come
        // back with the old log contents — fine for correctness
        // (next compaction folds them again, idempotent) but breaks
        // the storage-reclamation contract this function is here to
        // provide.
        let tmp = log_path.with_extension("jsonl.tmp");
        let f = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, log_path)?;
        fsync_parent_dir(log_path)?;

        Ok(CompactReport {
            events_folded: events.len(),
            snapshot_written: true,
            bytes_freed: 0, // computed below
        })
    })?;

    if !report.snapshot_written {
        return Ok(report);
    }

    let post_log_size = fs::metadata(log_handle.path())
        .map(|m| m.len() as i64)
        .unwrap_or(0);
    let post_snap_size = fs::metadata(&snap_path)
        .map(|m| m.len() as i64)
        .unwrap_or(0);
    Ok(CompactReport {
        bytes_freed: (pre_log_size - post_log_size) - (post_snap_size - pre_snap_size),
        ..report
    })
}
