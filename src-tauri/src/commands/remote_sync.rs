//! Cloud-drive (WebDAV) sync: the account, the transfer runner and the
//! settings commands.
//!
//! The drive runs in one of two ways (`docs/impls/sync-channel-switches.md`):
//! - **alone**: the device's sync folder is `<local>/cloud-sync` and the
//!   drive is its only channel (Windows, Android, or an Apple device with
//!   only the drive switch on);
//! - **alongside iCloud** (an Apple device with both switches on): the
//!   transfer runs on the iCloud folder and relays between the two
//!   (`sync::remote::relay`). [`RemoteAccount::alongside_icloud`] says which.
//!
//! The engine is the iCloud one, unchanged. A cloud-drive device keeps its
//! sync folder at `<local>/cloud-sync` ([`migration::webdav_data_dir`]) and a
//! [`runner`] carries that folder to and from `Lantern/` on the drive. The
//! rules the transfer keeps, and what this wiring has to do for it, are in
//! `docs/impls/webdav-transport.md` ("Wiring conventions"); each is marked
//! below where it is kept.
//!
//! Where things live:
//! - server address, user name, provider: `<local>/remote-sync-account.json`
//!   (local, never synced);
//! - the password (an app password on 坚果云): `secrets.db`, key
//!   [`PASSWORD_KEY`]; never in `lantern.db`, the sync folder or a log;
//! - the transfer record: `<local>/remote-sync-state.json`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::device::DeviceIdentity;
use crate::sync::migration;
use crate::sync::remote::relay;
use crate::sync::remote::runner::{self, RemoteStatus, RemoteSyncHandle, RunnerConfig};
use crate::sync::remote::store::{Expect, RemoteError, RemoteStore};
use crate::sync::remote::transfer::{PassReport, RelayConfig, Transfer, TransferConfig};
use crate::sync::remote::webdav::{WebDavConfig, WebDavStore};
use crate::sync::transfer;
use crate::sync::writer::SyncWriter;
use crate::LocalDir;

use super::sync::SyncState;

const ACCOUNT_FILE: &str = "remote-sync-account.json";
const STATE_FILE: &str = "remote-sync-state.json";
pub const PASSWORD_KEY: &str = "remote_sync.password";
/// 坚果云's WebDAV address. Built in: the user only types the account.
pub const NUTSTORE_URL: &str = "https://dav.jianguoyun.com/dav/";
pub const PROVIDER_NUTSTORE: &str = "nutstore";
pub const PROVIDER_WEBDAV: &str = "webdav";
/// Sent to the settings window after every pass and on sign-in/out.
pub const STATUS_EVENT: &str = "remote-sync-status";

/// Server and user, without the password.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoteAccount {
    pub provider: String,
    pub server_url: String,
    pub username: String,
    /// Learned once (坚果云 refuses MOVE onto an existing file), so a later
    /// start does not upload the first replacement twice.
    #[serde(default)]
    pub move_overwrite_refused: bool,
    /// The drive runs alongside iCloud on this device (both switches on).
    #[serde(default)]
    pub alongside_icloud: bool,
}

/// How the drive runs on this device, if it does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriveMode {
    Alone,
    AlongsideIcloud,
}

/// The drive's mode from what is recorded: an account, and sync on in the
/// matching folder.
pub fn drive_mode(local_dir: &Path) -> Option<DriveMode> {
    let account = read_account(local_dir)?;
    if !migration::is_sync_enabled(local_dir) {
        return None;
    }
    match (migration::is_webdav(local_dir), account.alongside_icloud) {
        (true, false) => Some(DriveMode::Alone),
        (false, true) => Some(DriveMode::AlongsideIcloud),
        _ => None,
    }
}

/// The folder the transfer carries: the cloud-drive folder, or the iCloud
/// folder when relaying.
fn transfer_dir(local_dir: &Path) -> Option<PathBuf> {
    match drive_mode(local_dir)? {
        DriveMode::Alone => Some(migration::webdav_data_dir(local_dir)),
        DriveMode::AlongsideIcloud => migration::recorded_usable_sync_dir(local_dir),
    }
}

/// The running transfer, when this device syncs through a cloud drive.
#[derive(Default)]
pub struct RemoteSyncState {
    handle: Mutex<Option<RemoteSyncHandle>>,
    /// Held while a pass started on going to the back finishes (iOS).
    background_task: Mutex<Option<HeldTask>>,
    /// Numbers each background task, so that a timer ends only its own.
    background_generation: std::sync::atomic::AtomicU64,
    /// Book files being fetched for the reader, by drive path, with the
    /// readers' request ids waiting on each (`book-download-<id>` events).
    fetching: Mutex<std::collections::HashMap<String, Vec<String>>>,
    /// The connection is metered (mobile data), as last heard from the OS.
    metered: std::sync::atomic::AtomicBool,
    /// How the last fetch of a file for the reader ended, when it did not
    /// bring the file: the next availability check reports it once.
    fetch_failed: Mutex<std::collections::HashMap<String, (FetchFailure, std::time::Instant)>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FetchFailure {
    /// The drive does not have the file (or refuses it).
    NotOnDrive,
    /// The fetch failed (offline, the server, …); trying again may work.
    Failed,
}

struct HeldTask {
    task: crate::platform::background_task::BackgroundTask,
    /// Finished passes that mean the pass it waits for has run.
    needed: u64,
    generation: u64,
}

impl RemoteSyncState {
    fn with<T>(&self, f: impl FnOnce(&RemoteSyncHandle) -> T) -> Option<T> {
        self.handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(f)
    }

