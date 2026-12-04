//! Append-only JSONL log per device.
//!
//! Lives at `<shared>/logs/<device-uuid>.jsonl`. One line per event.
//!
//! A single `Mutex<Inner>` covers both ULID allocation and the file append.
//! This is load-bearing: without it two concurrent appends can
//! generate IDs `id_A < id_B` but reach the file in the other order
//! (`id_B\nid_A\n`), which permanently hides `id_A` from
//! `read_after(last_id=id_B)`. Holding the lock across generation AND the
//! write keeps the on-disk order strictly monotonic with the ID order.
//!
//! `NSFileCoordinator` wrapping is opt-in via `use_coordinator`. It's only
//! meaningful when the file lives inside an iCloud ubiquity container —
//! elsewhere the coordinator has no presenters to notify, so it's just
//! overhead and (on some machines) a source of spurious
//! `NSFileWriteUnknownError`. Callers pass `true` only when sync is enabled
//! and writing to the iCloud path.

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Instant, SystemTime};

use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};

use super::compat::{self, Decision, Requirement};
use super::events::{is_supported_event_schema_version, Event, EventBody, EVENT_SCHEMA_VERSION};

pub const MAX_LOG_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_LOG_LINE_BYTES: usize = 256 * 1024;
pub const MAX_LOG_EVENTS: usize = 20_000;

pub struct EventLog {
    path: PathBuf,
    device: String,
    use_coordinator: bool,
    inner: Mutex<Inner>,
    compaction: Mutex<CompactionHealth>,
}

/// How compacting this log has been going, kept with the log because each
/// device compacts exactly one log. Read and written by
/// `sync::snapshot::compact`.
#[derive(Debug, Default)]
pub struct CompactionHealth {
    /// Compactions that failed back to back. Reset by a success.
    pub failures_in_a_row: u32,
    /// When the latest failure happened, so the outbox flush can wait a
    /// while before paying for another full attempt.
    pub last_failure: Option<Instant>,
    /// Every compaction started on this log, successful or not.
    pub attempts: u64,
    /// Size of the snapshot the latest attempt refused to write for being
    /// over `MAX_SNAPSHOT_BYTES`. `None` when the latest attempt succeeded or
    /// failed for another reason.
    pub refused_snapshot_bytes: Option<u64>,
    /// The outbox flush stopped because the log is at a peer read cap and
    /// compaction could not make room: local edits are waiting, not
    /// reaching other devices. Cleared by the next batch that fits and by a
    /// successful compaction.
    pub upload_paused: bool,
}

struct Inner {
    /// Last ULID successfully allocated by this process, seeded from the
    /// existing log on open. Keeping this explicit (rather than relying on a
    /// fresh `ulid::Generator`) preserves append order across restarts and
    /// wall-clock rollback.
    last_id: Option<ulid::Ulid>,
}

