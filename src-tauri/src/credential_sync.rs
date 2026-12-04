//! Syncs the AI services, with their API keys, across the reader's own
//! devices. Design and decision table: `docs/impls/credential-sync.md`.
//!
//! Local storage is untouched: profiles and credentials stay in `lantern.db`,
//! key values in `secrets.db`, and the router reads them as it always has.
//! This module only reconciles those tables with a [`RecordStore`] — iCloud
//! Keychain on Apple devices (`platform/keychain.rs`). Every record carries
//! its keys inside it, so a store must be end-to-end encrypted; that is the
//! contract an implementation signs up to.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::ai::grounding::vector::EMBEDDING_SECRET_REF;
use crate::ai::router;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

const RECORD_VERSION: u64 = 1;
const PROFILE_PREFIX: &str = "ai.profile.";
const AI_SETTINGS_ID: &str = "ai.settings";
const TTS_ID: &str = "tts.custom";
/// Local-only switch; anything but "false" means on.
pub const ENABLED_SETTING: &str = "ai_config_sync";
pub const CHANGED_EVENT: &str = "ai-config-changed";
const INTERVAL: Duration = Duration::from_secs(60);

const PROFILE_COLUMNS: &[&str] = &[
    "label",
    "provider",
    "auth_mode",
    "base_url",
    "api_mode",
    "model",
    "temperature",
    "keep_alive",
    "enabled",
    "priority",
    "reasoning_effort",
    "reasoning_effort_all_features",
];
const AI_SETTING_KEYS: &[&str] = &[
    "ai_reading_profile_id",
    "ai_background_profile_id",
    "ai_embedding_endpoint",
    "ai_embedding_model",
    "ai_embedding_dimensions",
    "ai_embedding_configured",
];
const TTS_SETTING_KEYS: &[&str] = &[
    "tts_base_url",
    "tts_model",
    "tts_voice_uk",
    "tts_voice_us",
    "tts_speed",
];
const TTS_SECRET: &str = "tts_api_key";

/// Where records go. Implementations must encrypt end to end.
pub trait RecordStore {
    /// Stable name that keys this device's last-synced view of the store, so
    /// two stores (iCloud Keychain and WebDAV on one Mac) keep separate views
    /// and a change arriving through one is passed on through the other.
    fn name(&self) -> &'static str;
    fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError>;
    fn put(&self, id: &str, data: &[u8]) -> Result<(), StoreError>;
    fn delete(&self, id: &str) -> Result<(), StoreError>;
}

#[derive(Debug)]
pub enum StoreError {
    /// This build or device cannot use the store at all. Not an error to
    /// retry; the status shows sync as unavailable.
    Unavailable(String),
    Other(String),
}

impl From<StoreError> for AppError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Unavailable(message) | StoreError::Other(message) => {
                AppError::Other(message)
            }
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    pub applied: usize,
    pub uploaded: usize,
    pub deleted_here: usize,
    pub deleted_remote: usize,
}

impl Outcome {
    fn changed_here(&self) -> bool {
        self.applied + self.deleted_here > 0
    }
}