    fn take(&self) -> Option<RemoteSyncHandle> {
        self.handle.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// The engine published new events: send them up after the debounce.
    pub fn local_changed(&self) {
        self.with(RemoteSyncHandle::local_changed);
    }
}

fn account_path(local_dir: &Path) -> PathBuf {
    local_dir.join(ACCOUNT_FILE)
}

pub fn state_path(local_dir: &Path) -> PathBuf {
    local_dir.join(STATE_FILE)
}

pub fn read_account(local_dir: &Path) -> Option<RemoteAccount> {
    serde_json::from_slice(&fs::read(account_path(local_dir)).ok()?).ok()
}

fn write_account(local_dir: &Path, account: &RemoteAccount) -> AppResult<()> {
    let bytes = serde_json::to_vec_pretty(account).map_err(|e| AppError::Other(e.to_string()))?;
    let temp = account_path(local_dir).with_extension("json.tmp");
    fs::write(&temp, bytes)?;
    fs::rename(temp, account_path(local_dir))?;
    Ok(())
}

/// The address to use for `provider`: 坚果云's is fixed; any other server's
/// is what the user typed, trimmed.
fn server_url_for(provider: &str, typed: &str) -> AppResult<String> {
    match provider {
        PROVIDER_NUTSTORE => Ok(NUTSTORE_URL.to_string()),
        PROVIDER_WEBDAV => {
            let url = typed.trim();
            if url.is_empty() {
                return Err(AppError::Other("REMOTE_SERVER_MISSING".into()));
            }
            Ok(url.to_string())
        }
        _ => Err(AppError::Other("REMOTE_PROVIDER_UNKNOWN".into())),
    }
}

fn webdav_config(account: &RemoteAccount, password: &str, device_uuid: &str) -> WebDavConfig {
    let mut config = WebDavConfig::new(&account.server_url, &account.username, password);
    // Wiring convention: temporary uploads carry the device id, so a pass
    // removes only this device's leftovers.
    config.temp_tag = device_uuid.to_string();
    config.move_overwrite_refused |= account.move_overwrite_refused;
    config
}

/// A short code the settings screen turns into a sentence. Never carries the
/// address or the password.
fn error_code(error: &RemoteError) -> AppError {
    AppError::Other(format!("REMOTE_{}", error.code().to_uppercase()))
}

/// Sign in to the drive and make sure `Lantern/` exists there.
async fn check_account(config: WebDavConfig) -> AppResult<()> {
    let store = WebDavStore::new(config).map_err(|e| error_code(&e))?;
    store.ensure_dir("").await.map_err(|e| error_code(&e))?;
    store.list("").await.map_err(|e| error_code(&e))?;
    Ok(())
}

/// Start the transfer for the recorded account. Called after sign-in and at
/// launch once the engine is up. Does nothing when no account or password is
/// stored. `take_over`: the device just switched channel, so its own files
/// on the drive are older copies to replace
/// ([`Transfer::take_over_on_first_pass`]).
pub fn start(app: &AppHandle, take_over: bool) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    let device = app.state::<DeviceIdentity>().device_uuid.clone();
    let Some(account) = read_account(&local_dir) else {
        return Ok(());
    };
    let (Some(mode), Some(data_dir)) = (drive_mode(&local_dir), transfer_dir(&local_dir)) else {
        log::warn!("remote sync: account recorded but sync is not on for it; not starting");
        return Ok(());
    };
    let Some(password) = app.state::<Secrets>().get(PASSWORD_KEY)? else {
        log::warn!("remote sync: account recorded but no password; not starting");
        return Ok(());
    };
    let store = WebDavStore::new(webdav_config(&account, &password, &device))
        .map_err(|e| error_code(&e))?;
    let device_uuid = Uuid::parse_str(&device).map_err(|e| AppError::Other(e.to_string()))?;
    let config = TransferConfig {
        device_uuid,
        data_dir,
        state_path: state_path(&local_dir),
        account: webdav_config(&account, "", &device).account_key(),
        // A phone keeps books on the drive until one is opened
        // ([`fetch_book_for_reader`]); a desktop brings every book down. A
        // relay brings them all down too: the other side needs them.
        download_books: !(on_phone() && mode == DriveMode::Alone),
        // Wiring convention (package 10): no book uploads on a metered
        // connection unless the reader allowed it. Kept current by
        // [`apply_network`].
        upload_books: upload_books_now(app),
        // Wiring convention (package 12): an export imported here is
        // published as `logs/<derived id>.snapshot.json`, written only by
        // this device, so it goes up like this device's own files. Read
        // each time: an import made while the transfer runs counts at once.
        also_owned: Some(transfer::imports_owned_by(&local_dir)),
        relay: (mode == DriveMode::AlongsideIcloud).then(|| RelayConfig {
            name: crate::sync::peers::device_name(),
            platform: crate::sync::peers::current_platform().to_string(),
        }),
    };
    let mut transfer = Transfer::new(store, config);
    if take_over {
        transfer.take_over_on_first_pass();
    }
    let after_pass = {
        let app = app.clone();
        Arc::new(move |report: Option<&PassReport>| after_pass(&app, report)) as runner::AfterPass
    };
    let runner_config = RunnerConfig {
        // A hidden desktop window keeps running: keep fetching other
        // devices' changes, less often. A phone is suspended in the back.
        background_poll: (!matches!(crate::sync::peers::current_platform(), "ios" | "android"))
            .then_some(std::time::Duration::from_secs(5 * 60)),
        ..RunnerConfig::default()
    };
    let handle = runner::spawn(
        tauri::async_runtime::handle().inner(),
        transfer,
        runner_config,
        Some(after_pass),
    );
    let state = app.state::<RemoteSyncState>();
    if let Some(old) = state
        .handle
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(handle)
    {
        old.stop();
    }
    // Events the engine publishes go up after the runner's debounce.
    let hook_app = app.clone();
    app.state::<SyncWriter>()
        .set_on_published(Some(Arc::new(move || {
            hook_app.state::<RemoteSyncState>().local_changed();
        })));
    log::info!("remote sync: transfer started ({mode:?})");
    Ok(())
}

/// Stop the transfer, if running, and forget the publish hook.
fn stop(app: &AppHandle) {
    app.state::<SyncWriter>().set_on_published(None);
    if let Some(handle) = app.state::<RemoteSyncState>().take() {
        handle.stop();
    }
}

fn after_pass(app: &AppHandle, report: Option<&PassReport>) {
    let Some(report) = report else {
        // A failed pass still ends a background task waiting for it.
        let _ = app.emit(STATUS_EVENT, ());
        end_background_task_if_done(app);
        return;
    };
    // Files removed from the drive: a local copy goes only once nothing in
    // the library uses it (the book's deletion has replayed here). Until then
    // it stays, as the transfer never deletes a local file.
    let data_dir = transfer_dir(&app.state::<LocalDir>().0);
    if let (false, Some(data_dir)) = (report.removed_on_drive.is_empty(), data_dir) {
        let db = app.state::<Db>().inner().clone();
        let mut removed = Vec::new();
        for rel in &report.removed_on_drive {
            match blob_in_use(&db, rel) {
                Ok(false) => {
                    let _ = fs::remove_file(data_dir.join(rel));
                    removed.push(rel.clone());
                }
                Ok(true) => {}
                Err(e) => log::warn!("remote sync: could not check {rel}: {e}"),
            }
        }
        if !removed.is_empty() {
            app.state::<RemoteSyncState>()
                .with(|h| h.forget_removed(removed));
        }
    }
    // Relaying: files iCloud removed from its folder (a book removed on
    // another Apple device) leave the drive too, once the library no longer
    // uses them, through the deletion queue and its brake.
    if !report.removed_here.is_empty() {
        let db = app.state::<Db>().inner().clone();
        let gone: Vec<String> = report
            .removed_here
            .iter()
            .filter(|rel| matches!(blob_in_use(&db, rel), Ok(false)))
            .cloned()
            .collect();
        queue_remote_deletes(app, gone);
    }
    let _ = app.emit(STATUS_EVENT, ());
    end_background_task_if_done(app);
}

/// Whether a book, its source or its cover still points at `rel`. Fonts are
/// left alone (small, and a font row may arrive after its file).
fn blob_in_use(db: &Db, rel: &str) -> AppResult<bool> {
    if rel.starts_with("imported-fonts/") {
        return Ok(true);
    }
    let conn = db.reader();
    let used: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE file_path = ?1 OR source_file_path = ?1 OR cover_path = ?1)",
        [rel],
        |row| row.get(0),
    )?;
    if used == 1 {
        return Ok(true);
    }
    // A book whose cover path was never recorded uses `covers/<id>.img`.
    if let Some(id) = rel
        .strip_prefix("covers/")
        .and_then(|n| n.strip_suffix(".img"))
    {
        let book: i64 = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        return Ok(book == 1);
    }
    Ok(false)
}

