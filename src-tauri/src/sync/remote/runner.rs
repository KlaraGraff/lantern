//! When passes run. One task owns the [`Transfer`] and runs a pass:
//!
//! - right after it starts;
//! - every [`RunnerConfig::foreground_poll`] while the app is in front;
//! - [`RunnerConfig::local_debounce`] after this device wrote something
//!   ([`RemoteSyncHandle::local_changed`], called by the outbox flush), so a
//!   burst of writes goes up as one pass;
//! - at once when the app comes to the front, when it is about to go to the
//!   back (a last flush), and when the user presses "sync now";
//! - in the back, every [`RunnerConfig::background_poll`] when set (desktop,
//!   where a hidden window keeps running; a phone is suspended anyway).
//!
//! After a failure it waits [`RunnerConfig::failure_backoff`] doubled per
//! failure in a row, up to [`RunnerConfig::failure_backoff_max`], or longer
//! when the server sent `Retry-After`. Local writes do not cut a backoff
//! short; "sync now" and coming to the front do.
//!
//! The numbers are conservative placeholders until the 坚果云 measurements
//! (package 0) say what its rate limits allow.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use super::store::{RemoteError, RemoteResult, RemoteStore};
use super::transfer::{PassReport, RelayRole, Transfer};

#[derive(Debug, Clone)]
pub struct RunnerConfig {
    pub foreground_poll: Duration,
    /// Poll while in the back too, this often. `None`: only on local
    /// changes.
    pub background_poll: Option<Duration>,
    pub local_debounce: Duration,
    pub failure_backoff: Duration,
    pub failure_backoff_max: Duration,
}

impl Default for RunnerConfig {
    fn default() -> Self {
        RunnerConfig {
            foreground_poll: Duration::from_secs(60),
            background_poll: None,
            local_debounce: Duration::from_secs(8),
            failure_backoff: Duration::from_secs(15),
            failure_backoff_max: Duration::from_secs(10 * 60),
        }
    }
}

/// What the settings screen shows. No secrets, no server address.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RemoteStatus {
    /// Passes finished (successful or not).
    pub passes: u64,
    /// Passes started, including one running now. A pass that finishes with
    /// `passes` past a value read from here began after that read.
    pub passes_started: u64,
    /// Unix millis of the last pass that finished without error.
    pub last_success_ms: Option<i64>,
    /// [`RemoteError::code`] of the last failure, cleared by a success.
    pub last_error: Option<String>,
    pub failures_in_a_row: u32,
    /// Set while own uploads are paused because this device's files were
    /// changed on the drive by another install.
    pub own_conflict: Option<String>,
    /// Files not transferred for being over their size cap: path and size.
    pub refused: Vec<(String, u64)>,
    /// Files that failed on their own: path and [`RemoteError::code`]
    /// ("cannot sync" for the permanent ones).
    pub failed: Vec<(String, String)>,
    /// Queued remote deletions waiting for the user's confirmation (the
    /// settings show "N files waiting to be deleted from the drive").
    pub held_deletions: Vec<String>,
    pub remote_only_books: usize,
    pub last_bytes_up: u64,
    pub last_bytes_down: u64,
    /// Relaying between iCloud and the drive: whether this device carries
    /// the changes, or which device does.
    pub relay: Option<RelayStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RelayStatus {
    pub active: bool,
    /// The device that relays, when it is another one.
    pub by_name: Option<String>,
}

/// Called after every pass that finished: with its report, or `None` when it
/// failed.
pub type AfterPass = Arc<dyn Fn(Option<&PassReport>) + Send + Sync>;

enum Command {
    LocalChanged,
    SyncNow,
    Foreground(bool),
    UploadBooks(bool),
    TakeOverOwnFiles,
    QueueRemoteDelete(Vec<String>, oneshot::Sender<RemoteResult<()>>),
    ConfirmDeletions,
    RemovePeer(uuid::Uuid, bool, oneshot::Sender<RemoteResult<()>>),
    RetryFailed,
    ForgetRemoved(Vec<String>),
    Fetch(String, oneshot::Sender<RemoteResult<bool>>),
}

/// Controls the running task. Dropping it stops the task after its current
/// pass.
pub struct RemoteSyncHandle {
    tx: mpsc::UnboundedSender<Command>,
    status: Arc<Mutex<RemoteStatus>>,
    task: tokio::task::JoinHandle<()>,
    /// [`Transfer::books_up_switch`]: read before every book upload, so
    /// going onto mobile data stops them within the pass under way.
    books_up: Arc<std::sync::atomic::AtomicBool>,
}

/// A cheap copy of the handle's command channel, for awaiting a reply
/// without holding whatever lock guards the handle.
#[derive(Clone)]
pub struct RemoteSyncClient {
    tx: mpsc::UnboundedSender<Command>,
}