impl EventLog {
    /// Open (or create) the log at `path`. Creates parent dirs.
    ///
    /// `use_coordinator = true` wraps each append in `NSFileCoordinator` on
    /// macOS; pass `true` when writing to an iCloud ubiquity container and
    /// `false` for local-only paths (tests, future non-iCloud backends).
    /// The flag is silently ignored on non-macOS platforms.
    pub fn open(path: &Path, device: &str, use_coordinator: bool) -> AppResult<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        // Touch the file so subsequent reads don't fail before any write.
        let _ = OpenOptions::new().create(true).append(true).open(path)?;
        // A crash mid-append leaves a partial last line with no trailing
        // newline. Drop it before the next append, otherwise the new event is
        // concatenated onto the fragment and the whole line is unreadable.
        truncate_torn_tail(path)?;
        // The own-log reader, not the peer one: a log that once grew past
        // the peer caps must still open, or sync never starts again and the
        // compaction that would shrink it never runs.
        let last_id = read_own_log_file(path)?
            .into_iter()
            .filter(|event| event.device == device && is_supported_event_schema_version(event.v))
            .filter_map(|event| event.id.parse::<ulid::Ulid>().ok())
            .max();
        Ok(Self {
            path: path.to_path_buf(),
            device: device.to_string(),
            use_coordinator,
            inner: Mutex::new(Inner { last_id }),
            compaction: Mutex::new(CompactionHealth::default()),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn device(&self) -> &str {
        &self.device
    }

    pub fn compaction_health(&self) -> MutexGuard<'_, CompactionHealth> {
        self.compaction
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Hold the writer mutex while `f` runs, exposing the locked log
    /// path and the events currently on disk. Used by compaction so a
    /// concurrent `append`/`append_batch` can't slip an event in
    /// between the read and the rewrite — the `Inner` mutex serializes
    /// them. The closure typically returns the events to keep; the
    /// caller atomically replaces the log file.
    ///
    /// Compaction is rare (every few minutes / days), so the brief
    /// stall on appends during a compaction is acceptable.
    ///
    /// Reads with `read_own_log_file`, so a log past the peer caps
    /// (`MAX_LOG_FILE_BYTES` / `MAX_LOG_EVENTS`) can still be folded away.
    /// Compaction is what brings it back under them.
    pub fn with_locked_log<F, R>(&self, f: F) -> AppResult<R>
    where
        F: FnOnce(&Path, &[Event]) -> AppResult<R>,
    {
        let _guard = self
            .inner
            .lock()
            .map_err(|e| AppError::Other(format!("EventLog inner lock poisoned: {e}")))?;
        let events = read_own_log_file(&self.path)?;
        f(&self.path, &events)
    }

    /// Append one event. `ts` is the caller-chosen logical timestamp
    /// (unix millis) — typically the SQL `updated_at` value so the event
    /// mirrors the row it describes.
    #[cfg(test)]
    pub fn append(&self, body: EventBody, ts: i64) -> AppResult<Event> {
        let mut out = self.append_batch(vec![body], ts)?;
        Ok(out.pop().expect("append_batch returns one for one input"))
    }

    /// Append many events atomically (single file open + fsync).
    ///
    /// The `Inner` mutex is held for the entire method — both ULID
    /// generation and the file write happen under it. See the module
    /// docstring for why that's required.
    #[cfg(test)]
    pub fn append_batch(&self, bodies: Vec<EventBody>, ts: i64) -> AppResult<Vec<Event>> {
        let entries: Vec<(EventBody, i64)> = bodies.into_iter().map(|b| (b, ts)).collect();
        self.append_batch_varied(entries)
    }

    /// Like `append_batch` but each event carries its own timestamp.
    /// Used by the outbox flush where pending events may span multiple
    /// commands with different `ts` values.
    pub fn append_batch_varied(&self, entries: Vec<(EventBody, i64)>) -> AppResult<Vec<Event>> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }

        let mut inner = self
            .inner
            .lock()
            .map_err(|e| AppError::Other(format!("EventLog inner lock poisoned: {e}")))?;

        // ULID timestamps come from wall clock; `ts` on the event is the
        // caller-supplied logical timestamp (usually a few milliseconds
        // earlier). `next_ulid` also compares against the last ID persisted
        // by a prior process, so a clock rollback cannot make this append
        // sort before an existing line.
        //
        // `last_id` is staged locally and only committed to `inner` once the
        // batch passes the size check below, so a refused batch leaves `inner`
        // untouched. It is committed *before* `append_bytes`, not after: a
        // write can put a line on disk and still fail in `sync_all`, and if
        // `inner` still held the old id the next append could reuse a smaller
        // ULID than the line already on disk.
        let now = SystemTime::now();
        let mut last_id = inner.last_id;
        let mut events = Vec::with_capacity(entries.len());
        for (body, ts) in entries {
            let ulid = next_ulid(last_id, now)?;
            last_id = Some(ulid);
            events.push(stamped_event(ulid.to_string(), ts, &self.device, body));
        }

        let mut buf = Vec::with_capacity(events.len() * 256);
        for ev in &events {
            let line_len = encode_event_line(ev, &mut buf)?;
            // `parse_log_bytes` refuses any line over the cap, which makes the
            // whole file unreadable for every peer — so the writer must never
            // produce one. Refuse the batch before `append_bytes` runs: not a
            // byte reaches the file, so there is no partial batch.
            if line_len > MAX_LOG_LINE_BYTES {
                return Err(AppError::Other(format!(
                    "SYNC_EVENT_TOO_LARGE: event {} serialises to {line_len} bytes, over the {MAX_LOG_LINE_BYTES}-byte log line limit",
                    ev.id
                )));
            }
        }
        // Committed before the write: once bytes may reach the file, an id
        // that is ever reused has to stay ahead of them, even if
        // `append_bytes` fails after a partial or fsync-failed write.
        inner.last_id = last_id;
        append_bytes(&self.path, &buf, self.use_coordinator)?;

        Ok(events)
    }

    /// Byte length of the single log line `append_batch_varied` would write
    /// for `body` at `ts`, trailing newline included.
    ///
    /// `flush_outbox` measures rows with this before appending, so a row the
    /// writer would refuse is dropped on its own instead of blocking every
    /// later event behind it. The probe event carries a placeholder ULID —
    /// ULIDs are a fixed 26 characters — so the answer is exactly what the
    /// writer would compute, without consuming an ID from the sequence.
    pub fn line_len(&self, body: &EventBody, ts: i64) -> AppResult<usize> {
        let probe = stamped_event(PROBE_ULID.to_string(), ts, &self.device, body.clone());
        let mut buf = Vec::with_capacity(256);
        encode_event_line(&probe, &mut buf)
    }

    /// Parse every event in the log the way a peer reads it — caps
    /// included. Malformed or truncated lines are skipped with a
    /// `log::warn` so a partial tail (from a crash mid-write) doesn't
    /// poison the whole read.
    #[cfg(test)]
    pub fn read_all(&self) -> AppResult<Vec<Event>> {
        read_log_file(&self.path)
    }

    /// Stream events with `id > last_id`. Passing `None` returns every event.
    ///
    /// ULIDs are lexicographically sortable — their 48-bit timestamp prefix
    /// dominates, so string `>` is equivalent to "later than" for IDs from
    /// a single monotonic generator. Across peers we tiebreak in the replay
    /// engine by `(ts, device)`.
    #[cfg(test)]
    pub fn read_after(&self, last_id: Option<&str>) -> AppResult<Vec<Event>> {
        read_log_file_after(&self.path, last_id)
    }
}

/// Fixed-width stand-in for a real ULID — every ULID encodes to exactly 26
/// characters, so a line measured with this id is measured correctly.
const PROBE_ULID: &str = "00000000000000000000000000";