/// The engine removed these files of a deleted book from the sync folder:
/// remove them from the drive too (wiring convention: every kind of file
/// goes through the deletion queue). Not on a cloud-drive device: nothing.
pub fn queue_deleted_blobs<R: tauri::Runtime>(app: &AppHandle<R>, rels: Vec<String>) {
    if drive_mode(&app.state::<LocalDir>().0).is_none() {
        return;
    }
    queue_remote_deletes(app, rels);
}

fn queue_remote_deletes<R: tauri::Runtime>(app: &AppHandle<R>, rels: Vec<String>) {
    if rels.is_empty() {
        return;
    }
    let state = app.state::<RemoteSyncState>();
    let Some(handle) = state
        .handle
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|h| h.clone_sender())
    else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        if let Err(e) = handle.queue_remote_delete(rels).await {
            log::warn!("remote sync: could not queue deletions: {e}");
        }
    });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct RemoteSyncView {
    /// An account is recorded and sync runs through it.
    pub signed_in: bool,
    pub provider: Option<String>,
    pub server_url: Option<String>,
    pub username: Option<String>,
    /// The transfer is running in this session.
    pub running: bool,
    /// The drive runs alongside iCloud (both switches on).
    pub alongside_icloud: bool,
    pub status: Option<RemoteStatus>,
    /// The connection is metered (mobile data) right now.
    pub metered: bool,
    /// Book files go up over a metered connection too (the reader's choice,
    /// this device only).
    pub books_on_metered: bool,
    /// Books stay on the drive until opened (a phone).
    pub books_on_demand: bool,
}

#[tauri::command]
pub fn remote_sync_status(
    local: State<'_, LocalDir>,
    state: State<'_, RemoteSyncState>,
    db: State<'_, Db>,
) -> RemoteSyncView {
    let mode = drive_mode(&local.0);
    let account = read_account(&local.0).filter(|_| mode.is_some());
    let status = state.with(RemoteSyncHandle::status);
    RemoteSyncView {
        signed_in: account.is_some(),
        alongside_icloud: mode == Some(DriveMode::AlongsideIcloud),
        provider: account.as_ref().map(|a| a.provider.clone()),
        server_url: account.as_ref().map(|a| a.server_url.clone()),
        username: account.as_ref().map(|a| a.username.clone()),
        running: status.is_some(),
        status,
        metered: state.metered.load(std::sync::atomic::Ordering::SeqCst),
        books_on_metered: books_on_metered(&db),
        books_on_demand: on_phone() && mode == Some(DriveMode::Alone),
    }
}

/// The per-device answer to "使用流量时也同步书籍". A plain local setting:
/// not in `events::is_syncable_setting`, so it never leaves this device.
pub const BOOKS_ON_METERED_KEY: &str = "remote_sync_books_on_metered";

/// A phone: books are fetched on demand, and mobile data is the usual
/// connection.
fn on_phone() -> bool {
    matches!(crate::sync::peers::current_platform(), "ios" | "android")
}

fn books_on_metered(db: &Db) -> bool {
    matches!(
        crate::commands::settings::get_setting_value(db, BOOKS_ON_METERED_KEY)
            .ok()
            .flatten()
            .as_deref(),
        Some("true")
    )
}

/// Whether book files may go up now: not on a metered connection, unless
/// the reader allowed it.
fn upload_books_now<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    let metered = crate::platform::network::is_metered();
    if let Some(state) = app.try_state::<RemoteSyncState>() {
        state
            .metered
            .store(metered, std::sync::atomic::Ordering::SeqCst);
    }
    !metered
        || app
            .try_state::<Db>()
            .is_some_and(|db| books_on_metered(&db))
}

/// Read the connection again and tell the transfer whether books may go up.
/// Called when the OS reports a network change (Android), on coming to the
/// front (iOS asks reachability then), and when the setting changes.
pub fn apply_network<R: tauri::Runtime>(app: &AppHandle<R>) {
    let allowed = upload_books_now(app);
    if let Some(state) = app.try_state::<RemoteSyncState>() {
        if state.with(|h| h.set_upload_books(allowed)).is_some() {
            let _ = app.emit(STATUS_EVENT, ());
        }
    }
}

/// 使用流量时也同步书籍.
#[tauri::command]
pub fn remote_sync_set_books_on_metered(
    app: AppHandle,
    db: State<'_, Db>,
    allowed: bool,
) -> AppResult<()> {
    {
        let conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![BOOKS_ON_METERED_KEY, if allowed { "true" } else { "false" }],
        )?;
    }
    apply_network(&app);
    let _ = app.emit(STATUS_EVENT, ());
    Ok(())
}