impl RemoteSyncClient {
    pub async fn queue_remote_delete(&self, rels: Vec<String>) -> RemoteResult<()> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::QueueRemoteDelete(rels, reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }

    pub async fn remove_peer_remote(
        &self,
        device: uuid::Uuid,
        delete_unreadable: bool,
    ) -> RemoteResult<()> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::RemovePeer(device, delete_unreadable, reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }

    /// [`RemoteSyncHandle::fetch`], from a caller that must not hold the
    /// handle's lock while it waits (opening a book that is only on the
    /// drive).
    pub async fn fetch(&self, rel: &str) -> RemoteResult<bool> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::Fetch(rel.to_string(), reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }
}

impl RemoteSyncHandle {
    pub fn clone_sender(&self) -> RemoteSyncClient {
        RemoteSyncClient {
            tx: self.tx.clone(),
        }
    }

    /// This device wrote to the sync folder.
    pub fn local_changed(&self) {
        let _ = self.tx.send(Command::LocalChanged);
    }

    pub fn sync_now(&self) {
        let _ = self.tx.send(Command::SyncNow);
    }

    /// The app came to the front (`true`) or is going to the back (`false`).
    pub fn set_foreground(&self, foreground: bool) {
        let _ = self.tx.send(Command::Foreground(foreground));
    }

    /// Whether book files may be uploaded (off on a metered connection).
    /// Takes effect at once, also inside a pass under way.
    pub fn set_upload_books(&self, allowed: bool) {
        self.books_up
            .store(allowed, std::sync::atomic::Ordering::SeqCst);
        let _ = self.tx.send(Command::UploadBooks(allowed));
    }

    /// The user chose this device's copy after an own-file conflict.
    pub fn take_over_own_files(&self) {
        let _ = self.tx.send(Command::TakeOverOwnFiles);
    }

    /// Remove these files from the drive on the next pass (the engine
    /// removed a book's files). Another device's files are refused.
    pub async fn queue_remote_delete(&self, rels: Vec<String>) -> RemoteResult<()> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::QueueRemoteDelete(rels, reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }

    /// The user confirmed the held-back remote deletions.
    pub fn confirm_deletions(&self) {
        let _ = self.tx.send(Command::ConfirmDeletions);
    }

    /// "Remove device": delete that device's files from the drive (see
    /// [`Transfer::remove_peer_remote`]). Runs between passes.
    pub async fn remove_peer_remote(
        &self,
        device: uuid::Uuid,
        delete_unreadable: bool,
    ) -> RemoteResult<()> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::RemovePeer(device, delete_unreadable, reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }

    /// The listed local copies were removed (see
    /// [`PassReport::removed_on_drive`]): drop their records.
    pub fn forget_removed(&self, rels: Vec<String>) {
        let _ = self.tx.send(Command::ForgetRemoved(rels));
    }

    /// The user asked to try the files marked "cannot sync" again.
    pub fn retry_failed(&self) {
        let _ = self.tx.send(Command::RetryFailed);
    }

    /// Fetch a book file now (opening a book that is not on this device).
    pub async fn fetch(&self, rel: &str) -> RemoteResult<bool> {
        let (reply, answer) = oneshot::channel();
        self.tx
            .send(Command::Fetch(rel.to_string(), reply))
            .map_err(|_| RemoteError::Config("sync stopped".into()))?;
        answer
            .await
            .map_err(|_| RemoteError::Config("sync stopped".into()))?
    }

    pub fn status(&self) -> RemoteStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn stop(self) {
        drop(self.tx);
        // The task ends at its next wait; no need to block on it.
        drop(self.task);
    }
}

/// Start the task on `runtime`. `after_pass` runs after every pass that
/// finished (the caller can, for example, refresh the settings screen).
pub fn spawn<S>(
    runtime: &tokio::runtime::Handle,
    transfer: Transfer<S>,
    config: RunnerConfig,
    after_pass: Option<AfterPass>,
) -> RemoteSyncHandle
where
    S: RemoteStore + 'static,
{
    let (tx, rx) = mpsc::unbounded_channel();
    let status = Arc::new(Mutex::new(RemoteStatus::default()));
    let books_up = transfer.books_up_switch();
    let task = runtime.spawn(run(transfer, config, rx, status.clone(), after_pass));
    RemoteSyncHandle {
        tx,
        status,
        task,
        books_up,
    }
}

