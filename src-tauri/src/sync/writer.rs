//! `SyncWriter` — the chokepoint every mutating command goes through.
//!
//! Two responsibilities:
//!
//! 1. **One transaction per command.** `with_tx` opens a SQL transaction,
//!    runs the caller's closure with `(tx, events)`, writes the collected
//!    `EventBody` values into the local `_pending_publish` outbox **inside
//!    the same transaction**, commits, then flushes `_pending_publish` into
//!    the per-device log (one fsync). Order is deliberate — see the spec
//!    Step 3 / `31-sync-known-problems.md` §1 for the failure-mode
//!    rationale: SQL commit succeeds and log append fails ⇒ retried by the
//!    next successful flush (own outbox or `ReplayEngine::tick`); the
//!    inverted order would leak events to peers without a local row.
//!
//!    The caller passes `ts: i64` so the outbox row, the published event,
//!    and the SQL `updated_at` all share one logical timestamp. Letting
//!    the writer mint its own `now_ms` (as a previous revision did) caused
//!    snapshot-equivalence drift: any command that crosses a millisecond
//!    boundary between picking its `now` and entering `with_tx` would
//!    write SQL with one ts and emit an event with another, leaving local
//!    state ≠ replayed state on peers.
//!
//! 2. **Per-book progress throttle (opt-in).** `book.progress.set` fires
//!    on every page turn — without coalescing the log would balloon during
//!    a single reading session. `should_emit_progress(book_id)` returns
//!    `true` at most once per 2-second window per book; callers (only
//!    `update_reading_progress` today) gate the event push on it. SQL is
//!    always written, so the local view stays current; peers see updates
//!    roughly every 2 s.
//!
//!    The throttle is **deliberately not applied inside `with_tx`**.
//!    Doing so would silently drop progress events synthesized by
//!    semantic transitions like `mark_finished` if the user clicked
//!    Finish within 2 s of the last page turn — peers would end up with
//!    `status = finished` and stale progress. Keeping the throttle on
//!    the noisy call site only is what makes that distinction safe.
//!
//! Three modes:
//!
//! - **Disabled** (`should_queue = false`, `log = None`): non-iCloud
//!   user. The events vec is filled by the closure and discarded after
//!   the SQL commit. Zero outbox writes, zero log writes.
//!
//! - **Queue-only** (`should_queue = true`, `log = None`): migrated
//!   user whose iCloud container isn't reachable this session. Events
//!   land in `_pending_publish` for durability but the post-commit
//!   log flush is skipped — the next launch with iCloud back drains
//!   the outbox via the replay tick. Without this mode, every write
//!   made during an unreachable-iCloud session would be silently
//!   dropped (no outbox row, no log entry, no peer ever sees it).
//!
//! - **Enabled** (`should_queue = true`, `log = Some(_)`): migrated
//!   user, iCloud reachable, sync engine booted. Events queue and
//!   immediately drain to the device log post-commit.
//!
//! The two flags are deliberately independent: lib.rs sets
//! `should_queue = true` whenever migration is complete, then sets
//! `log` separately based on whether the sync engine actually booted.
//! Commands don't branch on either — the closure is identical.

use std::cell::Cell;
use std::collections::HashMap;
use std::fs::File;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicI64, Ordering},
    mpsc, Arc, Condvar, Mutex,
};

/// Channel-message shape for the `cover-writer` background thread:
/// `(destination_path, jpeg_bytes)`. Named so clippy's
/// `type_complexity` lint isn't tripped by the inline tuple.
type CoverTx = mpsc::Sender<(PathBuf, Vec<u8>)>;

use fs2::FileExt;
use rusqlite::{params, Transaction, TransactionBehavior};

use crate::db::Db;
use crate::error::{AppError, AppResult};

use super::events::EventBody;
use super::log::EventLog;
use super::replay;

/// Minimum gap between two `book.progress.set` events for the same book
/// before the second one is allowed through. See the throttle discussion
/// in the module docstring.
const PROGRESS_THROTTLE_MS: i64 = 2_000;

thread_local! {
    static MUTATION_DEPTH: Cell<usize> = const { Cell::new(0) };
}

#[derive(Default)]
struct GateState {
    active_mutations: usize,
    transitioning: bool,
}

#[derive(Default)]
struct TransitionGate {
    state: Mutex<GateState>,
    changed: Condvar,
}

pub struct MutationGuard<'a> {
    gate: &'a TransitionGate,
    outermost: bool,
    // Keep the file descriptor alive for the full operation. Its shared
    // advisory lock coordinates this process with `lantern mcp` subprocesses.
    _process_lock: Option<File>,
}

pub struct TransitionGuard<'a> {
    gate: &'a TransitionGate,
    // An exclusive advisory lock blocks MCP writes while blob roots or sync
    // publication state are being transitioned.
    _process_lock: Option<File>,
}

impl Drop for MutationGuard<'_> {
    fn drop(&mut self) {
        let remaining = MUTATION_DEPTH.with(|depth| {
            let remaining = depth.get().saturating_sub(1);
            depth.set(remaining);
            remaining
        });
        if self.outermost && remaining == 0 {
            if let Ok(mut state) = self.gate.state.lock() {
                state.active_mutations = state.active_mutations.saturating_sub(1);
                self.gate.changed.notify_all();
            }
        }
    }
}

impl Drop for TransitionGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.gate.state.lock() {
            state.transitioning = false;
            self.gate.changed.notify_all();
        }
    }
}

/// Called after the flush worker publishes a batch of events.
pub type OnPublished = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct PublishHook(Arc<Mutex<Option<OnPublished>>>);

pub struct SyncWriter {
    /// UUID of this device. Stamped into LWW row writes via the closure
    /// (callers read it from `self_device()` and pass to the SQL UPDATE).
    /// Sync writers don't drive the column on their own — every command
    /// already builds its own SQL, so the writer just exposes the value.
    self_device: String,
    /// `Some(log)` when the per-device log is open AND we should drain
    /// the outbox to it post-commit. Flipped by `set_log`. Independent
    /// from `should_queue` — see `set_should_queue` for why.
    log: Mutex<Option<Arc<EventLog>>>,
    /// True when migration is complete and writes must persist into the
    /// `_pending_publish` outbox even if the log isn't open this
    /// session. Without this, writes made while iCloud is unreachable
    /// would be dropped after the SQL commit and peers would never see
    /// them. See module docstring for the three-mode model.
    should_queue: AtomicBool,
    /// Per-book leading-edge throttle for `book.progress.set`. Key: book
    /// id. Value: unix millis of the most recent event we let through.
    progress_throttle: Mutex<HashMap<String, i64>>,
    /// Process-local logical clock for mutations whose LWW state can be
    /// toggled more than once inside one wall-clock millisecond. Cross-device
    /// ties are still resolved by `updated_by_device`; this clock preserves
    /// the user's order for rapid mutations emitted by this process.
    logical_timestamp: AtomicI64,
    /// Test-only knob: when true, the Phase 2 outbox flush runs inline
    /// on the caller's thread instead of being dispatched to a
    /// background worker. Production always leaves this `false` so the
    /// UI never blocks on `bird` / `NSFileCoordinator`. Tests flip it
    /// on so they can assert post-commit log state without polling.
    flush_inline_for_tests: AtomicBool,
    /// Channel sender for the `cover-writer` background thread. Set by
    /// `boot_sync_engine` when sync is enabled. Cover file writes go
    /// through this channel so iCloud I/O never blocks the import path.
    cover_tx: Mutex<Option<CoverTx>>,
    /// Signal channel to the long-lived `sync-flush` worker. `Some` while
    /// sync is enabled. A unit send means "the outbox may be dirty —
    /// drain it." Replaces the old per-write `std::thread::spawn`: the
    /// worker coalesces a burst of signals into a single drain. Mirrors
    /// `cover_tx`'s lifecycle (set on boot/enable, cleared on disable).
    flush_tx: Mutex<Option<mpsc::Sender<()>>>,
    /// Called after the flush worker appended events to the log: the
    /// cloud-drive transfer uses it to send them up soon (`sync::remote`).
    on_published: PublishHook,
    transition_gate: TransitionGate,
    /// Optional local lock file shared by the desktop process and MCP
    /// subprocesses. This must stay under the local application directory,
    /// never the movable iCloud blob root.
    process_lock_path: Mutex<Option<PathBuf>>,
}