/// The drive path of a book file that is not on this device, when the
/// running transfer could bring it: the file belongs in the folder the
/// transfer carries. `None` everywhere else (no drive, iCloud only, or a
/// path outside the sync folder).
pub fn drive_rel_for<R: tauri::Runtime>(app: &AppHandle<R>, path: &Path) -> Option<String> {
    let state = app.try_state::<RemoteSyncState>()?;
    state.with(|_| ())?;
    let local = app.try_state::<LocalDir>()?;
    rel_under(&transfer_dir(&local.0)?, path)
}

/// `path` as a drive path (`books/x.epub`) when it lies inside `dir`.
fn rel_under(dir: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(dir).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| match c {
            std::path::Component::Normal(part) => part.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<_>>()?;
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// How long a failed fetch answers every availability check before the next
/// one tries again: longer than the reader's 2-second poll.
const FETCH_FAILURE_HOLD: std::time::Duration = std::time::Duration::from_secs(5);

/// What [`fetch_book_for_reader`] tells the availability check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriveFetch {
    /// On its way down (or about to be).
    Fetching,
    /// The drive does not have it: the book's file is missing.
    NotOnDrive,
    /// The last try failed; the reader offers to try again.
    Failed,
}

/// Bring one book file down for the reader (package 10: books on demand).
///
/// Several polls of the same book share one fetch. `watch`: the reader's
/// request id; it hears `downloading` now and `ready` or `failed` when the
/// fetch ends, on the same `book-download-<id>` channel as an iCloud
/// download, so the reader needs no second path. A fetch that ended without
/// the file is reported to every check for [`FETCH_FAILURE_HOLD`] (and not
/// started again by them); a check after that tries again.
pub fn fetch_book_for_reader<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    rel: String,
    watch: Option<&str>,
) -> DriveFetch {
    use crate::icloud::download::{event_name, BookDownloadProgress, DownloadPhase};
    let Some(state) = app.try_state::<RemoteSyncState>() else {
        return DriveFetch::Failed;
    };
    let in_flight = state
        .fetching
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&rel);
    if !in_flight {
        // Every check within a few seconds of the failure hears it (the
        // reader's poll and its failure probe both ask); a later one tries
        // again.
        let mut failed = state.fetch_failed.lock().unwrap_or_else(|e| e.into_inner());
        match failed.get(&rel) {
            Some((failure, at)) if at.elapsed() < FETCH_FAILURE_HOLD => {
                return match failure {
                    FetchFailure::NotOnDrive => DriveFetch::NotOnDrive,
                    FetchFailure::Failed => DriveFetch::Failed,
                };
            }
            Some(_) => {
                failed.remove(&rel);
            }
            None => {}
        }
    }
    let progress = |phase: DownloadPhase, error: Option<&str>| BookDownloadProgress {
        book_id: book_id.to_string(),
        phase,
        percent: None,
        done: phase != DownloadPhase::Downloading,
        error: error.map(str::to_string),
        detail: None,
    };
    if let Some(request_id) = watch {
        let _ = app.emit(
            &event_name(request_id),
            progress(DownloadPhase::Downloading, None),
        );
    }
    let first = {
        let mut fetching = state.fetching.lock().unwrap_or_else(|e| e.into_inner());
        let first = !fetching.contains_key(&rel);
        let waiting = fetching.entry(rel.clone()).or_default();
        if let Some(request_id) = watch {
            waiting.push(request_id.to_string());
        }
        first
    };
    if !first {
        return DriveFetch::Fetching;
    }
    let Some(client) = state.with(RemoteSyncHandle::clone_sender) else {
        state
            .fetching
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&rel);
        return DriveFetch::Failed;
    };
    let app = app.clone();
    let book_id = book_id.to_string();
    tauri::async_runtime::spawn(async move {
        let result = client.fetch(&rel).await;
        let failure = match &result {
            Ok(true) => None,
            Ok(false) => Some(FetchFailure::NotOnDrive),
            // Refused for size: retrying will not change it.
            Err(e) if e.is_permanent() => Some(FetchFailure::NotOnDrive),
            Err(e) => {
                log::warn!(
                    "remote sync: fetching {rel} for the reader failed: {}",
                    e.code()
                );
                Some(FetchFailure::Failed)
            }
        };
        if failure.is_none() {
            // Landed after the book was deleted here (review L2): the
            // library no longer uses it, so it does not stay.
            if let (Some(db), Some(dir)) = (
                app.try_state::<Db>(),
                app.try_state::<LocalDir>().and_then(|l| transfer_dir(&l.0)),
            ) {
                if matches!(blob_in_use(&db, &rel), Ok(false)) {
                    let _ = fs::remove_file(dir.join(&rel));
                    app.state::<RemoteSyncState>()
                        .with(|h| h.forget_removed(vec![rel.clone()]));
                }
            }
        }
        let error = failure.map(|f| match f {
            FetchFailure::NotOnDrive => crate::icloud::download::ERROR_FILE_MISSING,
            FetchFailure::Failed => crate::icloud::download::ERROR_DOWNLOAD_FAILED,
        });
        let state = app.state::<RemoteSyncState>();
        if let Some(failure) = failure {
            state
                .fetch_failed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(rel.clone(), (failure, std::time::Instant::now()));
        }
        let waiting = state
            .fetching
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&rel)
            .unwrap_or_default();
        for request_id in waiting {
            let event = BookDownloadProgress {
                book_id: book_id.clone(),
                phase: if error.is_none() {
                    DownloadPhase::Ready
                } else {
                    DownloadPhase::Failed
                },
                percent: None,
                done: true,
                error: error.map(str::to_string),
                detail: None,
            };
            let _ = app.emit(&event_name(&request_id), event);
        }
        let _ = app.emit(STATUS_EVENT, ());
    });
    DriveFetch::Fetching
}

/// Check an account without saving anything.
#[tauri::command]
pub async fn remote_sync_test(
    provider: String,
    server_url: String,
    username: String,
    password: String,
    device: State<'_, DeviceIdentity>,
) -> AppResult<()> {
    let account = RemoteAccount {
        server_url: server_url_for(&provider, &server_url)?,
        provider,
        username: username.trim().to_string(),
        move_overwrite_refused: false,
        alongside_icloud: false,
    };
    check_account(webdav_config(&account, &password, &device.device_uuid)).await
}