/// Serialise `event` as one log line (JSON + `\n`) onto `buf`. Returns the
/// number of bytes this event contributed, newline included.
///
/// Every log-line write goes through here so the length the cap check sees is
/// the length that reaches the file.
/// The event this build writes for `body`: `v` is what a reader needs to
/// understand it (`compat::event_requirement`), not this build's version,
/// which goes in `writer_v`. `min_reader` is written only when it differs
/// from `v` — absent means equal.
pub(super) fn stamped_event(id: String, ts: i64, device: &str, body: EventBody) -> Event {
    let req = compat::event_requirement(&body);
    let mut extra = Map::new();
    if req.min_reader != req.v {
        extra.insert(
            compat::MIN_READER_KEY.to_string(),
            Value::from(req.min_reader),
        );
    }
    extra.insert(
        compat::WRITER_V_KEY.to_string(),
        Value::from(EVENT_SCHEMA_VERSION),
    );
    Event {
        id,
        ts,
        device: device.to_string(),
        v: req.v,
        body,
        extra,
    }
}

pub(super) fn encode_event_line(event: &Event, buf: &mut Vec<u8>) -> AppResult<usize> {
    let start = buf.len();
    serde_json::to_writer(&mut *buf, event)
        .map_err(|e| AppError::Other(format!("event serialize: {e}")))?;
    buf.push(b'\n');
    Ok(buf.len() - start)
}

fn next_ulid(previous: Option<ulid::Ulid>, now: SystemTime) -> AppResult<ulid::Ulid> {
    let candidate = ulid::Ulid::from_datetime(now);
    match previous {
        Some(previous) if previous >= candidate => previous.increment().ok_or_else(|| {
            AppError::Other("sync log ULID space exhausted at current timestamp".to_string())
        }),
        _ => Ok(candidate),
    }
}

/// Read every event from a log file at `path` without opening an `EventLog`
/// (no writer, no generator), with the caps a peer reader applies. The
/// engine reads peers through `read_log_file_with_timeout`, which applies the
/// same caps; tests use this one to see a log the way a peer does. Missing
/// files return an empty vec — a peer that hasn't published a log yet is the
/// same as a peer with zero events.
#[cfg(test)]
pub fn read_log_file(path: &Path) -> AppResult<Vec<Event>> {
    let bytes = match read_file_bounded(path, MAX_LOG_FILE_BYTES) {
        Ok(b) => b,
        Err(AppError::Io(e)) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    parse_log_bytes(&bytes, path, Some(MAX_LOG_EVENTS))
}

/// Read this device's own log. Same parse as `read_log_file`, without the
/// whole-file byte cap and the event-count cap.
///
/// Those caps protect a reader from a damaged or hostile *peer* file. The own
/// log was written by this process, and the writer keeps it under the caps by
/// compacting before an append would cross the compaction thresholds. But a
/// log that crossed them anyway (an older build, or compaction failing for a
/// while) must stay readable here: compaction reads it to fold it into a
/// snapshot, and refusing that read would leave it too big for peers forever.
/// The per-line cap still applies — no legal line is longer.
pub fn read_own_log_file(path: &Path) -> AppResult<Vec<Event>> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(AppError::Io(e)),
    };
    parse_log_bytes(&bytes, path, None)
}

/// Like `read_log_file` but skips iCloud-evicted files, applies a timeout to
/// the read, and reads as a reader at event version `reader` (see
/// `parse_peer_log`). Returns an empty log when the file is evicted
/// or the read exceeds `timeout`, so the tick skips the peer and
/// retries next time.
///
/// **Thread safety**: before spawning a read thread, checks for the
/// `.foo.icloud` placeholder. If the file is evicted, triggers a
/// background download and returns immediately — no thread spawned.
///
/// Callers pass `on_stall` / `on_success` callbacks so the replay
/// engine can track which paths have stalled and skip them on
/// subsequent ticks (preventing blocked-thread accumulation).
///
/// `on_thread_done` runs inside the spawned thread when `fs::read`
/// completes (success or error). Used by the replay engine to clear
/// the path's in-flight flag so a subsequent tick knows no reader
/// thread is still blocked on this path.
pub fn read_log_file_with_timeout(
    path: &Path,
    timeout: std::time::Duration,
    on_stall: impl FnOnce(&Path),
    on_success: impl FnOnce(&Path),
    on_thread_done: impl FnOnce() + Send + 'static,
    reader: u32,
) -> AppResult<PeerLog> {
    use crate::icloud;
    if !path.exists() {
        if icloud::has_icloud_placeholder(path) {
            log::info!(
                "sync: peer log {} is iCloud-evicted — triggering download, skipping this tick",
                path.display(),
            );
            icloud::trigger_download_file(path);
            return Ok(PeerLog::default());
        }
        return Ok(PeerLog::default());
    }
    let path_buf = path.to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = read_file_bounded_io(&path_buf, MAX_LOG_FILE_BYTES);
        on_thread_done();
        let _ = tx.send(result);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(bytes)) => {
            on_success(path);
            parse_peer_log(&bytes, path, Some(MAX_LOG_EVENTS), reader)
        }
        Ok(Err(e)) if e.kind() == io::ErrorKind::NotFound => Ok(PeerLog::default()),
        Ok(Err(e)) => Err(AppError::Io(e)),
        Err(_) => {
            log::warn!(
                "sync: timed out reading peer log {} after {}s — backing off",
                path.display(),
                timeout.as_secs(),
            );
            on_stall(path);
            Ok(PeerLog::default())
        }
    }
}