fn digest(data: &Value) -> String {
    let bytes = serde_json::to_vec(data).unwrap_or_default();
    Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn encode(data: &Value) -> Vec<u8> {
    serde_json::to_vec(&json!({ "v": RECORD_VERSION, "data": data })).unwrap_or_default()
}

/// `None` for anything this version cannot read: a newer record format or
/// a damaged item. Such a record is left alone on both sides.
fn decode(bytes: &[u8]) -> Option<Value> {
    let envelope: Value = serde_json::from_slice(bytes).ok()?;
    if envelope.get("v")?.as_u64()? != RECORD_VERSION {
        return None;
    }
    let data = envelope.get("data")?;
    data.is_object().then(|| data.clone())
}

fn is_known_id(id: &str) -> bool {
    id == AI_SETTINGS_ID || id == TTS_ID || id.starts_with(PROFILE_PREFIX)
}

// ---------------------------------------------------------------------------
// Reading the local state

fn read_settings(db: &Db, keys: &[&str]) -> AppResult<Map<String, Value>> {
    let conn = db.reader();
    let mut values = Map::new();
    for key in keys {
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(value) = value {
            values.insert((*key).to_string(), Value::String(value));
        }
    }
    Ok(values)
}

/// The default DeepSeek row every fresh install seeds: no key, config never
/// touched. It says nothing worth syncing, and two devices would each carry
/// their own copy under a different random id.
fn is_pristine_seed(profile: &Map<String, Value>, credentials: &[Value]) -> bool {
    credentials.is_empty()
        && profile.get("label") == Some(&json!("DeepSeek"))
        && profile.get("provider") == Some(&json!("deepseek"))
        && profile.get("auth_mode") == Some(&json!("api_key"))
        && profile.get("base_url") == Some(&Value::Null)
        && profile.get("model") == Some(&json!(router::DEEPSEEK_DEFAULT_MODEL))
}

struct LocalProfile {
    data: Value,
    pristine: bool,
}

fn read_profiles(db: &Db, secrets: &Secrets) -> AppResult<BTreeMap<String, LocalProfile>> {
    let rows: Vec<(String, Map<String, Value>)> = {
        let conn = db.reader();
        let mut statement = conn.prepare(&format!(
            "SELECT id, {} FROM ai_profiles",
            PROFILE_COLUMNS.join(", ")
        ))?;
        let rows = statement
            .query_map([], |row| {
                let mut config = Map::new();
                for (index, column) in PROFILE_COLUMNS.iter().enumerate() {
                    let value: rusqlite::types::Value = row.get(index + 1)?;
                    config.insert((*column).to_string(), sql_to_json(value));
                }
                Ok((row.get::<_, String>(0)?, config))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut profiles = BTreeMap::new();
    for (id, config) in rows {
        let credential_rows: Vec<(String, String, i64, i64, String)> = {
            let conn = db.reader();
            let mut statement = conn.prepare(
                "SELECT id, label, enabled, priority, secret_ref FROM ai_credentials
                 WHERE profile_id = ?1 ORDER BY priority ASC, id ASC",
            )?;
            let rows = statement
                .query_map(params![id], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut credentials = Vec::new();
        for (credential_id, label, enabled, priority, secret_ref) in credential_rows {
            // A row whose key is gone cannot be used anywhere; nothing to send.
            let Some(value) = secrets.get(&secret_ref)? else {
                continue;
            };
            credentials.push(json!({
                "id": credential_id,
                "label": label,
                "enabled": enabled,
                "priority": priority,
                "value": value,
            }));
        }
        let pristine = is_pristine_seed(&config, &credentials);
        let mut data = config;
        data.insert("credentials".to_string(), Value::Array(credentials));
        profiles.insert(
            format!("{PROFILE_PREFIX}{id}"),
            LocalProfile {
                data: Value::Object(data),
                pristine,
            },
        );
    }
    Ok(profiles)
}

fn sql_to_json(value: rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as Sql;
    match value {
        Sql::Null => Value::Null,
        Sql::Integer(number) => json!(number),
        Sql::Real(number) => json!(number),
        Sql::Text(text) => Value::String(text),
        Sql::Blob(_) => Value::Null,
    }
}

fn json_to_sql(value: Option<&Value>) -> rusqlite::types::Value {
    use rusqlite::types::Value as Sql;
    match value {
        None | Some(Value::Null) => Sql::Null,
        Some(Value::Bool(flag)) => Sql::Integer(*flag as i64),
        Some(Value::Number(number)) => number
            .as_i64()
            .map(Sql::Integer)
            .or_else(|| number.as_f64().map(Sql::Real))
            .unwrap_or(Sql::Null),
        Some(Value::String(text)) => Sql::Text(text.clone()),
        Some(other) => Sql::Text(other.to_string()),
    }
}

fn settings_record(
    db: &Db,
    secrets: &Secrets,
    keys: &[&str],
    secret: &str,
) -> AppResult<Option<Value>> {
    let mut data = read_settings(db, keys)?;
    if let Some(value) = secrets.get(secret)? {
        data.insert("key".to_string(), Value::String(value));
    }
    Ok((!data.is_empty()).then_some(Value::Object(data)))
}

struct Local {
    records: BTreeMap<String, Value>,
    pristine_profiles: Vec<String>,
}

fn read_local(db: &Db, secrets: &Secrets) -> AppResult<Local> {
    let mut records = BTreeMap::new();
    let mut pristine_profiles = Vec::new();
    for (id, profile) in read_profiles(db, secrets)? {
        if profile.pristine {
            pristine_profiles.push(id);
        } else {
            records.insert(id, profile.data);
        }
    }
    if let Some(data) = settings_record(db, secrets, AI_SETTING_KEYS, EMBEDDING_SECRET_REF)? {
        records.insert(AI_SETTINGS_ID.to_string(), data);
    }
    if let Some(data) = settings_record(db, secrets, TTS_SETTING_KEYS, TTS_SECRET)? {
        records.insert(TTS_ID.to_string(), data);
    }
    Ok(Local {
        records,
        pristine_profiles,
    })
}

// ---------------------------------------------------------------------------
// Writing remote records here

fn apply_settings(
    db: &Db,
    secrets: &Secrets,
    keys: &[&str],
    secret: &str,
    data: Option<&Value>,
) -> AppResult<()> {
    let key = data
        .and_then(|data| data.get("key"))
        .and_then(Value::as_str);
    secrets.set_many(&[(secret, key)])?;
    let conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.unchecked_transaction()?;
    for setting in keys {
        match data
            .and_then(|data| data.get(*setting))
            .and_then(Value::as_str)
        {
            Some(value) => tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![setting, value],
            )?,
            None => tx.execute("DELETE FROM settings WHERE key = ?1", params![setting])?,
        };
    }
    tx.commit()?;
    Ok(())
}

fn credential_refs(db: &Db, profile_id: &str) -> AppResult<HashMap<String, String>> {
    let conn = db.reader();
    let mut statement =
        conn.prepare("SELECT id, secret_ref FROM ai_credentials WHERE profile_id = ?1")?;
    let rows = statement
        .query_map(params![profile_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<HashMap<_, _>, _>>()?;
    Ok(rows)
}

fn apply_profile(db: &Db, secrets: &Secrets, profile_id: &str, data: &Value) -> AppResult<()> {
    let existing = credential_refs(db, profile_id)?;
    let incoming = data
        .get("credentials")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut keep = BTreeSet::new();
    let mut rows = Vec::new();
    let mut secret_writes: Vec<(String, Option<String>)> = Vec::new();
    for credential in &incoming {
        let (Some(id), Some(value)) = (
            credential.get("id").and_then(Value::as_str),
            credential.get("value").and_then(Value::as_str),
        ) else {
            continue;
        };
        let secret_ref = existing
            .get(id)
            .cloned()
            .unwrap_or_else(|| format!("ai_api_key/{id}"));
        keep.insert(id.to_string());
        secret_writes.push((secret_ref.clone(), Some(value.to_string())));
        rows.push((
            id.to_string(),
            credential
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("API key")
                .to_string(),
            secret_ref,
            router::suffix(value),
            credential
                .get("enabled")
                .and_then(Value::as_i64)
                .unwrap_or(1),
            credential
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or(0),
        ));
    }
    for (id, secret_ref) in &existing {
        if !keep.contains(id) {
            secret_writes.push((secret_ref.clone(), None));
        }
    }
    // Keys first, rows second, as `add_credential` does: a row never points
    // at a key that is not there yet.
    let writes: Vec<(&str, Option<&str>)> = secret_writes
        .iter()
        .filter(|(_, value)| value.is_some())
        .map(|(key, value)| (key.as_str(), value.as_deref()))
        .collect();
    secrets.set_many(&writes)?;

    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
        let tx = conn.transaction()?;
        let columns = PROFILE_COLUMNS.join(", ");
        let placeholders = (0..PROFILE_COLUMNS.len())
            .map(|index| format!("?{}", index + 3))
            .collect::<Vec<_>>()
            .join(", ");
        let updates = PROFILE_COLUMNS
            .iter()
            .map(|column| format!("{column} = excluded.{column}"))
            .collect::<Vec<_>>()
            .join(", ");
        let mut values: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(profile_id.to_string()),
            rusqlite::types::Value::Integer(now),
        ];
        values.extend(
            PROFILE_COLUMNS
                .iter()
                .map(|column| json_to_sql(data.get(*column))),
        );
        tx.execute(
            &format!(
                "INSERT INTO ai_profiles (id, created_at, updated_at, {columns})
                 VALUES (?1, ?2, ?2, {placeholders})
                 ON CONFLICT(id) DO UPDATE SET {updates}, updated_at = ?2"
            ),
            rusqlite::params_from_iter(values.iter()),
        )?;
        for id in existing.keys().filter(|id| !keep.contains(*id)) {
            tx.execute("DELETE FROM ai_credentials WHERE id = ?1", params![id])?;
        }
        for (id, label, secret_ref, masked, enabled, priority) in &rows {
            tx.execute(
                "INSERT INTO ai_credentials (id, profile_id, label, secret_ref, masked_suffix, enabled, priority, state, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?8)
                 ON CONFLICT(id) DO UPDATE SET profile_id = excluded.profile_id, label = excluded.label,
                     masked_suffix = excluded.masked_suffix, enabled = excluded.enabled,
                     priority = excluded.priority, updated_at = excluded.updated_at",
                params![id, profile_id, label, secret_ref, masked, enabled, priority, now],
            )?;
        }
        tx.commit()?;
    }
    let removals: Vec<(&str, Option<&str>)> = secret_writes
        .iter()
        .filter(|(_, value)| value.is_none())
        .map(|(key, _)| (key.as_str(), None))
        .collect();
    secrets.set_many(&removals)?;
    Ok(())
}

fn apply(db: &Db, secrets: &Secrets, id: &str, data: Option<&Value>) -> AppResult<()> {
    if id == AI_SETTINGS_ID {
        return apply_settings(db, secrets, AI_SETTING_KEYS, EMBEDDING_SECRET_REF, data);
    }
    if id == TTS_ID {
        return apply_settings(db, secrets, TTS_SETTING_KEYS, TTS_SECRET, data);
    }
    let Some(profile_id) = id.strip_prefix(PROFILE_PREFIX) else {
        return Ok(());
    };
    match data {
        Some(data) => apply_profile(db, secrets, profile_id, data),
        None => match router::delete_profile(db, secrets, profile_id) {
            Err(AppError::Other(message)) if message == "AI_PROFILE_NOT_FOUND" => Ok(()),
            other => other,
        },
    }
}

// ---------------------------------------------------------------------------
// Reconcile

enum Step {
    MarkSynced(String),
    Upload(Value),
    ApplyHere(Value),
    DeleteHere,
    DeleteRemote,
    Forget,
}

/// The three-way decision of `docs/impls/credential-sync.md`. Pure, so the
/// table can be tested row by row.
fn decide(local: Option<&Value>, remote: Option<&Value>, synced: Option<&str>) -> Step {
    let local_digest = local.map(digest);
    let remote_digest = remote.map(digest);
    match (local, remote) {
        (None, None) => Step::Forget,
        (Some(local), None) => {
            if synced.is_some() && synced == local_digest.as_deref() {
                Step::DeleteHere
            } else {
                Step::Upload(local.clone())
            }
        }
        (None, Some(remote)) => {
            if synced.is_some() && synced == remote_digest.as_deref() {
                Step::DeleteRemote
            } else {
                Step::ApplyHere(remote.clone())
            }
        }
        (Some(local), Some(remote)) => {
            let local_digest = local_digest.unwrap_or_default();
            let remote_digest = remote_digest.unwrap_or_default();
            if local_digest == remote_digest {
                Step::MarkSynced(local_digest)
            } else if synced.is_none() || synced == Some(local_digest.as_str()) {
                // Unchanged here since the last sync, or this device is
                // joining: what the other devices agreed on wins.
                Step::ApplyHere(remote.clone())
            } else {
                // Changed here (alone, or alongside another device): this
                // device is the one being edited right now.
                Step::Upload(local.clone())
            }
        }
    }
}

pub fn reconcile(db: &Db, secrets: &Secrets, store: &dyn RecordStore) -> AppResult<Outcome> {
    let listed = store.list()?;
    let mut remote = BTreeMap::new();
    let mut unreadable = BTreeSet::new();
    for (id, bytes) in listed {
        if !is_known_id(&id) {
            unreadable.insert(id);
            continue;
        }
        match decode(&bytes) {
            Some(data) => {
                remote.insert(id, data);
            }
            None => {
                unreadable.insert(id);
            }
        }
    }
    let local = read_local(db, secrets)?;
    let store_name = store.name();
    let mut synced = secrets.sync_state(store_name)?;
    // The store answering with nothing at all after we have synced is far
    // more likely a reset (iCloud signed out, keychain wiped) than every other
    // device deleting everything. Treat it as joining afresh: upload what is
    // here rather than delete it.
    if remote.is_empty() && unreadable.is_empty() && !synced.is_empty() {
        log::warn!("credential sync: store is empty after a previous sync; re-uploading");
        secrets.clear_sync_state(Some(store_name))?;
        synced.clear();
    }

    let ids: BTreeSet<String> = local
        .records
        .keys()
        .chain(remote.keys())
        .chain(synced.keys())
        .filter(|id| !unreadable.contains(*id))
        .cloned()
        .collect();
    let mut outcome = Outcome::default();
    let mut applied_profile = false;
    for id in ids {
        let step = decide(
            local.records.get(&id),
            remote.get(&id),
            synced.get(&id).map(String::as_str),
        );
        match step {
            Step::Forget => secrets.set_sync_state(store_name, &id, None)?,
            Step::MarkSynced(digest) => secrets.set_sync_state(store_name, &id, Some(&digest))?,
            Step::Upload(data) => {
                store.put(&id, &encode(&data))?;
                secrets.set_sync_state(store_name, &id, Some(&digest(&data)))?;
                outcome.uploaded += 1;
            }
            Step::ApplyHere(data) => {
                apply(db, secrets, &id, Some(&data))?;
                applied_profile |= id.starts_with(PROFILE_PREFIX);
                secrets.set_sync_state(store_name, &id, Some(&digest(&data)))?;
                outcome.applied += 1;
            }
            Step::DeleteHere => {
                apply(db, secrets, &id, None)?;
                secrets.set_sync_state(store_name, &id, None)?;
                outcome.deleted_here += 1;
            }
            Step::DeleteRemote => {
                store.delete(&id)?;
                secrets.set_sync_state(store_name, &id, None)?;
                outcome.deleted_remote += 1;
            }
        }
    }
    // A service from another device just arrived, so the untouched seed is a
    // duplicate the reader never asked for.
    if applied_profile {
        for id in &local.pristine_profiles {
            if let Some(profile_id) = id.strip_prefix(PROFILE_PREFIX) {
                router::delete_profile(db, secrets, profile_id)?;
                outcome.deleted_here += 1;
            }
        }
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// Running it

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub enabled: bool,
    /// `None` until the first attempt; `false` when this build cannot use
    /// the store (no entitlement, or a platform without one yet).
    pub available: Option<bool>,
    pub last_synced_at: Option<i64>,
    pub last_error: Option<String>,
}

static STATUS: Mutex<Option<SyncStatus>> = Mutex::new(None);
static RUN_LOCK: Mutex<()> = Mutex::new(());
static WAKE: OnceLock<Mutex<Sender<()>>> = OnceLock::new();

fn is_enabled(db: &Db) -> bool {
    db.reader()
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![ENABLED_SETTING],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .is_none_or(|value| value != "false")
}

pub fn status(db: &Db) -> SyncStatus {
    let mut status = STATUS
        .lock()
        .map(|guard| guard.clone().unwrap_or_default())
        .unwrap_or_default();
    status.enabled = is_enabled(db);
    status
}

fn record_status(update: impl FnOnce(&mut SyncStatus)) {
    if let Ok(mut guard) = STATUS.lock() {
        update(guard.get_or_insert_with(SyncStatus::default));
    }
}

/// One pass, if sync is on. Emits [`CHANGED_EVENT`] when it changed anything
/// here, so open settings panes reload.
pub fn run_once(app: &AppHandle) {
    let db = app.state::<Db>();
    if !is_enabled(&db) {
        return;
    }
    let secrets = app.state::<Secrets>();
    let Ok(_guard) = RUN_LOCK.lock() else {
        return;
    };
    let store = crate::platform::keychain::store();
    let result = reconcile(&db, &secrets, store.as_ref());
    match result {
        Ok(outcome) => {
            record_status(|status| {
                status.available = Some(true);
                status.last_synced_at = Some(chrono::Utc::now().timestamp_millis());
                status.last_error = None;
            });
            if outcome != Outcome::default() {
                log::info!(
                    "credential sync: applied {}, uploaded {}, deleted here {}, deleted remote {}",
                    outcome.applied,
                    outcome.uploaded,
                    outcome.deleted_here,
                    outcome.deleted_remote
                );
            }
            if outcome.changed_here() {
                let _ = app.emit(CHANGED_EVENT, ());
            }
        }
        Err(error) => {
            let message = error.to_string();
            let unavailable = message.starts_with("KEYCHAIN_UNAVAILABLE")
                || message.starts_with("KEYCHAIN_NOT_ON_PLATFORM");
            if !unavailable {
                log::warn!("credential sync failed: {message}");
            }
            record_status(|status| {
                status.available = Some(!unavailable);
                status.last_error = (!unavailable).then_some(message);
            });
        }
    }
}

/// Start the background worker: a pass at launch, after every [`nudge`], and
/// every [`INTERVAL`].
pub fn spawn(app: AppHandle) {
    let (sender, receiver): (Sender<()>, Receiver<()>) = mpsc::channel();
    if WAKE.set(Mutex::new(sender)).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("credential-sync".into())
        .spawn(move || loop {
            run_once(&app);
            match receiver.recv_timeout(INTERVAL) {
                Ok(()) | Err(RecvTimeoutError::Timeout) => {
                    // Several nudges in a burst (a save that touches profile
                    // and key) make one pass.
                    std::thread::sleep(Duration::from_millis(300));
                    while receiver.try_recv().is_ok() {}
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
        });
}

/// Ask for a pass soon: after a local AI-settings change, or when a window
/// comes to the front (another device may have changed something).
pub fn nudge() {
    if let Some(sender) = WAKE.get().and_then(|sender| sender.lock().ok()) {
        let _ = sender.send(());
    }
}

#[tauri::command]
pub fn ai_config_sync_status(db: tauri::State<'_, Db>) -> SyncStatus {
    status(&db)
}

#[tauri::command]
pub fn ai_config_sync_set_enabled(
    enabled: bool,
    db: tauri::State<'_, Db>,
    secrets: tauri::State<'_, Secrets>,
) -> AppResult<()> {
    db.conn
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![ENABLED_SETTING, if enabled { "true" } else { "false" }],
        )?;
    // Turning it back on later is then a fresh join: the store's version
    // wins where both have one, nothing is deleted, the rest is uploaded.
    let _guard = RUN_LOCK
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?;
    secrets.clear_sync_state(None)?;
    if enabled {
        nudge();
    }
    Ok(())
}

#[tauri::command]
pub fn ai_config_sync_now() {
    nudge();
}

#[cfg(test)]
mod tests;
