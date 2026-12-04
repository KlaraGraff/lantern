//! Cloud-drive (WebDAV) sync, for devices without iCloud: the account, the
//! transfer runner and the settings commands.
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
use crate::sync::remote::runner::{self, RemoteStatus, RemoteSyncHandle, RunnerConfig};
use crate::sync::remote::store::{Expect, RemoteError, RemoteStore};
use crate::sync::remote::transfer::{PassReport, Transfer, TransferConfig};
use crate::sync::remote::webdav::{WebDavConfig, WebDavStore};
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
}

/// The running transfer, when this device syncs through a cloud drive.
#[derive(Default)]
pub struct RemoteSyncState {
    handle: Mutex<Option<RemoteSyncHandle>>,
    /// Held while a pass started on going to the back finishes (iOS).
    background_task: Mutex<Option<HeldTask>>,
    /// Numbers each background task, so that a timer ends only its own.
    background_generation: std::sync::atomic::AtomicU64,
}

struct HeldTask {
    task: crate::platform::background_task::BackgroundTask,
    /// Finished passes that mean the pass it waits for has run.
    needed: u64,
    generation: u64,
}

impl RemoteSyncState {
    fn with<T>(&self, f: impl FnOnce(&RemoteSyncHandle) -> T) -> Option<T> {
        self.handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(f)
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
/// stored.
pub fn start(app: &AppHandle) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    let device = app.state::<DeviceIdentity>().device_uuid.clone();
    let Some(account) = read_account(&local_dir) else {
        return Ok(());
    };
    let Some(password) = app.state::<Secrets>().get(PASSWORD_KEY)? else {
        log::warn!("remote sync: account recorded but no password; not starting");
        return Ok(());
    };
    let store = WebDavStore::new(webdav_config(&account, &password, &device)).map_err(|e| error_code(&e))?;
    let device_uuid = Uuid::parse_str(&device).map_err(|e| AppError::Other(e.to_string()))?;
    let config = TransferConfig {
        device_uuid,
        data_dir: migration::webdav_data_dir(&local_dir),
        state_path: state_path(&local_dir),
        account: webdav_config(&account, "", &device).account_key(),
        // Desktop: every book comes down. On-demand books are package 10.
        download_books: true,
        upload_books: true,
        also_owned: None,
    };
    let transfer = Transfer::new(store, config);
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
    if let Some(old) = state.handle.lock().unwrap_or_else(|e| e.into_inner()).replace(handle) {
        old.stop();
    }
    // Events the engine publishes go up after the runner's debounce.
    let hook_app = app.clone();
    app.state::<SyncWriter>().set_on_published(Some(Arc::new(move || {
        hook_app.state::<RemoteSyncState>().local_changed();
    })));
    log::info!("remote sync: transfer started");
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
    if !report.removed_on_drive.is_empty() {
        let db = app.state::<Db>().inner().clone();
        let data_dir = migration::webdav_data_dir(&app.state::<LocalDir>().0);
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
            app.state::<RemoteSyncState>().with(|h| h.forget_removed(removed));
        }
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
    if let Some(id) = rel.strip_prefix("covers/").and_then(|n| n.strip_suffix(".img")) {
        let book: i64 = conn.query_row("SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)", [id], |row| row.get(0))?;
        return Ok(book == 1);
    }
    Ok(false)
}

/// The engine removed these files of a deleted book from the sync folder:
/// remove them from the drive too (wiring convention: every kind of file
/// goes through the deletion queue). Not on a cloud-drive device: nothing.
pub fn queue_deleted_blobs<R: tauri::Runtime>(app: &AppHandle<R>, rels: Vec<String>) {
    if !migration::is_webdav(&app.state::<LocalDir>().0) || rels.is_empty() {
        return;
    }
    let state = app.state::<RemoteSyncState>();
    let Some(handle) = state.handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|h| h.clone_sender()) else {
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
    pub status: Option<RemoteStatus>,
}

#[tauri::command]
pub fn remote_sync_status(local: State<'_, LocalDir>, state: State<'_, RemoteSyncState>) -> RemoteSyncView {
    let account = read_account(&local.0).filter(|_| migration::is_webdav(&local.0));
    let status = state.with(RemoteSyncHandle::status);
    RemoteSyncView {
        signed_in: account.is_some() && migration::is_sync_enabled(&local.0),
        provider: account.as_ref().map(|a| a.provider.clone()),
        server_url: account.as_ref().map(|a| a.server_url.clone()),
        username: account.as_ref().map(|a| a.username.clone()),
        running: status.is_some(),
        status,
    }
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
    };
    check_account(webdav_config(&account, &password, &device.device_uuid)).await
}