/// One line of a peer log, after the reader decided what to do with it
/// (`compat::decide`).
// Nearly every item is an `Event`; boxing it would cost an allocation per line
// to save space on the rare `Skipped`.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq)]
pub enum LogItem {
    /// Understood completely: apply it.
    Event(Event),
    /// Written for a newer reader and safe to leave out: not applied, but the
    /// peer's watermark moves past it and the peer is marked for a re-read
    /// after this device upgrades.
    Skipped { id: String, ts: i64, device: String },
}

impl LogItem {
    pub fn id(&self) -> &str {
        match self {
            LogItem::Event(ev) => &ev.id,
            LogItem::Skipped { id, .. } => id,
        }
    }

    pub fn ts(&self) -> i64 {
        match self {
            LogItem::Event(ev) => ev.ts,
            LogItem::Skipped { ts, .. } => *ts,
        }
    }

    pub fn device(&self) -> &str {
        match self {
            LogItem::Event(ev) => &ev.device,
            LogItem::Skipped { device, .. } => device,
        }
    }
}

/// A peer log as a reader at one version sees it.
#[derive(Debug, Default)]
pub struct PeerLog {
    /// The lines this reader applies or skips, in file order. When the log
    /// has a line the reader must stop at, only the lines before it.
    pub items: Vec<LogItem>,
    /// Set when reading stopped at a line: the `v` it needs.
    pub stopped_at: Option<u32>,
}

/// The envelope of a line, read without knowing its type: enough to decide
/// whether the line can be skipped, and to move a watermark past it.
fn envelope(line: &[u8]) -> Option<(String, i64, String, Requirement)> {
    let Ok(Value::Object(object)) = serde_json::from_slice::<Value>(line) else {
        return None;
    };
    if !object.contains_key("type") {
        return None;
    }
    let id = object.get("id")?.as_str()?.to_string();
    let device = object.get("device")?.as_str()?.to_string();
    let ts = object.get("ts")?.as_i64()?;
    let v = u32::try_from(object.get("v")?.as_u64()?).ok()?;
    let min_reader = match object.get(compat::MIN_READER_KEY) {
        None => None,
        Some(value) => Some(u32::try_from(value.as_u64()?).ok()?),
    };
    Some((id, ts, device, Requirement::from_wire(v, min_reader)))
}

/// Read a peer log as a reader at event version `reader` would. Each line is
/// applied, skipped, or stops the read (`compat::decide`); a line whose
/// envelope cannot even be read stops it too. Truly malformed or torn JSON is
/// still skipped with a warning, as before.
pub fn parse_peer_log(
    bytes: &[u8],
    path: &Path,
    max_events: Option<usize>,
    reader: u32,
) -> AppResult<PeerLog> {
    let mut out = PeerLog::default();
    for (idx, line) in bytes.split(|&b| b == b'\n').enumerate() {
        if line.is_empty() {
            continue;
        }
        if line.len() > MAX_LOG_LINE_BYTES {
            return Err(AppError::Other(format!(
                "sync log line exceeds {} bytes in {}",
                MAX_LOG_LINE_BYTES,
                path.display()
            )));
        }
        if let Some(max_events) = max_events {
            if out.items.len() >= max_events {
                return Err(AppError::Other(format!(
                    "sync log exceeds {max_events} events in {}",
                    path.display()
                )));
            }
        }
        let parsed = serde_json::from_slice::<Event>(line);
        let (decision, req) = match &parsed {
            Ok(ev) => {
                let req = Requirement::from_wire(ev.v, ev.min_reader());
                (compat::decide(req, reader), req)
            }
            Err(e) => match envelope(line) {
                // A valid envelope this build cannot parse: an unknown type,
                // or a payload shape that changed. Never apply it partly;
                // decide from what the writer declared.
                Some((_, _, _, req)) => {
                    let decision = compat::decide(req, reader);
                    // A unit the writer says this reader understands, yet it
                    // does not parse: refuse the log, as before G1.
                    if decision == Decision::Apply {
                        return Err(AppError::Other(format!(
                            "sync log contains unsupported event at line {} in {}: {e}",
                            idx + 1,
                            path.display()
                        )));
                    }
                    (decision, req)
                }
                None => {
                    log::warn!(
                        "sync: skipping malformed log line {} in {}: {e}",
                        idx + 1,
                        path.display()
                    );
                    continue;
                }
            },
        };
        match decision {
            Decision::Apply => {
                out.items.push(LogItem::Event(
                    parsed.expect("decided Apply on a parsed event"),
                ));
            }
            Decision::Skip => {
                let (id, ts, device) = match parsed {
                    Ok(ev) => (ev.id, ev.ts, ev.device),
                    Err(_) => {
                        let (id, ts, device, _) =
                            envelope(line).expect("decided Skip on a readable envelope");
                        (id, ts, device)
                    }
                };
                out.items.push(LogItem::Skipped { id, ts, device });
            }
            Decision::Stop => {
                out.stopped_at = Some(req.v);
                break;
            }
        }
    }
    Ok(out)
}