async fn run<S: RemoteStore>(
    mut transfer: Transfer<S>,
    config: RunnerConfig,
    mut rx: mpsc::UnboundedReceiver<Command>,
    status: Arc<Mutex<RemoteStatus>>,
    after_pass: Option<AfterPass>,
) {
    let mut due: Option<Instant> = Some(Instant::now());
    let mut not_before: Option<Instant> = None;
    let mut foreground = true;
    let mut failures: u32 = 0;
    let update = |f: &mut dyn FnMut(&mut RemoteStatus)| {
        let mut guard = status.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard);
    };

    loop {
        let wake = due;
        tokio::select! {
            command = rx.recv() => {
                let now = Instant::now();
                match command {
                    None => break,
                    Some(Command::LocalChanged) => {
                        let mut at = now + config.local_debounce;
                        if let Some(earliest) = not_before {
                            at = at.max(earliest);
                        }
                        due = Some(due.map_or(at, |d| d.min(at)));
                    }
                    Some(Command::SyncNow) => {
                        transfer.list_everything_next_pass();
                        due = Some(now);
                    }
                    Some(Command::Foreground(front)) => {
                        foreground = front;
                        due = Some(now);
                    }
                    Some(Command::UploadBooks(allowed)) => {
                        // Back on Wi-Fi: send the books that waited now.
                        if transfer.set_upload_books(allowed) {
                            due = Some(now);
                        }
                    }
                    Some(Command::TakeOverOwnFiles) => {
                        if let Err(e) = transfer.take_over_own_files() {
                            log::warn!("[sync/remote] could not reset own-file record: {e}");
                        }
                        update(&mut |s| s.own_conflict = None);
                        due = Some(now);
                    }
                    Some(Command::QueueRemoteDelete(rels, reply)) => {
                        let result = rels.iter().try_for_each(|rel| transfer.queue_remote_delete(rel));
                        let _ = reply.send(result);
                        due = Some(due.map_or(now + config.local_debounce, |d| d.min(now + config.local_debounce)));
                    }
                    Some(Command::ConfirmDeletions) => {
                        transfer.confirm_deletions();
                        update(&mut |s| s.held_deletions.clear());
                        due = Some(now);
                    }
                    Some(Command::RemovePeer(device, delete_unreadable, reply)) => {
                        let _ = reply.send(transfer.remove_peer_remote(&device, delete_unreadable).await);
                    }
                    Some(Command::ForgetRemoved(rels)) => {
                        for rel in rels {
                            if let Err(e) = transfer.forget_removed(&rel) {
                                log::warn!("[sync/remote] could not drop the record of {rel}: {e}");
                            }
                        }
                    }
                    Some(Command::RetryFailed) => {
                        if let Err(e) = transfer.retry_failed() {
                            log::warn!("[sync/remote] could not clear failures: {e}");
                        }
                        transfer.list_everything_next_pass();
                        due = Some(now);
                    }
                    Some(Command::Fetch(rel, reply)) => {
                        let _ = reply.send(transfer.fetch(&rel).await);
                    }
                }
            }
            _ = sleep_until(wake), if wake.is_some() => {
                due = None;
                update(&mut |s| s.passes_started += 1);
                let result = transfer.run_pass().await;
                let now = Instant::now();
                match result {
                    Ok(report) => {
                        failures = 0;
                        not_before = None;
                        update(&mut |s| {
                            s.passes += 1;
                            s.last_success_ms = Some(chrono::Utc::now().timestamp_millis());
                            s.last_error = None;
                            s.failures_in_a_row = 0;
                            s.own_conflict = report.own_conflict.clone();
                            s.refused = report.refused.clone();
                            s.failed = report.failed.clone();
                            s.held_deletions = report.held_deletions.clone();
                            s.remote_only_books = report.remote_only_books;
                            s.last_bytes_up = report.bytes_up;
                            s.last_bytes_down = report.bytes_down;
                            s.relay = report.relay.as_ref().map(|role| match role {
                                RelayRole::Active => RelayStatus { active: true, by_name: None },
                                RelayRole::Standby { name, .. } => {
                                    RelayStatus { active: false, by_name: Some(name.clone()) }
                                }
                            });
                        });
                        if let Some(callback) = &after_pass {
                            callback(Some(&report));
                        }
                        if foreground {
                            due = Some(now + config.foreground_poll);
                        } else if let Some(poll) = config.background_poll {
                            due = Some(now + poll);
                        }
                    }
                    Err(error) => {
                        failures += 1;
                        let mut wait = config
                            .failure_backoff
                            .saturating_mul(1 << (failures - 1).min(16))
                            .min(config.failure_backoff_max);
                        if let RemoteError::Throttled { retry_after: Some(after) } = &error {
                            wait = wait.max(*after).min(config.failure_backoff_max.max(*after));
                        }
                        log::info!(
                            "[sync/remote] pass failed ({}), {failures} in a row, next try in {wait:?}",
                            error.code()
                        );
                        update(&mut |s| {
                            s.passes += 1;
                            s.last_error = Some(error.code().to_string());
                            s.failures_in_a_row = failures;
                        });
                        not_before = Some(now + wait);
                        due = not_before;
                        if let Some(callback) = &after_pass {
                            callback(None);
                        }
                    }
                }
            }
        }
    }
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}