/// Sign in and turn sync on through the drive.
///
/// `leave_icloud`: an Apple device that syncs through iCloud moves to the
/// drive (the cloud-drive switch turned on while iCloud is on;
/// `docs/impls/sync-channel-switches.md`). The account is checked first, so a
/// wrong password changes nothing; then iCloud is turned off as by its own
/// switch (books copied back to the local library), leaving a note in this
/// device's iCloud manifest that it moved, and the drive is turned on. Without
/// it, any sync already on refuses with `SYNC_ALREADY_ON`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn remote_sync_enable(
    app: AppHandle,
    provider: String,
    server_url: String,
    username: String,
    password: String,
    leave_icloud: Option<bool>,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
    sync_state: State<'_, SyncState>,
) -> AppResult<()> {
    let leave_icloud = enable_leaves_icloud(
        migration::is_sync_enabled(&local.0),
        migration::is_webdav(&local.0),
        sync_state.engine_snapshot()?.is_some(),
        leave_icloud.unwrap_or(false),
    )?;
    let account = RemoteAccount {
        server_url: server_url_for(&provider, &server_url)?,
        provider,
        username: username.trim().to_string(),
        move_overwrite_refused: false,
    };
    let config = webdav_config(&account, &password, &device.device_uuid);
    let account = RemoteAccount { move_overwrite_refused: config.move_overwrite_refused, ..account };
    check_account(config).await?;

    if leave_icloud {
        // Books come back to the local library and the engine stops, exactly
        // as turning iCloud off; the enable below moves them into the
        // cloud-drive folder. If the enable then fails, this device is left
        // with sync off (not half on either channel) and says so.
        super::sync::disable_current(&app, Some(migration::METHOD_WEBDAV)).await?;
        log::info!("remote sync: left iCloud for the cloud drive");
    }

    if let Err(e) = enable_drive_only(&app, &account, &password) {
        if leave_icloud {
            // This device left iCloud a moment ago: put it back rather than
            // leave it syncing nowhere (with a note in iCloud saying it moved).
            // Turning iCloud on rewrites its manifest without the note.
            match super::sync::sync_enable(
                app.clone(),
                app.state(),
                app.state(),
                app.state(),
                app.state(),
                app.state(),
            ) {
                Ok(()) => log::warn!("remote sync: the drive did not turn on; back on iCloud: {e}"),
                Err(back) => log::error!("remote sync: the drive did not turn on ({e}), nor iCloud again ({back})"),
            }
        }
        return Err(e);
    }
    start(&app)?;
    let _ = app.emit(STATUS_EVENT, ());
    Ok(())
}