impl SyncWriter {
    pub fn new(self_device: String) -> Self {
        Self {
            self_device,
            log: Mutex::new(None),
            should_queue: AtomicBool::new(false),
            progress_throttle: Mutex::new(HashMap::new()),
            logical_timestamp: AtomicI64::new(0),
            flush_inline_for_tests: AtomicBool::new(false),
            cover_tx: Mutex::new(None),
            flush_tx: Mutex::new(None),
            on_published: PublishHook::default(),
            transition_gate: TransitionGate::default(),
            process_lock_path: Mutex::new(None),
        }
    }

    /// Configure the local cross-process transition lock. Call this once
    /// after resolving the application's local data directory, before this
    /// writer accepts mutations.
    pub fn set_process_lock_path(&self, path: PathBuf) {
        *self
            .process_lock_path
            .lock()
            .expect("process_lock_path mutex") = Some(path);
    }

    fn acquire_process_lock(&self, exclusive: bool) -> AppResult<Option<File>> {
        let path = self
            .process_lock_path
            .lock()
            .map_err(|e| AppError::Other(format!("sync process lock path: {e}")))?
            .clone();
        let Some(path) = path else {
            return Ok(None);
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)?;
        if exclusive {
            file.lock_exclusive()?;
        } else {
            file.lock_shared()?;
        }
        Ok(Some(file))
    }

    /// Test-only: force `with_tx`'s Phase 2 flush to run inline on the
    /// caller's thread. Production code never calls this.
    #[cfg(test)]
    pub fn set_flush_inline_for_tests(&self, on: bool) {
        self.flush_inline_for_tests.store(on, Ordering::SeqCst);
    }

    pub fn self_device(&self) -> &str {
        &self.self_device
    }

    /// Return a unix-millisecond timestamp that is strictly increasing for
    /// this writer, even when two user actions happen in the same millisecond.
    ///
    /// Private on purpose: a write takes its timestamp from `with_tx_now` or
    /// `with_stamped_tx`, under the write lock. A timestamp taken before the
    /// lock can lose the race to a later-stamped write and commit after it —
    /// see `with_tx_now`.
    #[cfg(test)]
    fn next_logical_timestamp(&self) -> i64 {
        self.next_logical_timestamp_from(chrono::Utc::now().timestamp_millis())
    }