/// The device's own log, and peer logs in tests: every line must be one this
/// build understands completely. A line it would skip or stop at is an error,
/// which is what every unreadable line was before G1.
fn parse_log_bytes(bytes: &[u8], path: &Path, max_events: Option<usize>) -> AppResult<Vec<Event>> {
    let parsed = parse_peer_log(bytes, path, max_events, compat::READER_EVENT_VERSION)?;
    if let Some(needed) = parsed.stopped_at {
        return Err(AppError::Other(format!(
            "sync log contains unsupported event (needs reader {needed}) in {}",
            path.display()
        )));
    }
    parsed
        .items
        .into_iter()
        .map(|item| match item {
            LogItem::Event(ev) => Ok(ev),
            LogItem::Skipped { id, .. } => Err(AppError::Other(format!(
                "sync log contains unsupported event {id} in {}",
                path.display()
            ))),
        })
        .collect()
}

#[cfg(test)]
fn read_file_bounded(path: &Path, max_bytes: u64) -> AppResult<Vec<u8>> {
    read_file_bounded_io(path, max_bytes).map_err(AppError::Io)
}

/// Drop a partial final line left behind by a crash mid-append.
///
/// `read_log_file` skips such a line, but the bytes stay on disk: the next
/// append would land directly behind the fragment and the resulting line
/// would be unparseable, losing the new event for every reader.
///
/// Runs on the device's own log only, so it has no size cap: an oversized
/// log still needs a clean tail before the next append.
fn truncate_torn_tail(path: &Path) -> AppResult<()> {
    let len = match fs::metadata(path) {
        Ok(metadata) => metadata.len(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(AppError::Io(e)),
    };
    if len == 0 {
        return Ok(());
    }
    let bytes = fs::read(path)?;
    if bytes.last() == Some(&b'\n') {
        return Ok(());
    }
    let keep = bytes
        .iter()
        .rposition(|&byte| byte == b'\n')
        .map_or(0, |index| index + 1);
    // Any complete JSON value is a whole line that merely lacks its
    // terminator — including an event from a newer build this one cannot
    // read, which `parse_log_bytes` must still see and refuse rather than
    // have silently cut here. Only a fragment fails to parse as a value.
    if serde_json::from_slice::<serde_json::Value>(&bytes[keep..]).is_ok() {
        return naive_append(path, b"\n").map_err(AppError::Io);
    }
    let file = OpenOptions::new().write(true).open(path)?;
    file.set_len(keep as u64)?;
    file.sync_all()?;
    Ok(())
}

fn read_file_bounded_io(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    if fs::metadata(path)?.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("file exceeds {max_bytes} byte limit"),
        ));
    }
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("file exceeds {max_bytes} byte limit"),
        ));
    }
    Ok(bytes)
}

/// Like `read_log_file` but skips events with `id <= last_id`. ULIDs sort
/// lexicographically, so a string compare is equivalent to "later than".
#[cfg(test)]
pub fn read_log_file_after(path: &Path, last_id: Option<&str>) -> AppResult<Vec<Event>> {
    let all = read_log_file(path)?;
    match last_id {
        None => Ok(all),
        Some(lid) => Ok(all.into_iter().filter(|e| e.id.as_str() > lid).collect()),
    }
}

fn append_bytes(path: &Path, bytes: &[u8], use_coordinator: bool) -> AppResult<()> {
    #[cfg(target_vendor = "apple")]
    {
        if use_coordinator {
            return coordinated_append(path, bytes).map_err(AppError::Io);
        }
    }
    #[cfg(not(target_vendor = "apple"))]
    let _ = use_coordinator; // silence unused on non-macOS
    naive_append(path, bytes).map_err(AppError::Io)
}

fn naive_append(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut f = OpenOptions::new().create(true).append(true).open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}