/// Save the account and turn sync on in the cloud-drive folder. On failure
/// the account is forgotten again and sync stays off.
fn enable_drive_only(app: &AppHandle, account: &RemoteAccount, password: &str) -> AppResult<()> {
    let local_dir = app.state::<LocalDir>().0.clone();
    let secrets = app.state::<Secrets>();
    let sync_writer = app.state::<SyncWriter>();
    // A record from an earlier account or session describes another state
    // of the drive: start from none (wiring convention: before data_dir).
    let _ = fs::remove_file(state_path(&local_dir));
    let enabled = (|| {
        secrets.set(PASSWORD_KEY, password)?;
        write_account(&local_dir, account)?;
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
        let _ = secrets.delete(PASSWORD_KEY);
        let _ = fs::remove_file(account_path(&local_dir));
    }
    enabled
}

/// Whether turning the drive on first leaves iCloud, or is refused because
/// sync already runs: only an iCloud device that asked to move may go on.
fn enable_leaves_icloud(sync_on: bool, on_webdav: bool, engine_running: bool, asked: bool) -> AppResult<bool> {
    let on_icloud = sync_on && !on_webdav;
    if on_icloud && asked {
        return Ok(true);
    }
    if sync_on || engine_running {
        return Err(AppError::Other("SYNC_ALREADY_ON".into()));
    }
    Ok(false)
}

/// Sign out: stop the transfer, take this device off the drive's device
/// list, copy the books back to the local library, and forget the account.
#[tauri::command]
pub async fn remote_sync_disable(
    app: AppHandle,
    local: State<'_, LocalDir>,
    device: State<'_, DeviceIdentity>,
    secrets: State<'_, Secrets>,
) -> AppResult<()> {
    // Wiring convention: stop the runner first, then drop the record, and
    // only then touch data_dir.
    stop(&app);
    if let (Some(account), Ok(Some(password))) = (read_account(&local.0), secrets.get(PASSWORD_KEY)) {
        // Best effort: other devices stop listing this one.
        if let Ok(store) = WebDavStore::new(webdav_config(&account, &password, &device.device_uuid)) {
            let manifest = format!("devices/{}.json", device.device_uuid);
            if let Err(e) = store.delete(&manifest, Expect::Any).await {
                log::warn!("remote sync: could not remove this device from the drive: {}", e.code());
            }
        }
    }
    let _ = fs::remove_file(state_path(&local.0));
    super::sync::disable_current(&app, None).await?;
    secrets.delete(PASSWORD_KEY)?;
    let _ = fs::remove_file(account_path(&local.0));
    let _ = app.emit(STATUS_EVENT, ());
    Ok(())
}

fn running<'a>(state: &'a State<'_, RemoteSyncState>) -> AppResult<std::sync::MutexGuard<'a, Option<RemoteSyncHandle>>> {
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
        state.background_task.lock().unwrap_or_else(|e| e.into_inner()).take()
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
            .replace(HeldTask { task, needed: started + 1, generation });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BACKGROUND_GRACE).await;
            end_background_task(&app, generation);
        });
        previous
    };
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
    let mut slot = state.background_task.lock().unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_some_and(|held| held.generation == generation) {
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
    let mut slot = state.background_task.lock().unwrap_or_else(|e| e.into_inner());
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
    running(&state)?.as_ref().expect("checked").confirm_deletions();
    Ok(())
}

/// "Use this device's copy" after this device's files were changed on the
/// drive by another install.
#[tauri::command]
pub fn remote_sync_take_over(state: State<'_, RemoteSyncState>) -> AppResult<()> {
    running(&state)?.as_ref().expect("checked").take_over_own_files();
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
/// delete_peer).
pub async fn remove_peer(app: &AppHandle, device_uuid: &str) -> AppResult<()> {
    let target = Uuid::parse_str(device_uuid).map_err(|_| AppError::Other("REMOTE_BAD_DEVICE".into()))?;
    let handle = app
        .state::<RemoteSyncState>()
        .handle
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(RemoteSyncHandle::clone_sender)
        .ok_or_else(|| AppError::Other("REMOTE_NOT_RUNNING".into()))?;
    handle.remove_peer_remote(target).await.map_err(|e| error_code(&e))?;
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
    fn nutstore_address_is_built_in() {
        assert_eq!(server_url_for(PROVIDER_NUTSTORE, "ignored").unwrap(), NUTSTORE_URL);
        assert_eq!(server_url_for(PROVIDER_WEBDAV, "  https://dav.example.com/  ").unwrap(), "https://dav.example.com/");
        assert_eq!(server_url_for(PROVIDER_WEBDAV, "  ").unwrap_err().to_string(), "REMOTE_SERVER_MISSING");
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
        };
        let config = webdav_config(&account, "secret", "dev-123");
        assert_eq!(config.temp_tag, "dev-123");
        assert!(config.move_overwrite_refused);
    }

    #[test]
    fn only_an_icloud_device_that_asked_leaves_icloud() {
        // Sync off: a plain sign-in.
        assert!(!enable_leaves_icloud(false, false, false, false).unwrap());
        assert!(!enable_leaves_icloud(false, false, false, true).unwrap());
        // On iCloud: refused unless the user chose to move this device.
        assert_eq!(enable_leaves_icloud(true, false, true, false).unwrap_err().to_string(), "SYNC_ALREADY_ON");
        assert!(enable_leaves_icloud(true, false, true, true).unwrap());
        // Already on the drive: refused either way (sign out first).
        assert_eq!(enable_leaves_icloud(true, true, true, true).unwrap_err().to_string(), "SYNC_ALREADY_ON");
        // An engine still running with the marker off (a turn-off in flight).
        assert_eq!(enable_leaves_icloud(false, false, true, false).unwrap_err().to_string(), "SYNC_ALREADY_ON");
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