/// Sign in and turn the drive on.
///
/// `keep_icloud`: an Apple device that syncs through iCloud keeps it, and
/// relays between iCloud and the drive (both switches on;
/// `docs/impls/sync-channel-switches.md`). Nothing moves: the transfer runs
/// on the iCloud folder. Otherwise sync must be off, and the drive becomes
/// this device's only channel; with any sync already on it refuses with
/// `SYNC_ALREADY_ON`. The account is checked first, so a wrong password
/// changes nothing.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn remote_sync_enable(
    app: AppHandle,
    provider: String,
    server_url: String,
    username: String,
    password: String,
    keep_icloud: Option<bool>,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
    sync_state: State<'_, SyncState>,
) -> AppResult<()> {
    let alongside = enable_alongside_icloud(
        migration::is_sync_enabled(&local.0),
        migration::is_webdav(&local.0),
        sync_state.engine_snapshot()?.is_some(),
        keep_icloud.unwrap_or(false),
    )?;
    let account = RemoteAccount {
        server_url: server_url_for(&provider, &server_url)?,
        provider,
        username: username.trim().to_string(),
        move_overwrite_refused: false,
        alongside_icloud: alongside,
    };
    let config = webdav_config(&account, &password, &device.device_uuid);
    let account = RemoteAccount {
        move_overwrite_refused: config.move_overwrite_refused,
        ..account
    };
    check_account(config).await?;

    if alongside {
        save_account(&app, &account, &password)?;
        // This device's own files may be on the drive from an earlier stint
        // there, or relayed there from iCloud by another device: its iCloud
        // log is the one that counts now.
        start(&app, true)?;
    } else {
        enable_drive_only(&app, &account, &password)?;
        start(&app, false)?;
    }
    let _ = app.emit(STATUS_EVENT, ());
    Ok(())
}

/// Whether the drive goes on alongside iCloud, or alone, or is refused
/// because sync already runs: only an iCloud device that asked to keep it
/// adds the drive to a running sync.
fn enable_alongside_icloud(
    sync_on: bool,
    on_webdav: bool,
    engine_running: bool,
    keep_icloud: bool,
) -> AppResult<bool> {
    if sync_on && !on_webdav && keep_icloud {
        return Ok(true);
    }
    if sync_on || engine_running {
        return Err(AppError::Other("SYNC_ALREADY_ON".into()));
    }
    Ok(false)
}

/// Record the account and its password, with no transfer record (one from
/// an earlier account or mode describes another state of the drive; wiring
/// convention: before data_dir).
fn save_account(app: &AppHandle, account: &RemoteAccount, password: &str) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    let _ = fs::remove_file(state_path(&local_dir));
    app.state::<Secrets>().set(PASSWORD_KEY, password)?;
    write_account(&local_dir, account)
}

fn forget_account(app: &AppHandle) {
    let local_dir = app.state::<LocalDir>().0.clone();
    let _ = fs::remove_file(state_path(&local_dir));
    let _ = app.state::<Secrets>().delete(PASSWORD_KEY);
    let _ = fs::remove_file(account_path(&local_dir));
}

/// Save the account and turn sync on in the cloud-drive folder. On failure
/// the account is forgotten again and sync stays off.
fn enable_drive_only(app: &AppHandle, account: &RemoteAccount, password: &str) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    let sync_writer = app.state::<SyncWriter>();
    let enabled = (|| {
        save_account(app, account, password)?;
        let _transition = sync_writer.begin_transition()?;
        let dir = migration::set_webdav_dir(&local_dir)?;
        super::sync::enable_in_folder(
            app,
            &local_dir,
            &app.state::<Db>(),
            &app.state::<DeviceIdentity>(),
            &sync_writer,
            &app.state::<SyncState>(),
            dir,
            |_| Ok(()),
        )
        .map(|_| ())
    })();
    if enabled.is_err() {
        forget_account(app);
    }
    enabled
}

/// Turn iCloud sync on, as its own switch does.
fn icloud_on(app: &AppHandle) -> AppResult<()> {
    super::sync::sync_enable(
        app.clone(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
    )
}

/// The recorded account and password, for a channel switch that keeps the
/// drive on.
fn recorded_sign_in(app: &AppHandle) -> AppResult<(RemoteAccount, String)> {
    let account = read_account(&app.state::<LocalDir>().0)
        .ok_or_else(|| AppError::Other("REMOTE_NOT_RUNNING".into()))?;
    let password = app
        .state::<Secrets>()
        .get(PASSWORD_KEY)?
        .ok_or_else(|| AppError::Other("REMOTE_NOT_RUNNING".into()))?;
    Ok((account, password))
}

/// After a channel switch: the import snapshots this device published in the
/// folder it left go into the one sync now runs in ([`transfer::carry_imports`]).
/// Best effort: one that does not arrive is still in the database here, and
/// in the old channel.
fn carry_imports(local_dir: &Path, from: Option<&Path>) {
    let (Some(from), Some(to)) = (from, migration::recorded_usable_sync_dir(local_dir)) else {
        return;
    };
    let carried = transfer::carry_imports(local_dir, from, &to);
    if carried > 0 {
        log::info!("remote sync: carried {carried} imported export(s) into the new channel");
    }
}

/// The iCloud switch went off while both were on: this device moves to the
/// drive alone. Its books come back from the iCloud folder (as when iCloud is
/// turned off), a note in its iCloud manifest says where it went (a relay, if
/// any, replaces the note with its drive manifest), and the drive takes over
/// in the cloud-drive folder. If the drive does not come on, iCloud and the
/// drive alongside it are turned back on.
#[tauri::command]
pub async fn remote_sync_leave_icloud(app: AppHandle) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    if drive_mode(&local_dir) != Some(DriveMode::AlongsideIcloud) {
        return Err(AppError::Other("REMOTE_NOT_ALONGSIDE".into()));
    }
    let (account, password) = recorded_sign_in(&app)?;
    // Wiring convention: stop the runner before touching data_dir.
    stop(&app);
    let icloud_dir = migration::recorded_usable_sync_dir(&local_dir);
    if let Some(dir) = &icloud_dir {
        relay::remove_heartbeat(dir, &app.state::<DeviceIdentity>().device_uuid);
    }
    if let Err(e) = super::sync::disable_current(&app, Some(migration::METHOD_WEBDAV), true).await {
        // Still on iCloud: relay again.
        let _ = start(&app, false);
        return Err(e);
    }
    let alone = RemoteAccount {
        alongside_icloud: false,
        ..account.clone()
    };
    if let Err(e) = enable_drive_only(&app, &alone, &password) {
        match icloud_on(&app).and_then(|()| save_account(&app, &account, &password)) {
            Ok(()) => {
                let _ = start(&app, true);
                log::warn!(
                    "remote sync: the drive did not take over; back on iCloud with the drive: {e}"
                );
            }
            Err(back) => log::error!(
                "remote sync: the drive did not take over ({e}), nor iCloud again ({back})"
            ),
        }
        return Err(e);
    }
    carry_imports(&local_dir, icloud_dir.as_deref());
    start(&app, true)?;
    let _ = app.emit(STATUS_EVENT, ());
    let _ = app.emit("sync-status-changed", ());
    Ok(())
}