// -------------------------------------------------------------------------
// Apple platforms: NSFileCoordinator-wrapped append.
//
// Apple's iCloud daemon (`bird`) is a silent second writer on every file in
// the ubiquity container — it uploads, re-downloads, evicts, and rematerializes
// without notifying us. A naive POSIX append races with it: the daemon can
// upload a partial write, or we can append over a stub that was evicted.
// NSFileCoordinator's writing accessor tells presenters (including the
// daemon) to pause, waits for in-flight downloads/uploads, materializes
// placeholders, and hands us a URL to write through.
//
// Only meaningful on paths inside a ubiquity container. Callers gate via
// `use_coordinator`.
// -------------------------------------------------------------------------
#[cfg(target_vendor = "apple")]
fn coordinated_append(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use block2::StackBlock;
    use objc2_foundation::{NSFileCoordinator, NSFileCoordinatorWritingOptions, NSString, NSURL};
    use std::cell::RefCell;
    use std::ptr::NonNull;

    let path_str = path.to_string_lossy();
    let ns_path = NSString::from_str(&path_str);
    let url = NSURL::fileURLWithPath(&ns_path);
    let coord = NSFileCoordinator::new();

    // The accessor runs synchronously on the calling thread before
    // coordinateWriting… returns, so a RefCell is sufficient (no cross-thread
    // sharing, no locking overhead).
    let inner_result: RefCell<io::Result<()>> = RefCell::new(Ok(()));

    let writer_block = StackBlock::new(|coordinated_url: NonNull<NSURL>| {
        let url_ref: &NSURL = unsafe { coordinated_url.as_ref() };
        let p_ns = url_ref.path();
        let target = match p_ns {
            Some(s) => PathBuf::from(s.to_string()),
            None => {
                *inner_result.borrow_mut() = Err(io::Error::other(
                    "NSFileCoordinator: coordinated URL has no .path",
                ));
                return;
            }
        };
        *inner_result.borrow_mut() = naive_append(&target, bytes);
    });

    let mut nserror: Option<objc2::rc::Retained<objc2_foundation::NSError>> = None;
    coord.coordinateWritingItemAtURL_options_error_byAccessor(
        &url,
        NSFileCoordinatorWritingOptions::empty(),
        Some(&mut nserror),
        &writer_block,
    );

    if let Some(err) = nserror {
        return Err(io::Error::other(format!(
            "NSFileCoordinator writing error: {err:?}"
        )));
    }
    inner_result.into_inner()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::events::BookImportPayload;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn sample_body(n: usize) -> EventBody {
        EventBody::BookImport(BookImportPayload {
            id: format!("b{n}"),
            title: format!("Book {n}"),
            author: "Someone".into(),
            description: None,
            cover_path: None,
            file_path: format!("books/b{n}.epub"),
            format: "epub".into(),
            source_format: None,
            render_format: None,
            source_file_path: None,
            source_sha256: None,
            conversion_version: 0,
            genre: None,
            pages: None,
        })
    }

    /// Tests run against TempDir — no ubiquity container, no file presenters,
    /// nothing for NSFileCoordinator to coordinate with. We always pass
    /// `use_coordinator = false` so tests are hermetic and fast.
    fn open_log(tmp: &TempDir) -> EventLog {
        let p = tmp.path().join("logs").join("dev-A.jsonl");
        EventLog::open(&p, "dev-A", false).unwrap()
    }

    #[test]
    fn an_unterminated_event_of_a_newer_type_is_kept_not_truncated() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("dev-A.jsonl");
        let future = r#"{"id":"e9","device":"dev-A","v":99,"type":"future.thing","ts":5}"#;
        std::fs::write(&path, future).unwrap();
        truncate_torn_tail(&path).unwrap();
        let bytes = std::fs::read_to_string(&path).unwrap();
        assert_eq!(bytes, format!("{future}\n"), "a complete line must survive");
    }

    #[test]
    fn open_creates_parent_dirs() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        assert!(log.path().exists());
        assert!(log.path().parent().unwrap().exists());
    }

    // ---- crew: the writer must never emit a line the reader refuses ----

    /// A body whose serialised line clears `MAX_LOG_LINE_BYTES`. Padding goes
    /// in `description`, which `BookImport` carries verbatim onto the wire.
    fn oversized_body(n: usize) -> EventBody {
        let EventBody::BookImport(mut payload) = sample_body(n) else {
            unreachable!()
        };
        payload.description = Some("x".repeat(MAX_LOG_LINE_BYTES));
        EventBody::BookImport(payload)
    }

    #[test]
    fn oversized_single_event_is_rejected_and_file_unchanged() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        log.append(sample_body(1), 1_714_770_000_000).unwrap();
        let before = std::fs::read(log.path()).unwrap();

        let error = log
            .append(oversized_body(2), 1_714_770_000_001)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("SYNC_EVENT_TOO_LARGE"),
            "the error must name the cap so the flush can act on it: {error}"
        );

        assert_eq!(
            std::fs::read(log.path()).unwrap(),
            before,
            "a refused event must not touch the file"
        );
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1, "only the pre-existing event is readable");
    }

    #[test]
    fn batch_with_one_oversized_event_writes_nothing() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        // A normal event ahead of the oversized one must not slip through:
        // the batch is refused whole, never truncated to its valid prefix.
        let entries = vec![
            (sample_body(1), 1_714_770_000_000),
            (oversized_body(2), 1_714_770_000_001),
            (sample_body(3), 1_714_770_000_002),
        ];
        let error = log.append_batch_varied(entries).unwrap_err().to_string();
        assert!(error.contains("SYNC_EVENT_TOO_LARGE"), "{error}");
        assert_eq!(
            std::fs::read(log.path()).unwrap().len(),
            0,
            "a batch containing one oversized event must write nothing"
        );
    }

    #[test]
    fn normal_events_still_append_after_a_refusal() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        log.append_batch_varied(vec![(oversized_body(1), 1_714_770_000_000)])
            .unwrap_err();

        // The refused batch must not have consumed ULIDs or moved `last_id`,
        // so the next good append still lands and its id still sorts later
        // than everything already on disk.
        let first = log.append(sample_body(2), 1_714_770_000_001).unwrap();
        let second = log
            .append_batch_varied(vec![(sample_body(3), 1_714_770_000_002)])
            .unwrap()
            .pop()
            .unwrap();
        assert!(first.id < second.id, "ids must stay monotonic");

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 2, "normal events still append");
        assert!(matches!(&events[0].body, EventBody::BookImport(p) if p.id == "b2"));
        assert!(matches!(&events[1].body, EventBody::BookImport(p) if p.id == "b3"));
    }

    /// `flush_outbox` measures every row with `line_len` before appending.
    /// That number must be the exact byte count the writer would produce,
    /// otherwise a row can be judged publishable and then rejected — which
    /// would put the whole batch back into the retry-forever loop.
    #[test]
    fn line_len_matches_the_written_line() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let body = sample_body(7);
        let predicted = log.line_len(&body, 1_714_770_000_000).unwrap();

        log.append(body, 1_714_770_000_000).unwrap();
        let on_disk = std::fs::read(log.path()).unwrap();
        assert_eq!(
            predicted,
            on_disk.len(),
            "line_len must equal the newline-terminated line actually written"
        );
        // The cap the writer enforces counts the trailing newline: `line_len`
        // includes it, so the largest line it accepts is MAX_LOG_LINE_BYTES
        // bytes *with* the newline — at most MAX_LOG_LINE_BYTES - 1 bytes of
        // JSON. That is why `line_len_matches_the_written_line` compares
        // against the newline-terminated length, not the JSON alone.
        assert_eq!(on_disk.last(), Some(&b'\n'));
    }

    #[test]
    fn append_then_read_all_one_event() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let ev = log.append(sample_body(1), 1_714_770_000_000).unwrap();
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0], ev);
    }

    #[test]
    fn append_preserves_order_and_monotonic_ids() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        for i in 0..10 {
            log.append(sample_body(i), 1_714_770_000_000 + i as i64)
                .unwrap();
        }
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 10);
        for w in events.windows(2) {
            assert!(w[0].id < w[1].id, "ids not strictly increasing");
        }
    }

    #[test]
    fn reopen_seeds_monotonic_id_from_existing_log() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("logs").join("dev-A.jsonl");
        let first = EventLog::open(&path, "dev-A", false)
            .unwrap()
            .append(sample_body(1), 1_714_770_000_000)
            .unwrap();

        let reopened = EventLog::open(&path, "dev-A", false).unwrap();
        let second = reopened.append(sample_body(2), 1_714_770_000_001).unwrap();
        assert!(
            second.id > first.id,
            "reopened writer must append after prior ID"
        );

        let events = reopened.read_all().unwrap();
        assert!(events.windows(2).all(|pair| pair[0].id < pair[1].id));
    }

    #[test]
    fn reopen_seeds_from_the_max_supported_legacy_or_current_event() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("logs").join("dev-A.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let first_id = ulid::Ulid::from_datetime(
            SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1_700_000_000_000),
        );
        let second_id = first_id.increment().unwrap();
        let events = [
            Event {
                id: first_id.to_string(),
                ts: 1_700_000_000_000,
                device: "dev-A".into(),
                v: 1,
                body: sample_body(1),
                extra: Map::new(),
            },
            Event {
                id: second_id.to_string(),
                ts: 1_700_000_000_001,
                device: "dev-A".into(),
                v: EVENT_SCHEMA_VERSION,
                body: sample_body(2),
                extra: Map::new(),
            },
        ];
        let mut bytes = Vec::new();
        for event in &events {
            serde_json::to_writer(&mut bytes, event).unwrap();
            bytes.push(b'\n');
        }
        std::fs::write(&path, bytes).unwrap();

        let log = EventLog::open(&path, "dev-A", false).unwrap();
        assert_eq!(log.inner.lock().unwrap().last_id, Some(second_id));
    }

    #[test]
    fn append_batch_shares_ts_and_generates_distinct_ids() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let bodies = vec![sample_body(1), sample_body(2), sample_body(3)];
        let ts = 1_714_770_000_000;
        let evs = log.append_batch(bodies, ts).unwrap();
        assert_eq!(evs.len(), 3);
        for e in &evs {
            assert_eq!(e.ts, ts);
        }
        let ids: std::collections::HashSet<&str> = evs.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids.len(), 3, "ulid collision in batch");
        let read = log.read_all().unwrap();
        assert_eq!(read, evs);
    }

    #[test]
    fn read_after_filters_by_last_id() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let mut ids = Vec::new();
        for i in 0..5 {
            ids.push(
                log.append(sample_body(i), 1_714_770_000_000 + i as i64)
                    .unwrap()
                    .id,
            );
        }
        let tail = log.read_after(Some(&ids[2])).unwrap();
        assert_eq!(tail.len(), 2);
        assert_eq!(tail[0].id, ids[3]);
        assert_eq!(tail[1].id, ids[4]);

        let all = log.read_after(None).unwrap();
        assert_eq!(all.len(), 5);
    }

    #[test]
    fn read_all_on_missing_file_returns_empty() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("nope.jsonl");
        let log = EventLog::open(&p, "dev-A", false).unwrap();
        std::fs::remove_file(&p).unwrap();
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 0);
    }

    #[test]
    fn torn_write_tail_is_skipped() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        log.append(sample_body(1), 1_714_770_000_000).unwrap();
        log.append(sample_body(2), 1_714_770_000_001).unwrap();
        log.append(sample_body(3), 1_714_770_000_002).unwrap();

        let mut bytes = std::fs::read(log.path()).unwrap();
        let last_nl = bytes[..bytes.len() - 1]
            .iter()
            .rposition(|&b| b == b'\n')
            .unwrap();
        bytes.truncate(last_nl + 20);
        std::fs::write(log.path(), &bytes).unwrap();

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 2, "truncated last line should be skipped");
    }

    #[test]
    fn read_preserves_unknown_top_level_fields() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let raw = r#"{"id":"01HYZX0000000000000000EVTZ","ts":1714770000000,"device":"dev-A","v":2,"type":"bookmark.add","payload":{"id":"bm1","book_id":"b1","cfi":"epubcfi(/6/4!)","label":null},"future_field":"keep-me"}"#;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(raw.as_bytes());
        bytes.push(b'\n');
        std::fs::write(log.path(), &bytes).unwrap();

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0].body, EventBody::BookmarkAdd(_)));
        assert_eq!(
            events[0].extra.get("future_field"),
            Some(&serde_json::json!("keep-me"))
        );
    }

    #[test]
    fn valid_unknown_event_is_rejected_instead_of_silently_skipped() {
        let tmp = TempDir::new().unwrap();
        let log = open_log(&tmp);
        let raw = r#"{"id":"01HYZX0000000000000000EVTZ","ts":1714770000000,"device":"dev-A","v":3,"type":"future.entity.upsert","payload":{"id":"future-1"}}"#;
        std::fs::write(log.path(), format!("{raw}\n")).unwrap();
        let error = log.read_all().unwrap_err().to_string();
        assert!(error.contains("unsupported event"), "{error}");
    }

    #[test]
    fn ids_increase_across_processes_via_wall_clock_prefix() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("dev-A.jsonl");
        let log_a = EventLog::open(&p, "dev-A", false).unwrap();
        let id_a = log_a.append(sample_body(1), 1_714_770_000_000).unwrap().id;
        std::thread::sleep(std::time::Duration::from_millis(2));
        drop(log_a);
        let log_b = EventLog::open(&p, "dev-A", false).unwrap();
        let id_b = log_b.append(sample_body(2), 1_714_770_000_002).unwrap().id;
        assert!(
            id_b > id_a,
            "post-restart id {id_b} should sort after pre-restart id {id_a}"
        );
    }

    #[test]
    fn concurrent_appends_preserve_id_file_order() {
        // Regression test for finding #1: previously the mutex only covered
        // ULID generation, not the file write. That let two threads generate
        // id_A < id_B but write in the reverse order, permanently hiding
        // id_A from read_after(id_B). This test stresses that race and
        // verifies file order matches id order.
        let tmp = TempDir::new().unwrap();
        let log = Arc::new(open_log(&tmp));

        let mut handles = Vec::new();
        for t in 0..8 {
            let log = Arc::clone(&log);
            handles.push(std::thread::spawn(move || {
                let mut ids = Vec::new();
                for i in 0..50 {
                    let ev = log
                        .append(sample_body(t * 100 + i), 1_714_770_000_000 + i as i64)
                        .unwrap();
                    ids.push(ev.id);
                }
                ids
            }));
        }
        let _: Vec<Vec<String>> = handles.into_iter().map(|h| h.join().unwrap()).collect();

        // Read the file back; verify ids are strictly increasing in file order.
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 8 * 50);
        for w in events.windows(2) {
            assert!(
                w[0].id < w[1].id,
                "file order broke: {} then {}",
                w[0].id,
                w[1].id
            );
        }
    }

    #[test]
    fn append_after_torn_tail_keeps_new_event() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("logs").join("dev-A.jsonl");
        {
            let log = EventLog::open(&path, "dev-A", false).unwrap();
            log.append(sample_body(1), 1_714_770_000_000).unwrap();
            log.append(sample_body(2), 1_714_770_000_001).unwrap();
        }
        // Simulate a crash mid-write: the final line has no trailing newline.
        let bytes = std::fs::read(&path).unwrap();
        let last_nl = bytes[..bytes.len() - 1]
            .iter()
            .rposition(|&b| b == b'\n')
            .unwrap();
        std::fs::write(&path, &bytes[..last_nl + 20]).unwrap();

        let reopened = EventLog::open(&path, "dev-A", false).unwrap();
        reopened.append(sample_body(3), 1_714_770_000_002).unwrap();

        let events = reopened.read_all().unwrap();
        assert_eq!(
            events.len(),
            2,
            "the event appended after a torn tail must survive"
        );
        assert!(
            matches!(&events[1].body, EventBody::BookImport(payload) if payload.id == "b3"),
            "appended event should be readable"
        );
    }

    #[cfg(target_vendor = "apple")]
    #[test]
    #[ignore = "manual smoke test against a user-selected iCloud Drive folder"]
    fn coordinated_append_smoke_on_selected_icloud_path() {
        let Some(local_dir) = std::env::var_os("LANTERN_SYNC_SMOKE_LOCAL_DIR").map(PathBuf::from)
        else {
            return;
        };
        let shared_dir = crate::sync::migration::recorded_data_dir(&local_dir)
            .expect("configure a shared folder before running this smoke test");
        let logs_dir = shared_dir.join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();

        let file = logs_dir.join(format!("_codex-sync-smoke-{}.jsonl", uuid::Uuid::new_v4()));
        let log = EventLog::open(&file, "dev-smoke", true).unwrap();

        let ev = log.append(sample_body(1), 1_714_770_000_000).unwrap();
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0], ev);

        std::fs::remove_file(file).unwrap();
    }
}