    /// `next_logical_timestamp`, raised above `floor` — the highest timestamp
    /// this device has written, as persisted in `_sync_clock`.
    ///
    /// This device must never stamp a write its peers refuse as too far in
    /// the future (`validation::ensure_not_from_far_future`): they would
    /// refuse its whole log from there on. So a floor, or an in-memory clock,
    /// past `latest_stamp_allowed` is left behind — the mark of a clock that
    /// was once far ahead — and the wall clock is used, as before the clock
    /// was persisted.
    fn next_logical_timestamp_above(&self, floor: Option<i64>) -> i64 {
        let wall = chrono::Utc::now().timestamp_millis();
        let latest = latest_stamp_allowed(wall);
        let floor = match floor {
            Some(f) if f >= latest => {
                ::log::warn!(
                    "sync: the stored write clock ({f}) is too far ahead of this device's clock ({wall}); using the clock"
                );
                wall
            }
            Some(f) => wall.max(f.saturating_add(1)),
            None => wall,
        };
        let previous = self.logical_timestamp.load(Ordering::SeqCst);
        if previous >= latest {
            ::log::warn!(
                "sync: the write clock ({previous}) is too far ahead of this device's clock ({wall}); using the clock"
            );
            // A lost race here only means another writer moved it first.
            let _ = self.logical_timestamp.compare_exchange(
                previous,
                floor.saturating_sub(1),
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
        }
        self.next_logical_timestamp_from(floor)
    }

    fn next_logical_timestamp_from(&self, wall_clock: i64) -> i64 {
        let mut previous = self.logical_timestamp.load(Ordering::SeqCst);
        loop {
            let next = wall_clock.max(previous.saturating_add(1));
            match self.logical_timestamp.compare_exchange(
                previous,
                next,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return next,
                Err(current) => previous = current,
            }
        }
    }

    /// Toggle the device log. `Some(log)` means "drain `_pending_publish`
    /// to this log after every commit"; `None` means "leave outbox rows
    /// alone for a future tick to drain". Independent from
    /// `set_should_queue`: a queue-only session has `should_queue = true`
    /// but `log = None`.
    pub fn set_log(&self, log: Option<Arc<EventLog>>) {
        let mut guard = self.log.lock().expect("SyncWriter log mutex poisoned");
        *guard = log;
    }

    /// Toggle whether `with_tx` writes its events vec into
    /// `_pending_publish`. `true` is set by lib.rs whenever
    /// `.icloud_setting` exists, regardless of whether the iCloud
    /// container is reachable this launch. The decoupling from `log` is
    /// what enables the queue-only mode: events accumulate durably in
    /// SQL even when the engine can't boot, and the next reachable
    /// launch flushes them via `ReplayEngine::tick`.
    pub fn set_should_queue(&self, queue: bool) {
        self.should_queue.store(queue, Ordering::SeqCst);
    }

    pub fn set_cover_tx(&self, tx: Option<CoverTx>) {
        *self.cover_tx.lock().expect("cover_tx mutex") = tx;
    }

    pub fn spawn_cover_writer(&self) {
        let (tx, rx) = mpsc::channel::<(PathBuf, Vec<u8>)>();
        std::thread::Builder::new()
            .name("cover-writer".into())
            .spawn(move || {
                for (path, bytes) in rx {
                    // These land in the iCloud blob root, which on iOS is a
                    // container the system holds against us at suspension
                    // time — see `crate::lifecycle`. Park rather than start
                    // a write the OS is about to freeze halfway through.
                    let _permit = crate::lifecycle::gate().permit();
                    if let Err(error) = super::covers::publish(&path, &bytes) {
                        log::warn!("sync: cover publish failed: {error}");
                    }
                }
            })
            .ok();
        self.set_cover_tx(Some(tx));
    }

    pub fn set_flush_tx(&self, tx: Option<mpsc::Sender<()>>) {
        *self.flush_tx.lock().expect("flush_tx mutex") = tx;
    }

    /// Spawn the long-lived `sync-flush` worker and wire its sender.
    /// One thread for the whole "sync on" period — `with_tx` pokes it
    /// over the channel instead of spawning a thread per write.
    ///
    /// Captures `db` and the current `log`; since the worker is torn
    /// down on disable and respawned on enable (mirroring the
    /// cover-writer), the captured `log` is always the live one. The
    /// worker exits when its sender is dropped (`set_flush_tx(None)` on
    /// disable, or replacement on re-enable) — `recv` then returns `Err`.
    /// Set (or clear) what runs after the flush worker published events.
    pub fn set_on_published(&self, hook: Option<OnPublished>) {
        *self
            .on_published
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = hook;
    }

    pub fn spawn_flush_worker(&self, db: Db, log: Arc<EventLog>) {
        let on_published = Arc::clone(&self.on_published.0);
        let (tx, rx) = mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("sync-flush".into())
            .spawn(move || {
                log::info!("sync: flush worker started");
                // Block for a signal, collapse any that piled up while we
                // were draining, then drain once. `flush_outbox` is
                // exactly-once (FLUSH_OUTBOX_MUTEX + delete-after-append),
                // so a coalesced extra drain is a cheap no-op.
                while rx.recv().is_ok() {
                    let coalesced = {
                        let mut n = 0usize;
                        while rx.try_recv().is_ok() {
                            n += 1;
                        }
                        n
                    };
                    // Held across the whole drain, not per event: this is
                    // the SQLite write connection plus an append into the
                    // event log, and a suspension landing between the
                    // append and the outbox delete is exactly the tear
                    // `crate::lifecycle` exists to prevent. Signals are not
                    // lost while parked — they are already in `rx`.
                    let _permit = crate::lifecycle::gate().permit();
                    match replay::flush_outbox(&db, &log) {
                        Ok(0) => {}
                        Ok(n) => {
                            log::debug!(
                                "sync: flush worker drained {n} event(s) ({coalesced} signal(s) coalesced)"
                            );
                            let hook = on_published.lock().unwrap_or_else(|e| e.into_inner()).clone();
                            if let Some(hook) = hook {
                                hook();
                            }
                        }
                        Err(e) => log::warn!("sync: flush worker drain failed: {e}"),
                    }
                }
                log::info!("sync: flush worker stopped (channel closed)");
            })
            .ok();
        self.set_flush_tx(Some(tx));
    }

    pub fn queue_cover_write(&self, db: &crate::db::Db, book_id: &str, bytes: &[u8]) {
        if !self.should_queue.load(Ordering::SeqCst) {
            return;
        }
        let Ok(data_dir) = db.data_dir.lock() else {
            return;
        };
        let path = data_dir.join(super::covers::relative_path(book_id, bytes));
        if let Ok(guard) = self.cover_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send((path, bytes.to_vec()));
            }
        }
    }

    /// Retry publishing current cover blobs after startup or enabling sync.
    pub fn backfill_cover_files(&self, db: &crate::db::Db) {
        let Ok(data_dir) = db.data_dir.lock() else {
            return;
        };

        let Ok(conn) = db.read_conn.lock() else {
            return;
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, cover_path, cover_data FROM books WHERE cover_data IS NOT NULL AND LENGTH(cover_data) > 0",
        ) else { return };
        let rows: Vec<(String, Option<String>, Vec<u8>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .into_iter()
            .flatten()
            .flatten()
            .collect();
        drop(stmt);
        drop(conn);

        let Ok(guard) = self.cover_tx.lock() else {
            return;
        };
        let Some(tx) = guard.as_ref() else { return };

        let mut queued = 0usize;
        for (id, stored_path, bytes) in rows {
            let relative = stored_path.unwrap_or_else(|| format!("covers/{id}.img"));
            if !super::covers::matches(&id, &relative, &bytes) {
                continue;
            }
            let path = data_dir.join(&relative);
            if std::fs::read(&path).ok().as_deref() != Some(bytes.as_slice()) {
                let _ = tx.send((path, bytes));
                queued += 1;
            }
        }
        if queued > 0 {
            log::info!("sync: queued {queued} cover file(s) for backfill");
        }
    }

    /// Test/probe accessor — `true` when an `EventLog` is wired up
    /// (i.e. the post-commit flush will run, not just the queue write).
    #[cfg(test)]
    pub fn is_sync_enabled(&self) -> bool {
        self.log.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// Hold across an entire mutation when it performs filesystem work before
    /// entering `with_tx` (notably book imports). Nested guards on the same
    /// thread are coalesced, so `with_tx` can always protect itself as well.
    pub fn mutation_guard(&self) -> AppResult<MutationGuard<'_>> {
        let nested = MUTATION_DEPTH.with(|depth| {
            let current = depth.get();
            depth.set(current + 1);
            current > 0
        });
        if nested {
            return Ok(MutationGuard {
                gate: &self.transition_gate,
                outermost: false,
                _process_lock: None,
            });
        }

        let guard = self.acquire_outermost_mutation();
        if guard.is_err() {
            // The depth was bumped for a guard that never came into being.
            // Leaving it there would make every later guard on this thread
            // look nested, so it would neither count as an active mutation
            // nor hold the process lock — `begin_transition` could then move
            // the blob roots under an in-flight write.
            MUTATION_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
        }
        guard
    }

    fn acquire_outermost_mutation(&self) -> AppResult<MutationGuard<'_>> {
        loop {
            let mut state = self
                .transition_gate
                .state
                .lock()
                .map_err(|e| AppError::Other(format!("sync transition gate: {e}")))?;
            while state.transitioning {
                state = self
                    .transition_gate
                    .changed
                    .wait(state)
                    .map_err(|e| AppError::Other(format!("sync transition gate: {e}")))?;
            }
            drop(state);

            // Another process can be transitioning even when this writer's
            // in-memory gate is idle. Acquire the shared file lock before
            // declaring this mutation active locally, then re-check because
            // a local transition could have started while we were blocked.
            let process_lock = self.acquire_process_lock(false)?;
            let mut state = self
                .transition_gate
                .state
                .lock()
                .map_err(|e| AppError::Other(format!("sync transition gate: {e}")))?;
            if state.transitioning {
                drop(state);
                drop(process_lock);
                continue;
            }
            state.active_mutations += 1;
            return Ok(MutationGuard {
                gate: &self.transition_gate,
                outermost: true,
                _process_lock: process_lock,
            });
        }
    }

    /// Exclusively freeze mutations while sync changes blob roots or publishes
    /// a bootstrap snapshot. The returned guard contains no OS mutex guard and
    /// is therefore safe to retain across the async copy-back operation.
    pub fn begin_transition(&self) -> AppResult<TransitionGuard<'_>> {
        let mut state = self
            .transition_gate
            .state
            .lock()
            .map_err(|e| AppError::Other(format!("sync transition gate: {e}")))?;
        while state.transitioning || state.active_mutations > 0 {
            state = self
                .transition_gate
                .changed
                .wait(state)
                .map_err(|e| AppError::Other(format!("sync transition gate: {e}")))?;
        }
        state.transitioning = true;
        drop(state);

        match self.acquire_process_lock(true) {
            Ok(process_lock) => Ok(TransitionGuard {
                gate: &self.transition_gate,
                _process_lock: process_lock,
            }),
            Err(error) => {
                if let Ok(mut state) = self.transition_gate.state.lock() {
                    state.transitioning = false;
                    self.transition_gate.changed.notify_all();
                }
                Err(error)
            }
        }
    }

    /// Run `f` inside a SQL transaction at a timestamp the caller picked.
    ///
    /// Test-only. Production writes take their timestamp under the write
    /// lock through `with_tx_now` / `with_stamped_tx`; tests use this to pin
    /// a timestamp so they can assert on it.
    #[cfg(test)]
    #[cfg_attr(test, track_caller)]
    pub(crate) fn with_tx<F, R>(&self, db: &Db, ts: i64, f: F) -> AppResult<R>
    where
        F: FnOnce(&Transaction, &mut Vec<EventBody>) -> AppResult<R>,
    {
        self.run_tx(db, |_, _| Ok(ts), |tx, _, events| f(tx, events))
    }

    /// Test-only: advance this writer's logical clock and return the value,
    /// e.g. to fast-forward it past the wall clock.
    #[cfg(test)]
    pub(crate) fn logical_timestamp_for_tests(&self) -> i64 {
        self.next_logical_timestamp()
    }

    /// Run `f` inside one SQL transaction with a logical timestamp taken
    /// inside it, under the write lock; queue the events the closure pushes
    /// into `_pending_publish` at that timestamp; commit; then flush the
    /// outbox to the device log if sync is enabled.
    ///
    /// `f` gets the timestamp and must use it for every synced column it
    /// stamps (`updated_at`, tombstones, …). One value across the SQL rows,
    /// the outbox row and the published event preserves the
    /// snapshot-equivalence invariant: replaying our own log on a peer must
    /// produce the same row state we have locally.
    ///
    /// **Why under the lock.** Sync resolves two writes of one field by the
    /// higher timestamp. A writer that takes its timestamp and then waits
    /// for the write lock can commit after a later-stamped write: the local
    /// row ends on the older value (the last to commit) while every peer
    /// keeps the newer one. Stamping under the lock makes commit order and
    /// timestamp order the same — across threads, because the `db.conn`
    /// mutex serializes them, and across processes (`lantern mcp`), because
    /// the transaction is `BEGIN IMMEDIATE` and so holds SQLite's write lock
    /// before the timestamp is taken. Each process has its own logical clock;
    /// the order between processes then rests on the wall clock not going
    /// backwards.
    ///
    /// Returns whatever the closure returns. Errors from `f`, the SQL
    /// commit, or the outbox insert all roll the transaction back — both
    /// SQL and event emission are tied together. Errors from the **post-
    /// commit** log append are logged but not propagated: the row is
    /// already in `_pending_publish`, so the next successful flush (this
    /// command, the next command, or `ReplayEngine::tick`) republishes it.
    /// Surfacing those errors to the caller would force every UI write to
    /// handle an iCloud transient as a hard failure.
    #[cfg_attr(test, track_caller)]
    pub fn with_tx_now<F, R>(&self, db: &Db, f: F) -> AppResult<R>
    where
        F: FnOnce(&Transaction, i64, &mut Vec<EventBody>) -> AppResult<R>,
    {
        self.with_stamped_tx(db, |_, now| Ok(now), f)
    }

    /// `with_tx_now` for a write whose timestamp depends on what the database
    /// already holds — e.g. a stamp that must outrank a peer's row or
    /// tombstone. `stamp` gets the transaction and this writer's next logical
    /// timestamp, taken under the lock, and returns the timestamp to use
    /// (normally `now` raised past what it read). It runs inside the same
    /// transaction as `f`, so no replayed peer event can land between the
    /// read that picks the timestamp and the write that uses it. Reading the
    /// stamp through `db.reader()` beforehand leaves exactly that window open
    /// (issue #69).
    ///
    /// The timestamp `stamp` returns is handed to `f` and used for the
    /// outbox rows and the published events.
    #[cfg_attr(test, track_caller)]
    pub fn with_stamped_tx<S, F, R>(&self, db: &Db, stamp: S, f: F) -> AppResult<R>
    where
        S: FnOnce(&Transaction, i64) -> AppResult<i64>,
        F: FnOnce(&Transaction, i64, &mut Vec<EventBody>) -> AppResult<R>,
    {
        self.run_tx(
            db,
            |tx, ()| {
                // Only the offered timestamp is persisted: a stamp raised past
                // a peer's row (possibly from a fast clock) must not drag this
                // device's clock forward.
                let floor = read_sync_clock(tx)?;
                let now = self.next_logical_timestamp_above(floor);
                record_sync_clock(tx, now)?;
                stamp(tx, now)
            },
            f,
        )
    }

    /// The one transaction runner. `stamp` is called inside the transaction,
    /// after `BEGIN IMMEDIATE`, and picks the timestamp `f` writes at.
    #[cfg_attr(test, track_caller)]
    fn run_tx<S, F, R>(&self, db: &Db, stamp: S, f: F) -> AppResult<R>
    where
        S: FnOnce(&Transaction, ()) -> AppResult<i64>,
        F: FnOnce(&Transaction, i64, &mut Vec<EventBody>) -> AppResult<R>,
    {
        let _mutation = self.mutation_guard()?;
        // Snapshot the log handle once. Holding the log mutex across the
        // SQL transaction would serialize every writer; cloning the Arc
        // and dropping the lock keeps writers parallel.
        let log_snapshot = self
            .log
            .lock()
            .map_err(|e| AppError::Other(format!("SyncWriter log mutex: {e}")))?
            .clone();
        let should_queue = self.should_queue.load(Ordering::SeqCst);

        // Phase 1 — closure + outbox enqueue + commit, all under one
        // db.conn lock.
        let result = {
            let conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            // IMMEDIATE takes SQLite's write lock now rather than at the
            // first write, so another process (`lantern mcp`) cannot commit
            // between the stamp below and this transaction's commit.
            let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
            let ts = stamp(&tx, ())?;
            let mut events: Vec<EventBody> = Vec::new();
            let result = f(&tx, ts, &mut events)?;
            for body in &events {
                super::book_fields::stamp_local_event(&tx, body, ts, self.self_device())?;
            }

            if should_queue && !events.is_empty() {
                // `created_at` is just bookkeeping for the outbox row's
                // own lifecycle; we use the same `ts` so a single command
                // produces a single bookkeeping timestamp. The publish ts
                // (`ts` column) is what flows out to peers.
                //
                // Important: this branch fires whenever migration is
                // complete, even when `log` is None. That's the
                // queue-only mode — events persist in `_pending_publish`
                // for the next launch's replay tick to drain. Without
                // queueing here, writes made while iCloud is unreachable
                // would be silently lost.
                for body in &events {
                    let id = uuid::Uuid::new_v4().to_string();
                    let body_json = serde_json::to_string(body)
                        .map_err(|e| AppError::Other(format!("event serialize: {e}")))?;
                    crate::db::CachedSql::execute_cached(
                        &*tx,
                        "INSERT INTO _pending_publish (id, ts, body_json, created_at)
                         VALUES (?1, ?2, ?3, ?2)",
                        params![id, ts, body_json],
                    )?;
                }
            }
            // events is dropped here when sync is fully disabled — no
            // disk cost for non-iCloud users.

            tx.commit()?;
            result
        }; // db.conn lock released.

        // Phase 2 — post-commit flush. Failures just leave rows in the
        // outbox for the next signal / replay tick to retry.
        //
        // The drain runs off the command thread so the UI never blocks
        // on `EventLog::append`. On macOS, `append` wraps the write in
        // `NSFileCoordinator.coordinateWritingItemAtURL`, which
        // synchronously waits for Apple's `bird` daemon to settle on the
        // log file. `bird` can hold the writing accessor for several
        // seconds after any nearby iCloud activity (just-copied EPUB, a
        // peer's snapshot landing, etc.), so a synchronous flush stalls
        // every UI write — exactly the "import spinner hangs" symptom
        // users reported on v1.0.x. The row is durable in
        // `_pending_publish` after commit, and both the watcher tick and
        // the next write's signal retry, so deferring the drain loses
        // nothing — only the optimistic "publish before returning to the
        // UI" timing.
        //
        // Rather than spawn a thread per write (#240 — burst writes and
        // page turns churned short-lived no-op threads), poke the
        // long-lived `sync-flush` worker over its channel; it coalesces a
        // burst into one drain.
        if self.flush_inline_for_tests.load(Ordering::SeqCst) {
            // Tests drain synchronously so asserts don't race a worker.
            if let Some(log) = log_snapshot {
                if let Err(e) = replay::flush_outbox(db, &log) {
                    log::warn!("sync: post-commit outbox flush failed: {e}");
                }
            }
        } else if let Ok(guard) = self.flush_tx.lock() {
            // No worker (queue-only mode / sync off) → leave the row in
            // `_pending_publish`; the next enable's boot tick drains it.
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(());
            }
        }

        Ok(result)
    }

    /// Per-book leading-edge throttle for `book.progress.set`. Returns
    /// `true` if the caller should emit a progress event for `book_id`
    /// now (and records the emission); `false` if we're inside the 2 s
    /// window since the last allowed emit.
    ///
    /// Live in the call site, not inside `with_tx`, so semantic-
    /// transition commands like `mark_finished` are never accidentally
    /// throttled — see the throttle discussion in the module docstring.
    pub fn should_emit_progress(&self, book_id: &str) -> bool {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut throttle = match self.progress_throttle.lock() {
            // Poisoned mutex → fail open; never silently lose progress
            // emits because of an unrelated panic in another command.
            Err(_) => return true,
            Ok(g) => g,
        };
        if let Some(last) = throttle.get(book_id).copied() {
            if now_ms - last < PROGRESS_THROTTLE_MS {
                return false;
            }
        }
        throttle.insert(book_id.to_string(), now_ms);
        true
    }
}