/// The iCloud switch went on while the drive was on alone: this device joins
/// iCloud and keeps the drive, relaying between them. Its books come back
/// from the cloud-drive folder and go into the iCloud folder, as when sync is
/// turned off and iCloud on. If iCloud does not come on, the drive alone is
/// turned back on.
#[tauri::command]
pub async fn remote_sync_add_icloud(app: AppHandle) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    if drive_mode(&local_dir) != Some(DriveMode::Alone) {
        return Err(AppError::Other("REMOTE_NOT_ALONE".into()));
    }
    let (account, password) = recorded_sign_in(&app)?;
    stop(&app);
    let drive_dir = migration::recorded_usable_sync_dir(&local_dir);
    if let Err(e) = super::sync::disable_current(&app, None, true).await {
        let _ = start(&app, false);
        return Err(e);
    }
    if let Err(e) = icloud_on(&app) {
        let alone = RemoteAccount {
            alongside_icloud: false,
            ..account
        };
        match enable_drive_only(&app, &alone, &password) {
            Ok(()) => {
                let _ = start(&app, true);
                log::warn!("remote sync: iCloud did not turn on; back on the drive: {e}");
            }
            Err(back) => log::error!(
                "remote sync: iCloud did not turn on ({e}), nor the drive again ({back})"
            ),
        }
        return Err(e);
    }
    carry_imports(&local_dir, drive_dir.as_deref());
    let alongside = RemoteAccount {
        alongside_icloud: true,
        ..account
    };
    save_account(&app, &alongside, &password)?;
    start(&app, true)?;
    let _ = app.emit(STATUS_EVENT, ());
    let _ = app.emit("sync-status-changed", ());
    Ok(())
}

/// Sign out: stop the transfer, take this device off the drive's device
/// list, and forget the account. Alone, sync turns off (books copied back to
/// the local library); alongside iCloud, iCloud carries on as before.
#[tauri::command]
pub async fn remote_sync_disable(
    app: AppHandle,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
    secrets: State<'_, Secrets>,
) -> AppResult<()> {
    let mode = drive_mode(&local.0);
    // Wiring convention: stop the runner first, then drop the record, and
    // only then touch data_dir.
    stop(&app);
    if let (Some(account), Ok(Some(password))) = (read_account(&local.0), secrets.get(PASSWORD_KEY))
    {
        // Best effort: other devices stop listing this one.
        if let Ok(store) = WebDavStore::new(webdav_config(&account, &password, &device.device_uuid))
        {
            let manifest = format!("devices/{}.json", device.device_uuid);
            if let Err(e) = store.delete(&manifest, Expect::Any).await {
                log::warn!(
                    "remote sync: could not remove this device from the drive: {}",
                    e.code()
                );
            }
            for peer in imports_leaving_the_drive(mode, &local.0) {
                let snapshot = format!("logs/{peer}.snapshot.json");
                if let Err(e) = store.delete(&snapshot, Expect::Any).await {
                    log::warn!(
                        "remote sync: could not remove an imported export from the drive: {}",
                        e.code()
                    );
                }
            }
        }
    }
    let _ = fs::remove_file(state_path(&local.0));
    if mode == Some(DriveMode::AlongsideIcloud) {
        if let Some(dir) = migration::recorded_usable_sync_dir(&local.0) {
            relay::remove_heartbeat(&dir, &device.device_uuid);
        }
    } else {
        super::sync::disable_current(&app, None, false).await?;
    }
    forget_account(&app);
    let _ = app.emit(STATUS_EVENT, ());
    Ok(())
}

/// The import snapshots that leave the drive with this device at sign-out.
/// Alone, all it published go with it, as on iCloud (`sync_disable` removes
/// the local copies): nobody else would ever clean them up. Alongside
/// iCloud none do: this device still syncs, and a device on the drive that
/// has not read one yet would miss it for good (`sync::transfer`).
fn imports_leaving_the_drive(mode: Option<DriveMode>, local_dir: &Path) -> Vec<String> {
    if mode == Some(DriveMode::AlongsideIcloud) {
        return Vec::new();
    }
    transfer::owned_import_peers(local_dir)
        .into_iter()
        .filter(|peer| crate::sync::validation::validate_peer_device(peer).is_ok())
        .collect()
}

/// iCloud is being turned off by its own command while the drive runs
/// alongside it: the drive goes off too (the settings screen moves to the
/// drive with [`remote_sync_leave_icloud`] instead). First the transfer
/// stops ([`pause_alongside`]); once iCloud is off the account is forgotten
/// ([`finish_alongside`]), and if iCloud stays on it starts again
/// ([`resume_alongside`]). Local only. Returns whether the drive ran
/// alongside iCloud.
pub(crate) fn pause_alongside(app: &AppHandle) -> bool {
    let local_dir = app.state::<LocalDir>().0.clone();
    if drive_mode(&local_dir) != Some(DriveMode::AlongsideIcloud) {
        return false;
    }
    stop(app);
    if let Some(dir) = migration::recorded_usable_sync_dir(&local_dir) {
        relay::remove_heartbeat(&dir, &app.state::<DeviceIdentity>().device_uuid);
    }
    true
}

/// iCloud is off: the drive that ran alongside it is forgotten.
pub(crate) fn finish_alongside(app: &AppHandle) {
    forget_account(app);
    let _ = app.emit(STATUS_EVENT, ());
}

/// iCloud could not be turned off: the drive alongside it carries on.
pub(crate) fn resume_alongside(app: &AppHandle) {
    if let Err(e) = start(app, false) {
        log::warn!("remote sync: could not start again beside iCloud: {e}");
    }
}

fn running<'a>(
    state: &'a State<'_, RemoteSyncState>,
) -> AppResult<std::sync::MutexGuard<'a, Option<RemoteSyncHandle>>> {
    let guard = state.handle.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        return Err(AppError::Other("REMOTE_NOT_RUNNING".into()));
    }
    Ok(guard)
}

/// The app came to the front or went to the back (the page's
/// `visibilitychange`). Going to the back runs a pass at once; on iOS it is
/// held open with a background task until that pass reports, or for at most
/// [`BACKGROUND_GRACE`], so the last edits leave the phone before it is
/// suspended. Nothing to do when the drive is not in use.
#[tauri::command]
pub fn remote_sync_set_foreground(app: AppHandle, foreground: bool) {
    let state = app.state::<RemoteSyncState>();
    // The pass this asks for is the first to start after now: one already
    // running may have missed the last edits.
    let Some(started) = state.with(|h| h.status().passes_started) else {
        return;
    };
    let previous = if foreground {
        state
            .background_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    } else {
        let task = crate::platform::background_task::begin("Lantern cloud-drive sync");
        let generation = state
            .background_generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let previous = state
            .background_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(HeldTask {
                task,
                needed: started + 1,
                generation,
            });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BACKGROUND_GRACE).await;
            end_background_task(&app, generation);
        });
        previous
    };
    if foreground {
        apply_network(&app);
    }
    state.with(|h| h.set_foreground(foreground));
    if let Some(held) = previous {
        held.task.end();
    }
}

/// How long a pass on going to the back may hold the app awake. iOS grants
/// about 30 seconds; ending first keeps the app from being killed.
const BACKGROUND_GRACE: std::time::Duration = std::time::Duration::from_secs(25);

/// The grace period of background task `generation` ran out. A later task
/// (the app came back and went to the back again) keeps its own time.
fn end_background_task(app: &AppHandle, generation: u64) {
    let state = app.state::<RemoteSyncState>();
    let mut slot = state
        .background_task
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if slot
        .as_ref()
        .is_some_and(|held| held.generation == generation)
    {
        if let Some(held) = slot.take() {
            held.task.end();
        }
    }
}

/// After a pass: end the background task once the pass it was waiting for
/// (the first to start after going to the back) has finished.
fn end_background_task_if_done(app: &AppHandle) {
    let state = app.state::<RemoteSyncState>();
    let Some(finished) = state.with(|h| h.status().passes) else {
        return;
    };
    let mut slot = state
        .background_task
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_some_and(|held| finished >= held.needed) {
        if let Some(held) = slot.take() {
            held.task.end();
        }
    }
}

#[tauri::command]
pub fn remote_sync_now(state: State<'_, RemoteSyncState>) -> AppResult<()> {
    running(&state)?.as_ref().expect("checked").sync_now();
    Ok(())
}

/// "Delete N files from the drive": the held deletions go ahead.
#[tauri::command]
pub fn remote_sync_confirm_deletions(state: State<'_, RemoteSyncState>) -> AppResult<()> {
    running(&state)?
        .as_ref()
        .expect("checked")
        .confirm_deletions();
    Ok(())
}

/// "Use this device's copy" after this device's files were changed on the
/// drive by another install.
#[tauri::command]
pub fn remote_sync_take_over(state: State<'_, RemoteSyncState>) -> AppResult<()> {
    running(&state)?
        .as_ref()
        .expect("checked")
        .take_over_own_files();
    Ok(())
}

/// "Try again" for files marked as unable to sync.
#[tauri::command]
pub fn remote_sync_retry_failed(state: State<'_, RemoteSyncState>) -> AppResult<()> {
    running(&state)?.as_ref().expect("checked").retry_failed();
    Ok(())
}