/// The highest timestamp this device has stamped a write with, across
/// processes and restarts (`_sync_clock`, migration 090).
fn read_sync_clock(tx: &Transaction) -> AppResult<Option<i64>> {
    use rusqlite::OptionalExtension;
    Ok(tx
        .query_row("SELECT last_ts FROM _sync_clock WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()?)
}

/// The latest timestamp this device stamps a write with when its clock reads
/// `wall`: an hour inside what readers accept, so a reader whose clock is a
/// little behind still takes it.
fn latest_stamp_allowed(wall: i64) -> i64 {
    const MARGIN_MS: i64 = 60 * 60 * 1_000;
    wall.saturating_add(super::validation::MAX_FUTURE_CLOCK_SKEW_MS - MARGIN_MS)
}

/// Record `ts` as stamped, inside the write's own transaction. Taken under
/// the write lock above the stored value, `ts` is the new high mark — except
/// after a far-ahead stored value was left behind, which this pulls back.
fn record_sync_clock(tx: &Transaction, ts: i64) -> AppResult<()> {
    tx.execute(
        "INSERT INTO _sync_clock (id, last_ts) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET last_ts = excluded.last_ts",
        rusqlite::params![ts],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::events::{BookImportPayload, HighlightPayload};
    use rusqlite::Connection;
    use tempfile::TempDir;

    fn setup_db() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn enable_sync(writer: &SyncWriter, dir: &std::path::Path) -> Arc<EventLog> {
        let log_path = dir
            .join("logs")
            .join(format!("{}.jsonl", writer.self_device()));
        let log = Arc::new(EventLog::open(&log_path, writer.self_device(), false).unwrap());
        writer.set_should_queue(true);
        writer.set_log(Some(log.clone()));
        // Tests assert log + outbox state immediately after `with_tx`.
        // Production runs Phase 2 on a worker thread to keep the UI
        // off `bird` / `NSFileCoordinator`; force inline here so the
        // asserts don't race the spawn.
        writer.set_flush_inline_for_tests(true);
        log
    }

    fn outbox_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
            .unwrap()
    }

    fn book_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap()
    }

    /// The app and `lantern mcp` are two writers with one device id over one
    /// database. Each has its own in-memory clock, so they used to be able to
    /// stamp two writes with the same (timestamp, device) pair. The persisted
    /// clock orders them.
    #[test]
    fn two_processes_on_one_database_never_share_a_timestamp() {
        let (_dir, db) = setup_db();
        let app = SyncWriter::new("dev-A".into());
        let mcp = SyncWriter::new("dev-A".into());
        let mut stamps = Vec::new();
        for i in 0..200 {
            let writer = if i % 2 == 0 { &app } else { &mcp };
            stamps.push(writer.with_tx_now(&db, |_, now, _| Ok(now)).unwrap());
        }
        assert!(
            stamps.windows(2).all(|w| w[0] < w[1]),
            "every write above the one before it: {stamps:?}"
        );
    }

    /// A writer started after the wall clock moved back (a new process, so no
    /// in-memory clock) still stamps above the last write in the database.
    #[test]
    fn a_restart_with_the_clock_set_back_stamps_above_the_last_write() {
        let (_dir, db) = setup_db();
        // A first run whose clock was an hour fast.
        let before = SyncWriter::new("dev-A".into());
        before.logical_timestamp.store(
            chrono::Utc::now().timestamp_millis() + 3_600_000,
            Ordering::SeqCst,
        );
        let ahead = before.with_tx_now(&db, |_, now, _| Ok(now)).unwrap();
        let after_restart = SyncWriter::new("dev-A".into())
            .with_tx_now(&db, |_, now, _| Ok(now))
            .unwrap();
        assert!(after_restart > ahead);
    }

    /// A clock that was once far ahead must not pin later writes in the
    /// future: peers refuse a timestamp more than a day ahead, and then the
    /// device's whole log with it.
    #[test]
    fn a_far_ahead_clock_never_stamps_what_peers_refuse() {
        let (_dir, db) = setup_db();
        let month_ahead = chrono::Utc::now().timestamp_millis() + 30 * 24 * 3_600_000;
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO _sync_clock (id, last_ts) VALUES (1, ?1)",
                [month_ahead],
            )
            .unwrap();
        let after_restart = SyncWriter::new("dev-A".into())
            .with_tx_now(&db, |_, now, _| Ok(now))
            .unwrap();
        crate::sync::validation::ensure_not_from_far_future(after_restart, "TOO_FAR")
            .expect("peers accept it");
        let stored: i64 = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT last_ts FROM _sync_clock", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, after_restart, "the stored clock is pulled back");

        // The same for a clock that is far ahead in memory (this process).
        let fast = SyncWriter::new("dev-A".into());
        fast.logical_timestamp.store(month_ahead, Ordering::SeqCst);
        let stamped = fast.with_tx_now(&db, |_, now, _| Ok(now)).unwrap();
        crate::sync::validation::ensure_not_from_far_future(stamped, "TOO_FAR")
            .expect("peers accept it");
        assert!(stamped > after_restart, "still above the last write");
    }

    #[test]
    fn logical_timestamp_is_strictly_monotonic_within_one_millisecond() {
        let writer = SyncWriter::new("dev-A".into());

        assert_eq!(writer.next_logical_timestamp_from(1_000), 1_000);
        assert_eq!(writer.next_logical_timestamp_from(1_000), 1_001);
        assert_eq!(writer.next_logical_timestamp_from(999), 1_002);
        assert_eq!(writer.next_logical_timestamp_from(2_000), 2_000);
    }

    /// A guard that fails to acquire must leave no trace: the thread-local
    /// depth is what tells the next guard whether it is nested. Bumping it
    /// and returning `Err` marks the thread as nested forever, so every later
    /// guard skips `active_mutations` and the cross-process lock — exactly the
    /// state `begin_transition` reads to decide the blob roots are safe to move.
    #[test]
    fn failed_process_lock_does_not_poison_later_mutation_gating() {
        let dir = TempDir::new().unwrap();
        let writer = SyncWriter::new("dev-A".into());
        // A regular file where the lock file's parent directory would go, so
        // `create_dir_all` fails and the lock cannot be acquired.
        let blocker = dir.path().join("blocker");
        std::fs::write(&blocker, b"not a directory").unwrap();
        writer.set_process_lock_path(blocker.join("nested").join("sync.lock"));

        assert!(
            writer.mutation_guard().is_err(),
            "the unusable lock path should fail the guard"
        );
        assert_eq!(
            MUTATION_DEPTH.with(|depth| depth.get()),
            0,
            "a failed guard must not leave the thread marked as nested"
        );

        // With a usable path the next guard is the outermost one again.
        writer.set_process_lock_path(dir.path().join("sync.lock"));
        {
            let _guard = writer.mutation_guard().unwrap();
            assert_eq!(
                MUTATION_DEPTH.with(|depth| depth.get()),
                1,
                "the next guard after a failure must be outermost"
            );
        }
        assert_eq!(MUTATION_DEPTH.with(|depth| depth.get()), 0);
    }

    /// A `note.upsert` whose serialised log line clears the per-line cap.
    /// Notes are the one entity that can legitimately carry long prose.
    fn oversized_note(id: &str) -> EventBody {
        EventBody::NoteUpsert(crate::sync::events::NotePayload {
            id: id.into(),
            book_id: None,
            anchor_kind: "position".into(),
            normalized_word: None,
            scope: "book".into(),
            location: None,
            selected_text: None,
            content: "x".repeat(crate::sync::log::MAX_LOG_LINE_BYTES),
            content_format: "plain".into(),
            created_at: 1_000,
        })
    }

    fn import_body(id: &str) -> EventBody {
        EventBody::BookImport(BookImportPayload {
            id: id.into(),
            title: format!("Book {id}"),
            author: "Author".into(),
            description: None,
            cover_path: None,
            file_path: format!("books/{id}.epub"),
            format: "epub".into(),
            source_format: None,
            render_format: None,
            source_file_path: None,
            source_sha256: None,
            conversion_version: 0,
            genre: None,
            pages: Some(100),
        })
    }

    fn insert_book_row(tx: &Transaction, id: &str, ts: i64, device: &str) -> AppResult<()> {
        tx.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, status, progress, created_at, updated_at, updated_by_device)
             VALUES (?1, 'T', 'A', 'books/x.epub', 'epub', 'unread', 0, ?2, ?2, ?3)",
            params![id, ts, device],
        )?;
        Ok(())
    }

    // -------- behaviour with sync DISABLED --------

    #[test]
    fn sync_disabled_commits_sql_and_drops_events() {
        let (_dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());

        let body = import_body("b1");
        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(body);
                Ok(())
            })
            .unwrap();

        let conn = db.conn.lock().unwrap();
        assert_eq!(book_count(&conn), 1);
        assert_eq!(
            outbox_count(&conn),
            0,
            "outbox stays empty when sync is off"
        );
    }

    #[test]
    fn sync_disabled_propagates_closure_error_and_rolls_back() {
        let (_dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());

        let result: AppResult<()> = writer.with_tx(&db, 1_000, |tx, _events| {
            insert_book_row(tx, "b1", 1_000, "dev-A")?;
            Err(AppError::Other("boom".into()))
        });
        assert!(result.is_err());

        let conn = db.conn.lock().unwrap();
        assert_eq!(book_count(&conn), 0, "tx must roll back on closure error");
    }

    #[test]
    fn process_lock_blocks_an_independent_writer_during_transition() {
        let (dir, _db) = setup_db();
        let lock_path = dir.path().join(".sync-transition.lock");
        let transition_writer = Arc::new(SyncWriter::new("desktop".into()));
        let mutation_writer = Arc::new(SyncWriter::new("mcp".into()));
        transition_writer.set_process_lock_path(lock_path.clone());
        mutation_writer.set_process_lock_path(lock_path);

        let transition = transition_writer.begin_transition().unwrap();
        let (acquired_tx, acquired_rx) = mpsc::channel();
        let mutation_writer_for_thread = Arc::clone(&mutation_writer);
        let waiter = std::thread::spawn(move || {
            let guard = mutation_writer_for_thread.mutation_guard().unwrap();
            acquired_tx.send(()).unwrap();
            drop(guard);
        });

        assert!(
            acquired_rx
                .recv_timeout(std::time::Duration::from_millis(100))
                .is_err(),
            "an independent writer must wait while a transition holds the exclusive lock",
        );
        drop(transition);

        acquired_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("waiting writer should proceed after transition releases the lock");
        waiter.join().unwrap();
    }

    // -------- behaviour with sync ENABLED --------

    #[test]
    fn sync_enabled_writes_outbox_then_drains_to_log() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        let conn = db.conn.lock().unwrap();
        assert_eq!(book_count(&conn), 1);
        assert_eq!(
            outbox_count(&conn),
            0,
            "post-commit flush should drain the outbox"
        );

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1);
        match &events[0].body {
            EventBody::BookImport(p) => assert_eq!(p.id, "b1"),
            other => panic!("expected BookImport, got {other:?}"),
        }
        assert_eq!(events[0].device, "dev-A");
    }

    /// Regression for finding #5 in PR #191 review: the timestamp the
    /// caller passes into `with_tx` must match the `ts` field stamped onto
    /// every emitted event. A previous revision minted its own `now_ms`
    /// inside `with_tx`, so any command that crossed a millisecond
    /// boundary between picking its `now` and entering `with_tx` would
    /// write SQL `updated_at = T0` and emit an event with `ts = T1`,
    /// breaking snapshot equivalence on replayed peers.
    #[test]
    fn published_event_ts_equals_caller_ts() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        // Sleep before calling `with_tx` so the wall clock is guaranteed
        // to be past `caller_ts` by the time the writer runs — if the
        // writer minted its own ts the test would catch it.
        let caller_ts = chrono::Utc::now().timestamp_millis();
        std::thread::sleep(std::time::Duration::from_millis(5));

        writer
            .with_tx(&db, caller_ts, |tx, events| {
                insert_book_row(tx, "b1", caller_ts, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].ts, caller_ts,
            "event ts must equal the caller's ts (snapshot-equivalence invariant)"
        );

        let conn = db.conn.lock().unwrap();
        let updated_at: i64 = conn
            .query_row("SELECT updated_at FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            updated_at, caller_ts,
            "SQL updated_at and event ts must match — they're the same logical value",
        );
    }

    #[test]
    fn sync_enabled_multi_event_batch_appends_in_order() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                tx.execute(
                    "INSERT INTO highlights
                     (id, book_id, cfi_range, color, created_at, updated_at, updated_by_device)
                     VALUES ('h1', 'b1', 'cfi', 'yellow', ?1, ?1, ?2)",
                    params![1_000_i64, "dev-A"],
                )?;
                events.push(import_body("b1"));
                events.push(EventBody::HighlightAdd(HighlightPayload {
                    id: "h1".into(),
                    book_id: "b1".into(),
                    cfi_range: "cfi".into(),
                    color: "yellow".into(),
                    text_content: None,
                }));
                Ok(())
            })
            .unwrap();

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(events[0].body, EventBody::BookImport(_)));
        assert!(matches!(events[1].body, EventBody::HighlightAdd(_)));
    }

    /// Regression for the asymmetric-failure rationale in the spec:
    /// pre-existing rows in `_pending_publish` (left over from a prior
    /// `commit ok / append fail`) get drained on the next successful
    /// `with_tx` call, even if that call's own events list is empty.
    #[test]
    fn sync_enabled_drains_pre_existing_outbox_rows_on_next_call() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        // Simulate a previous failed flush by stuffing a row into the outbox
        // by hand.
        let body = import_body("b-orphan");
        let body_json = serde_json::to_string(&body).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at)
                 VALUES (?1, ?2, ?3, ?2)",
                params![uuid::Uuid::new_v4().to_string(), 500_i64, body_json],
            )
            .unwrap();
            assert_eq!(outbox_count(&conn), 1);
        }

        // A subsequent unrelated write triggers the post-commit flush even
        // though it pushes no events itself.
        writer
            .with_tx(&db, 1_000, |tx, _events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                Ok(())
            })
            .unwrap();

        let conn = db.conn.lock().unwrap();
        assert_eq!(outbox_count(&conn), 0);
        let log_events = log.read_all().unwrap();
        assert_eq!(log_events.len(), 1);
        match &log_events[0].body {
            EventBody::BookImport(p) => assert_eq!(p.id, "b-orphan"),
            other => panic!("expected the orphan event to flush, got {other:?}"),
        }
    }

    /// The flush path must not let one oversized event starve the outbox.
    /// An event too big to become a legal log line is retired on its own:
    /// the `with_tx` call still commits, the peer-visible log only holds
    /// events the reader will accept, and the outbox is left empty so the
    /// next flush is not a re-run of the same failure.
    ///
    /// Without that, every subsequent `with_tx` would re-append the same
    /// oversized row, hit `SYNC_EVENT_TOO_LARGE`, and publish nothing at
    /// all — a permanently stalled device log that no retry can clear.
    #[test]
    fn oversized_event_is_skipped_without_stalling_the_outbox() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(oversized_note("n-big"));
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        // The SQL half of the command is unaffected: an unpublishable event
        // is a sync-layer problem, not a reason to fail the user's write.
        assert_eq!(book_count(&db.conn.lock().unwrap()), 1);
        assert_eq!(
            outbox_count(&db.conn.lock().unwrap()),
            0,
            "the oversized row must be retired so it cannot block later flushes"
        );

        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 1, "the sibling event still reaches the log");
        assert!(matches!(events[0].body, EventBody::BookImport(_)));

        // And a later write flushes normally — no stuck retry loop.
        writer
            .with_tx(&db, 2_000, |tx, events| {
                insert_book_row(tx, "b2", 2_000, "dev-A")?;
                events.push(import_body("b2"));
                Ok(())
            })
            .unwrap();
        assert_eq!(log.read_all().unwrap().len(), 2);
    }

    /// Regression for the sixth-round review on PR #192: when migration
    /// is complete but the engine can't boot this session (iCloud
    /// unreachable), `set_should_queue(true)` is called but `set_log`
    /// stays at None. Writes during this session must STILL persist
    /// into `_pending_publish` so a future replay tick can drain them
    /// to peers — otherwise every write made during an unreachable
    /// session is silently lost.
    #[test]
    fn queue_only_mode_writes_outbox_without_a_log() {
        let (_dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        // Migration is complete (queue) but engine couldn't boot (no log).
        writer.set_should_queue(true);
        assert!(
            !writer.is_sync_enabled(),
            "is_sync_enabled tracks the log, not should_queue"
        );

        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        let conn = db.conn.lock().unwrap();
        assert_eq!(book_count(&conn), 1);
        assert_eq!(
            outbox_count(&conn),
            1,
            "queue-only session must persist events into _pending_publish \
             so the next launch's replay tick can drain them",
        );
    }

    /// Companion to `queue_only_mode_writes_outbox_without_a_log`: when
    /// the log later becomes available (next launch's sync boot), the
    /// accumulated outbox must drain on the first `with_tx` call. This
    /// is the publish-retry guarantee end to end.
    #[test]
    fn queue_only_outbox_drains_when_log_becomes_available() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());

        // Phase 1 — queue-only session writes an event.
        writer.set_should_queue(true);
        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();
        assert_eq!(outbox_count(&db.conn.lock().unwrap()), 1);

        // Phase 2 — next launch boots the engine. set_log enables the
        // post-commit drain. A subsequent with_tx (here, an unrelated
        // status update) flushes everything in the outbox.
        let log = enable_sync(&writer, dir.path());
        writer
            .with_tx(&db, 2_000, |tx, _events| {
                tx.execute(
                    "UPDATE books SET status = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                    params!["finished", 2_000_i64, "dev-A", "b1"],
                )?;
                Ok(())
            })
            .unwrap();

        let conn = db.conn.lock().unwrap();
        assert_eq!(
            outbox_count(&conn),
            0,
            "post-commit flush should drain everything"
        );
        let log_events = log.read_all().unwrap();
        // The queue-only event from phase 1 reaches peers via this
        // launch's drain.
        assert!(
            log_events
                .iter()
                .any(|e| matches!(e.body, EventBody::BookImport(_))),
            "phase 1's BookImport must reach the log on phase 2's boot drain"
        );
    }

    /// The real (non-inline) flush worker drains the outbox after a
    /// `with_tx` signal — exercising the signal → coalesce → drain path
    /// that replaced the per-write `std::thread::spawn` (#240).
    #[test]
    fn flush_worker_drains_outbox_on_signal() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log_path = dir
            .path()
            .join("logs")
            .join(format!("{}.jsonl", writer.self_device()));
        let log = Arc::new(EventLog::open(&log_path, writer.self_device(), false).unwrap());
        writer.set_should_queue(true);
        writer.set_log(Some(log.clone()));
        // Real worker — leave flush_inline_for_tests off so with_tx
        // signals the channel rather than draining synchronously.
        writer.spawn_flush_worker(db.clone(), log.clone());

        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        // The worker drains asynchronously — poll until the outbox empties.
        let mut drained = false;
        for _ in 0..200 {
            if outbox_count(&db.conn.lock().unwrap()) == 0 {
                drained = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            drained,
            "flush worker should drain the outbox after a with_tx signal"
        );
        assert_eq!(
            log.read_all().unwrap().len(),
            1,
            "the queued event should reach the device log via the worker",
        );
    }

    // -------- timestamps are taken under the write lock --------

    /// Writers on several threads: the outbox, in commit order, must carry
    /// strictly rising timestamps. A timestamp taken before the lock can
    /// commit after a later one, and peers would then keep a value this
    /// device has already overwritten.
    #[test]
    fn concurrent_writes_commit_in_timestamp_order() {
        let (_dir, db) = setup_db();
        let writer = Arc::new(SyncWriter::new("dev-A".into()));
        writer.set_should_queue(true);
        let threads: Vec<_> = (0..4)
            .map(|_| {
                let (db, writer) = (db.clone(), Arc::clone(&writer));
                std::thread::spawn(move || {
                    for _ in 0..250 {
                        writer
                            .with_tx_now(&db, |_tx, _now, events| {
                                events.push(EventBody::BookStatusSet {
                                    book: "b1".into(),
                                    status: "reading".into(),
                                });
                                Ok(())
                            })
                            .unwrap();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let conn = db.conn.lock().unwrap();
        let stamps: Vec<i64> = conn
            .prepare("SELECT ts FROM _pending_publish ORDER BY rowid")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(stamps.len(), 1_000);
        assert!(
            stamps.windows(2).all(|pair| pair[0] < pair[1]),
            "outbox timestamps fall somewhere in commit order"
        );
    }

    /// `with_stamped_tx` hands `stamp` the writer's next logical timestamp
    /// and writes at whatever `stamp` returns.
    #[test]
    fn with_stamped_tx_writes_at_the_stamp_it_returns() {
        let (_dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        writer.set_should_queue(true);
        let floor = chrono::Utc::now().timestamp_millis() + 3_600_000;
        let (offered, written) = writer
            .with_stamped_tx(
                &db,
                |_tx, now| Ok(now.max(floor)),
                |_tx, ts, events| {
                    events.push(EventBody::BookStatusSet {
                        book: "b1".into(),
                        status: "reading".into(),
                    });
                    Ok(ts)
                },
            )
            .map(|written| (writer.next_logical_timestamp(), written))
            .unwrap();
        assert_eq!(written, floor);
        assert!(
            offered < floor,
            "the stamp does not advance the logical clock"
        );
        let queued: i64 = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT ts FROM _pending_publish", [], |row| row.get(0))
            .unwrap();
        assert_eq!(queued, floor);
    }

    /// The gate on the rule above: outside `sync/`, nothing takes a
    /// timestamp on its own. `next_logical_timestamp` is private and
    /// `with_tx(ts)` exists only in test builds, so production code cannot
    /// call either; this catches a later change that re-exports one of them.
    #[test]
    fn no_timestamp_is_taken_outside_sync() {
        fn walk(dir: &std::path::Path, offenders: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    if !path.ends_with("sync") {
                        walk(&path, offenders);
                    }
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    let source = std::fs::read_to_string(&path).unwrap();
                    if source.contains("next_logical_timestamp") {
                        offenders.push(path.display().to_string());
                    }
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offenders = Vec::new();
        walk(&src, &mut offenders);
        assert!(
            offenders.is_empty(),
            "take the timestamp under the write lock (`SyncWriter::with_tx_now` / \
             `with_stamped_tx`), not with `next_logical_timestamp`: {offenders:?}"
        );
    }

    // -------- progress throttle (now opt-in via should_emit_progress) --------

    #[test]
    fn should_emit_progress_first_call_returns_true() {
        let writer = SyncWriter::new("dev-A".into());
        assert!(writer.should_emit_progress("b1"));
    }

    #[test]
    fn should_emit_progress_collapses_rapid_calls_to_one_per_window() {
        let writer = SyncWriter::new("dev-A".into());
        // 10 rapid checks within the same window — first is true, rest false.
        let allowed: usize = (0..10)
            .filter(|_| writer.should_emit_progress("b1"))
            .count();
        assert_eq!(allowed, 1, "rapid checks should coalesce to one per book");
    }

    #[test]
    fn should_emit_progress_is_per_book() {
        let writer = SyncWriter::new("dev-A".into());
        // Each book carries its own deadline.
        assert!(writer.should_emit_progress("b1"));
        assert!(writer.should_emit_progress("b2"));
        assert!(!writer.should_emit_progress("b1"));
        assert!(!writer.should_emit_progress("b2"));
    }

    /// Regression for finding #1 in PR #191 review: an event the closure
    /// pushes is published verbatim — `with_tx` does not silently filter
    /// `BookProgressSet` events. The throttle is now opt-in via
    /// `should_emit_progress`, so semantic transitions like
    /// `mark_finished` (which synthesize a progress event after the user
    /// just turned a page) cannot be silently swallowed.
    #[test]
    fn with_tx_keeps_working_after_a_mutation_panicked_mid_transaction() {
        let (_dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _: AppResult<()> = writer.with_tx(&db, 1_000, |tx, _events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                panic!("simulated bug inside a command");
            });
        }));
        assert!(result.is_err());

        // Before: "db conn mutex: poisoned lock" here and on every later save.
        writer
            .with_tx(&db, 2_000, |tx, _events| {
                insert_book_row(tx, "b2", 2_000, "dev-A")?;
                Ok(())
            })
            .expect("writes recover after the panic");
        let ids: Vec<String> = {
            let conn = db.reader();
            let mut stmt = conn.prepare("SELECT id FROM books ORDER BY id").unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(ids, vec!["b2".to_string()]);
    }

    #[test]
    fn with_tx_does_not_drop_progress_events_inside_throttle_window() {
        let (dir, db) = setup_db();
        let writer = SyncWriter::new("dev-A".into());
        let log = enable_sync(&writer, dir.path());

        // Seed.
        writer
            .with_tx(&db, 1_000, |tx, events| {
                insert_book_row(tx, "b1", 1_000, "dev-A")?;
                events.push(import_body("b1"));
                Ok(())
            })
            .unwrap();

        // First simulated page-turn: caller asks the throttle whether to
        // emit (true), pushes the event.
        assert!(writer.should_emit_progress("b1"));
        writer
            .with_tx(&db, 2_000, |tx, events| {
                tx.execute(
                    "UPDATE books SET progress = 50, updated_at = ?1, updated_by_device = ?2 WHERE id = 'b1'",
                    params![2_000_i64, "dev-A"],
                )?;
                events.push(EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 50,
                    cfi: Some("c50".into()),
                });
                Ok(())
            })
            .unwrap();

        // A semantic transition like mark_finished arrives inside the
        // throttle window. It deliberately does not consult the throttle
        // — and `with_tx` must publish the event regardless.
        writer
            .with_tx(&db, 2_100, |tx, events| {
                tx.execute(
                    "UPDATE books SET status='finished', progress=100, updated_at=?1, updated_by_device=?2 WHERE id='b1'",
                    params![2_100_i64, "dev-A"],
                )?;
                events.push(EventBody::BookStatusSet {
                    book: "b1".into(),
                    status: "finished".into(),
                });
                events.push(EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 100,
                    cfi: Some("c50".into()),
                });
                Ok(())
            })
            .unwrap();

        // Log: import + first progress + status + finished progress = 4.
        let events = log.read_all().unwrap();
        assert_eq!(events.len(), 4, "all four events must publish");
        let progress_events: Vec<&EventBody> = events
            .iter()
            .map(|e| &e.body)
            .filter(|b| matches!(b, EventBody::BookProgressSet { .. }))
            .collect();
        assert_eq!(
            progress_events.len(),
            2,
            "both the page-turn and the mark-finished progress events must reach peers"
        );
    }
}