/// "Remove device" on a cloud-drive device: read that device's files, delete
/// them from the drive, run a tick so its events are in the library, then
/// remove the local copies (wiring convention: remove_peer_remote → tick →
/// delete_peer). `delete_unreadable`: the user confirmed removing a device
/// whose data is over the read cap, so it can never reach this library.
pub async fn remove_peer(
    app: &AppHandle,
    device_uuid: &str,
    delete_unreadable: bool,
) -> AppResult<()> {
    let target =
        Uuid::parse_str(device_uuid).map_err(|_| AppError::Other("REMOTE_BAD_DEVICE".into()))?;
    let handle = app
        .state::<RemoteSyncState>()
        .handle
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(RemoteSyncHandle::clone_sender)
        .ok_or_else(|| AppError::Other("REMOTE_NOT_RUNNING".into()))?;
    handle
        .remove_peer_remote(target, delete_unreadable)
        .await
        .map_err(|e| error_code(&e))?;
    if let Some(engine) = app.state::<SyncState>().engine_snapshot()? {
        let db = app.state::<Db>().inner().clone();
        tauri::async_runtime::spawn_blocking(move || engine.tick(&db))
            .await
            .map_err(|e| AppError::Other(e.to_string()))??;
    }
    let local_dir = app.state::<LocalDir>().0.clone();
    let own = app.state::<DeviceIdentity>().device_uuid.clone();
    crate::sync::peers::delete_peer(&migration::webdav_data_dir(&local_dir), device_uuid, &own)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_db() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn insert_book(db: &Db, id: &str, file_path: &str, cover_path: Option<&str>) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, cover_path, status, progress, created_at, updated_at)
                 VALUES (?1, 'Book', 'Author', ?2, ?3, 'unread', 0, 1, 1)",
                rusqlite::params![id, file_path, cover_path],
            )
            .unwrap();
    }

    #[test]
    fn imports_leave_the_drive_only_with_the_last_channel() {
        let local = TempDir::new().unwrap();
        let peer = crate::sync::transfer::import_peer_id(
            "aaaaaaaa-0000-4000-8000-00000000000a",
            "bbbbbbbb-0000-4000-8000-00000000000b",
        );
        fs::write(
            local.path().join("transfer-imports.json"),
            serde_json::json!([{
                "peer": peer, "source": "bbbbbbbb-0000-4000-8000-00000000000b",
                "source_name": "PC", "snapshot_id": "01A", "imported_at": 1
            }])
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            crate::sync::transfer::owned_import_peers(local.path()),
            vec![peer.clone()]
        );
        assert_eq!(
            imports_leaving_the_drive(Some(DriveMode::Alone), local.path()),
            vec![peer.clone()]
        );
        assert_eq!(imports_leaving_the_drive(None, local.path()), vec![peer]);
        assert!(
            imports_leaving_the_drive(Some(DriveMode::AlongsideIcloud), local.path()).is_empty()
        );
    }

    #[test]
    fn only_a_file_inside_the_sync_folder_has_a_drive_path() {
        let dir = Path::new("/data/cloud-sync");
        assert_eq!(
            rel_under(dir, &dir.join("books").join("傲慢 x.epub")).as_deref(),
            Some("books/傲慢 x.epub")
        );
        assert_eq!(
            rel_under(dir, Path::new("/data/elsewhere/books/a.epub")),
            None
        );
        assert_eq!(rel_under(dir, &dir.join("books/../../secret.db")), None);
        assert_eq!(rel_under(dir, dir), None);
    }

    #[test]
    fn nutstore_address_is_built_in() {
        assert_eq!(
            server_url_for(PROVIDER_NUTSTORE, "ignored").unwrap(),
            NUTSTORE_URL
        );
        assert_eq!(
            server_url_for(PROVIDER_WEBDAV, "  https://dav.example.com/  ").unwrap(),
            "https://dav.example.com/"
        );
        assert_eq!(
            server_url_for(PROVIDER_WEBDAV, "  ")
                .unwrap_err()
                .to_string(),
            "REMOTE_SERVER_MISSING"
        );
        assert!(server_url_for("ftp", "x").is_err());
    }

    #[test]
    fn account_round_trips_without_the_password() {
        let local = TempDir::new().unwrap();
        assert_eq!(read_account(local.path()), None);
        let account = RemoteAccount {
            provider: PROVIDER_NUTSTORE.into(),
            server_url: NUTSTORE_URL.into(),
            username: "reader@example.com".into(),
            move_overwrite_refused: true,
            alongside_icloud: false,
        };
        write_account(local.path(), &account).unwrap();
        assert_eq!(read_account(local.path()), Some(account));
        let text = fs::read_to_string(account_path(local.path())).unwrap();
        assert!(!text.to_lowercase().contains("password"), "{text}");
        // Not inside the sync folder, so it never reaches the drive.
        assert!(!account_path(local.path()).starts_with(migration::webdav_data_dir(local.path())));
    }

    #[test]
    fn temporary_uploads_carry_the_device_id() {
        let account = RemoteAccount {
            provider: PROVIDER_WEBDAV.into(),
            server_url: "https://dav.example.com/".into(),
            username: "u".into(),
            move_overwrite_refused: true,
            alongside_icloud: false,
        };
        let config = webdav_config(&account, "secret", "dev-123");
        assert_eq!(config.temp_tag, "dev-123");
        assert!(config.move_overwrite_refused);
    }

    #[test]
    fn the_drive_mode_needs_an_account_and_sync_on_in_the_matching_folder() {
        let local = TempDir::new().unwrap();
        let account = |alongside_icloud| RemoteAccount {
            provider: PROVIDER_NUTSTORE.into(),
            server_url: NUTSTORE_URL.into(),
            username: "u".into(),
            move_overwrite_refused: false,
            alongside_icloud,
        };
        assert_eq!(drive_mode(local.path()), None);
        migration::set_webdav_dir(local.path()).unwrap();
        migration::set_sync_enabled(local.path(), true).unwrap();
        assert_eq!(drive_mode(local.path()), None, "no account");
        write_account(local.path(), &account(false)).unwrap();
        assert_eq!(drive_mode(local.path()), Some(DriveMode::Alone));
        // An account saying "alongside iCloud" while the folder is the
        // drive's is a half-done switch: not running either way.
        write_account(local.path(), &account(true)).unwrap();
        assert_eq!(drive_mode(local.path()), None);
        let icloud = TempDir::new().unwrap();
        migration::set_shared_dir(local.path(), icloud.path()).unwrap();
        migration::set_sync_enabled(local.path(), true).unwrap();
        assert_eq!(drive_mode(local.path()), Some(DriveMode::AlongsideIcloud));
        migration::set_sync_enabled(local.path(), false).unwrap();
        assert_eq!(drive_mode(local.path()), None, "sync off");
    }

    #[test]
    fn only_an_icloud_device_that_asked_keeps_icloud_alongside() {
        // Off: the drive goes on alone, whatever was asked.
        assert!(!enable_alongside_icloud(false, false, false, false).unwrap());
        assert!(!enable_alongside_icloud(false, false, false, true).unwrap());
        // On iCloud: alongside only when asked; otherwise refused.
        assert_eq!(
            enable_alongside_icloud(true, false, true, false)
                .unwrap_err()
                .to_string(),
            "SYNC_ALREADY_ON"
        );
        assert!(enable_alongside_icloud(true, false, true, true).unwrap());
        // Already on the drive: refused either way.
        assert_eq!(
            enable_alongside_icloud(true, true, true, true)
                .unwrap_err()
                .to_string(),
            "SYNC_ALREADY_ON"
        );
        // An engine still booting counts as on.
        assert_eq!(
            enable_alongside_icloud(false, false, true, false)
                .unwrap_err()
                .to_string(),
            "SYNC_ALREADY_ON"
        );
    }

    #[test]
    fn error_codes_never_carry_details() {
        let e = error_code(&RemoteError::Offline("https://user:pw@host/".into()));
        assert_eq!(e.to_string(), "REMOTE_OFFLINE");
        assert_eq!(error_code(&RemoteError::Auth).to_string(), "REMOTE_AUTH");
    }

    #[test]
    fn a_file_is_kept_while_the_library_still_uses_it() {
        let (_dir, db) = test_db();
        insert_book(&db, "b1", "books/b1.epub", Some("covers/b1.jpg"));
        insert_book(&db, "b2", "books/b2.epub", None);
        assert!(blob_in_use(&db, "books/b1.epub").unwrap());
        assert!(blob_in_use(&db, "covers/b1.jpg").unwrap());
        // A cover never recorded on the row is found by the book's id.
        assert!(blob_in_use(&db, "covers/b2.img").unwrap());
        assert!(!blob_in_use(&db, "books/gone.epub").unwrap());
        assert!(!blob_in_use(&db, "covers/gone.img").unwrap());
        assert!(blob_in_use(&db, "imported-fonts/a.ttf").unwrap());
    }
}
