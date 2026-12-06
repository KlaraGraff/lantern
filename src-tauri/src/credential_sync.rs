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
use crate::sync::remote::webdav::{WebDavConfig, WebDavStore};

const RECORD_VERSION: u64 = 1;
const PROFILE_PREFIX: &str = "ai.profile.";
const AI_SETTINGS_ID: &str = "ai.settings";
const TTS_ID: &str = "tts.custom";
/// Always present in a store this device has written to. A store holding
/// records but no marker cannot happen; a store with neither was reset
/// (iCloud signed out, keychain wiped), which is told apart from "every
/// record deleted" by this marker still being there.
pub(crate) const META_ID: &str = "sync.meta";
/// Rotated in `lantern.db` and in `secrets.db` together after every pass that
/// changed something. A `lantern.db` put back from a backup carries an older
/// token, which tells the next pass that its last-synced view no longer
/// describes these tables.
const GENERATION_SETTING: &str = "ai_config_sync_generation";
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
    "ai_lookup_profile_id",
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
    /// Whether whoever hosts the store can remove files or put old ones back
    /// (a cloud drive, unlike iCloud Keychain). Then a deletion is written
    /// as a sealed marker instead of removing the record, a record that
    /// vanishes is put back rather than deleted everywhere, and a revision
    /// older than one already seen is refused.
    fn host_can_tamper(&self) -> bool {
        false
    }
}

#[derive(Debug)]
pub enum StoreError {
    /// This build or device cannot use the store at all. Not an error to
    /// retry; the status shows sync as unavailable.
    Unavailable(String),
    /// Try again later without saying anything: the device is locked.
    Transient(String),
    Other(String),
}

impl From<StoreError> for AppError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Unavailable(message)
            | StoreError::Transient(message)
            | StoreError::Other(message) => AppError::Other(message),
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

/// What a store holds for one record.
#[derive(Debug, Clone)]
struct Remote {
    data: Value,
    /// When the change was made, by the clock of the device that made it.
    changed_at: i64,
    device: String,
    /// One more than the highest revision the writer had seen of this
    /// record; 0 from a writer before revisions. Never goes back, so a
    /// record put back from an old copy is recognised.
    rev: i64,
    /// A deletion marker (stores whose host can tamper, see
    /// [`RecordStore::host_can_tamper`]).
    deleted: bool,
}

fn encode(data: &Value, changed_at: i64, device: &str, rev: i64) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "v": RECORD_VERSION,
        "changed_at": changed_at,
        "device": device,
        "rev": rev,
        "data": data,
    }))
    .unwrap_or_default()
}

fn encode_deleted(changed_at: i64, device: &str, rev: i64) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "v": RECORD_VERSION,
        "changed_at": changed_at,
        "device": device,
        "rev": rev,
        "deleted": true,
        "data": null,
    }))
    .unwrap_or_default()
}

/// `None` for anything this version cannot read: a newer record format or
/// a damaged item. Such a record is left alone on both sides.
fn decode(bytes: &[u8]) -> Option<Remote> {
    let envelope: Value = serde_json::from_slice(bytes).ok()?;
    if envelope.get("v")?.as_u64()? != RECORD_VERSION {
        return None;
    }
    let data = envelope.get("data")?;
    let deleted = envelope.get("deleted").and_then(Value::as_bool) == Some(true);
    (data.is_object() || deleted).then(|| Remote {
        data: data.clone(),
        rev: envelope.get("rev").and_then(Value::as_i64).unwrap_or(0),
        deleted,
        changed_at: envelope
            .get("changed_at")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        device: envelope
            .get("device")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

pub(crate) fn is_known_id(id: &str) -> bool {
    id == META_ID || is_singleton(id) || id.starts_with(PROFILE_PREFIX)
}

/// One record per install rather than one per thing the reader created, so
/// two devices that never synced each have their own version of it.
fn is_singleton(id: &str) -> bool {
    id == AI_SETTINGS_ID || id == TTS_ID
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

/// The default DeepSeek row every fresh install seeds and nobody gave a key.
/// It says nothing worth syncing, and two devices would each carry their own
/// copy under a different random id. The model is not compared: the default
/// moves between versions, and a DeepSeek row with no key is useless either way.
fn is_pristine_seed(profile: &Map<String, Value>, credentials: &[Value]) -> bool {
    credentials.is_empty()
        && profile.get("label") == Some(&json!("DeepSeek"))
        && profile.get("provider") == Some(&json!("deepseek"))
        && profile.get("auth_mode") == Some(&json!("api_key"))
        && profile.get("base_url") == Some(&Value::Null)
}

enum LocalProfile {
    Record(Value),
    /// The untouched default; see [`is_pristine_seed`].
    Pristine,
    /// A credential row whose key is not in `secrets.db` (a delete that
    /// stopped halfway, a restored `lantern.db`). Sending the profile without
    /// that credential would delete the key on every other device, so it is
    /// left out of the pass until the reader re-enters or removes the key.
    Incomplete,
}

/// The fields of one credential entry in a profile record. Fixed: see
/// `read_profiles`.
#[cfg(test)]
const CREDENTIAL_FIELDS: &[&str] = &["enabled", "id", "label", "priority", "value"];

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
        let mut incomplete = false;
        for (credential_id, label, enabled, priority, secret_ref) in credential_rows {
            let Some(value) = secrets.get(&secret_ref)? else {
                incomplete = true;
                break;
            };
            // Exactly `CREDENTIAL_FIELDS`: fields inside an entry are not
            // kept for a newer build (`remember_unknown`), so adding one would
            // set two versions rewriting the record every pass.
            credentials.push(json!({
                "id": credential_id,
                "label": label,
                "enabled": enabled,
                "priority": priority,
                "value": value,
            }));
        }
        let profile = if incomplete {
            LocalProfile::Incomplete
        } else if is_pristine_seed(&config, &credentials) {
            LocalProfile::Pristine
        } else {
            let mut data = config;
            data.insert("credentials".to_string(), Value::Array(credentials));
            LocalProfile::Record(Value::Object(data))
        };
        profiles.insert(format!("{PROFILE_PREFIX}{id}"), profile);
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
) -> AppResult<Option<Map<String, Value>>> {
    let mut data = read_settings(db, keys)?;
    if let Some(value) = secrets.get(secret)? {
        data.insert("key".to_string(), Value::String(value));
    }
    Ok((!data.is_empty()).then_some(data))
}

/// Settings that name a profile by id.
/// An empty one is a choice too (list order; follow the discussion model; no
/// background work) and travels as one: it names no profile, so it cannot
/// point at nothing on another device.
const PROFILE_CHOICE_KEYS: &[&str] = &[
    "ai_reading_profile_id",
    "ai_lookup_profile_id",
    "ai_background_profile_id",
];

fn is_empty_choice(value: &Value) -> bool {
    value.as_str().is_some_and(|id| id.trim().is_empty())
}

struct Local {
    records: BTreeMap<String, Value>,
    pristine_profiles: Vec<String>,
    /// Profiles whose key is missing here ([`LocalProfile::Incomplete`]).
    /// Never sent from here; a copy in the store is applied over them.
    incomplete: BTreeSet<String>,
}

fn read_local(db: &Db, secrets: &Secrets) -> AppResult<Local> {
    let mut records = BTreeMap::new();
    let mut pristine_profiles = Vec::new();
    let mut incomplete = BTreeSet::new();
    for (id, profile) in read_profiles(db, secrets)? {
        match profile {
            LocalProfile::Record(data) => {
                records.insert(id, data);
            }
            LocalProfile::Pristine => pristine_profiles.push(id),
            LocalProfile::Incomplete => {
                log::warn!("credential sync: holding back a service whose key is missing here");
                incomplete.insert(id);
            }
        }
    }
    if let Some(mut data) = settings_record(db, secrets, AI_SETTING_KEYS, EMBEDDING_SECRET_REF)? {
        // A choice of a profile that does not travel would point at nothing
        // on the other devices; leave it to each device. One held back here
        // for a missing key still travels from the other devices, so the
        // choice stays, or the two would rewrite it back and forth.
        for key in PROFILE_CHOICE_KEYS {
            let travels = data.get(*key).and_then(Value::as_str).is_some_and(|id| {
                let id = id.trim();
                let record = format!("{PROFILE_PREFIX}{id}");
                id.is_empty() || records.contains_key(&record) || incomplete.contains(&record)
            });
            if !travels {
                data.remove(*key);
            }
        }
        if !data.is_empty() {
            records.insert(AI_SETTINGS_ID.to_string(), Value::Object(data));
        }
    }
    if let Some(data) = settings_record(db, secrets, TTS_SETTING_KEYS, TTS_SECRET)? {
        records.insert(TTS_ID.to_string(), Value::Object(data));
    }
    for (id, unknown) in unknown_fields(secrets)? {
        if let Some(Value::Object(data)) = records.get_mut(&id) {
            // Fields this build knows were applied and dropped from the row
            // by `adopt_now_known`; what is left is still unknown here.
            for (field, value) in unknown {
                data.entry(field).or_insert(value);
            }
        }
    }
    Ok(Local {
        records,
        pristine_profiles,
        incomplete,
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
            // A profile choice another device left to itself (see
            // `read_local`) is not a request to clear this device's.
            None if PROFILE_CHOICE_KEYS.contains(setting) => 0,
            None => tx.execute("DELETE FROM settings WHERE key = ?1", params![setting])?,
        };
    }
    // A background model chosen on another device takes over book summaries
    // here too, as choosing it here does (`set_settings_bulk`); otherwise the
    // old summary model would come back here, and only here, if background
    // work were later switched off.
    let background_chosen = keys.contains(&router::BACKGROUND_PROFILE_KEY)
        && data
            .and_then(|data| data.get(router::BACKGROUND_PROFILE_KEY))
            .and_then(Value::as_str)
            .is_some_and(|id| !id.trim().is_empty());
    if background_chosen {
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            params![router::LEGACY_SUMMARY_PROFILE_KEY],
        )?;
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
                     secret_ref = excluded.secret_ref,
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

/// The fields a record of this kind has in this build. Anything else in a
/// record came from a newer Lantern.
fn known_fields(id: &str) -> Vec<&'static str> {
    let mut known: Vec<&'static str> = if id == AI_SETTINGS_ID {
        AI_SETTING_KEYS.to_vec()
    } else if id == TTS_ID {
        TTS_SETTING_KEYS.to_vec()
    } else {
        let mut columns = PROFILE_COLUMNS.to_vec();
        columns.push("credentials");
        columns
    };
    known.push("key");
    known
}

/// Fields of each record that this build does not know, as last received.
fn unknown_fields(secrets: &Secrets) -> AppResult<Vec<(String, Map<String, Value>)>> {
    let rows: Vec<(String, String)> = bookkeeping(secrets, |conn| {
        conn.prepare("SELECT id, data FROM credential_sync_unknown")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    })?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, data)| match serde_json::from_str(&data) {
            Ok(Value::Object(fields)) => Some((id, fields)),
            _ => None,
        })
        .collect())
}

/// Keeps the fields of a received record that this build does not know, so
/// the record goes back out with them (see `read_local`). Without this, a
/// newer device's record applied here would be read back without them, look
/// like a change made here, and be uploaded; the newer device would put them
/// back, and the two would rewrite the record every pass. Kept in
/// `secrets.db`: an unknown field may hold a credential.
fn remember_unknown(secrets: &Secrets, id: &str, data: Option<&Value>) -> AppResult<()> {
    let known = known_fields(id);
    let unknown: Map<String, Value> = data
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(field, _)| !known.contains(&field.as_str()))
        .map(|(field, value)| (field.clone(), value.clone()))
        .collect();
    bookkeeping(secrets, |conn| {
        if unknown.is_empty() {
            conn.execute(
                "DELETE FROM credential_sync_unknown WHERE id = ?1",
                params![id],
            )
        } else {
            conn.execute(
                "INSERT INTO credential_sync_unknown (id, data) VALUES (?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET data = excluded.data",
                params![id, Value::Object(unknown).to_string()],
            )
        }
    })?;
    Ok(())
}

fn apply(db: &Db, secrets: &Secrets, id: &str, data: Option<&Value>) -> AppResult<()> {
    apply_known(db, secrets, id, data)?;
    remember_unknown(secrets, id, data)
}

fn forget_unknown(secrets: &Secrets, id: &str) -> AppResult<()> {
    bookkeeping(secrets, |conn| {
        conn.execute(
            "DELETE FROM credential_sync_unknown WHERE id = ?1",
            params![id],
        )
    })?;
    Ok(())
}

/// After an upgrade, fields kept as unknown may be ones this build knows.
/// They are the other device's values, which this device never applied:
/// write them into the local record now, so they are not read back as this
/// device's defaults and sent out over the other device's values. A row for
/// a record no longer here is dropped.
fn adopt_now_known(db: &Db, secrets: &Secrets) -> AppResult<()> {
    let rows = unknown_fields(secrets)?;
    if rows.is_empty() {
        return Ok(());
    }
    let profiles = read_profiles(db, secrets)?;
    for (id, fields) in rows {
        let known = known_fields(&id);
        let (now_known, still_unknown): (Map<String, Value>, Map<String, Value>) = fields
            .into_iter()
            .partition(|(field, _)| known.contains(&field.as_str()));
        if now_known.is_empty() {
            continue;
        }
        let base = if id == AI_SETTINGS_ID {
            Some(
                settings_record(db, secrets, AI_SETTING_KEYS, EMBEDDING_SECRET_REF)?
                    .unwrap_or_default(),
            )
        } else if id == TTS_ID {
            Some(settings_record(db, secrets, TTS_SETTING_KEYS, TTS_SECRET)?.unwrap_or_default())
        } else {
            match profiles.get(&id) {
                Some(LocalProfile::Record(Value::Object(data))) => Some(data.clone()),
                // Held back for a missing key, or the untouched seed: wait.
                Some(_) => continue,
                None => None,
            }
        };
        let Some(mut data) = base else {
            forget_unknown(secrets, &id)?;
            continue;
        };
        data.extend(now_known);
        apply_known(db, secrets, &id, Some(&Value::Object(data)))?;
        let rest = Value::Object(still_unknown);
        // Only unknown fields are left, so this keeps exactly those.
        remember_unknown(secrets, &id, Some(&rest))?;
    }
    Ok(())
}

fn apply_known(db: &Db, secrets: &Secrets, id: &str, data: Option<&Value>) -> AppResult<()> {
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
// This device's bookkeeping, in `secrets.db` (it describes this device's
// credentials and must never travel with a library backup)
//
// - `credential_sync_state`: digest of each record as of the last sync, per store
// - `credential_sync_seen`: digest of each local record and when it was first
//   seen in that form — the local side's "changed at"
// - `credential_sync_pending`: a record being written here, so a pass that
//   stopped halfway finishes the write instead of uploading the half
// - `credential_sync_meta`: the generation token
// - `credential_sync_unknown`: fields of a record this build does not know,
//   to send back unchanged

fn bookkeeping<T>(
    secrets: &Secrets,
    work: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>,
) -> AppResult<T> {
    let conn = secrets
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    Ok(work(&conn)?)
}

fn revisions(secrets: &Secrets) -> AppResult<Vec<(String, String, i64)>> {
    bookkeeping(secrets, |conn| {
        conn.prepare("SELECT store, id, rev FROM credential_sync_rev")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect()
    })
}

fn note_revision(secrets: &Secrets, store: &str, id: &str, rev: i64) -> AppResult<()> {
    bookkeeping(secrets, |conn| {
        conn.execute(
            "INSERT INTO credential_sync_rev (store, id, rev) VALUES (?1, ?2, ?3)
             ON CONFLICT(store, id) DO UPDATE SET rev = max(rev, excluded.rev)",
            params![store, id, rev],
        )
    })?;
    Ok(())
}

/// Forget the revisions seen in `store`: its records now come from a new
/// key, so their numbering starts again.
pub(crate) fn forget_revisions(secrets: &Secrets, store: &str) -> AppResult<()> {
    bookkeeping(secrets, |conn| {
        conn.execute(
            "DELETE FROM credential_sync_rev WHERE store = ?1",
            params![store],
        )
    })?;
    Ok(())
}

fn synced_view(secrets: &Secrets, store: &str) -> AppResult<HashMap<String, String>> {
    bookkeeping(secrets, |conn| {
        conn.prepare("SELECT id, digest FROM credential_sync_state WHERE store = ?1")?
            .query_map(params![store], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    })
}

fn set_synced(secrets: &Secrets, store: &str, id: &str, digest: Option<&str>) -> AppResult<()> {
    bookkeeping(secrets, |conn| match digest {
        Some(digest) => conn.execute(
            "INSERT INTO credential_sync_state (store, id, digest) VALUES (?1, ?2, ?3)
             ON CONFLICT(store, id) DO UPDATE SET digest = excluded.digest",
            params![store, id, digest],
        ),
        None => conn.execute(
            "DELETE FROM credential_sync_state WHERE store = ?1 AND id = ?2",
            params![store, id],
        ),
    })?;
    Ok(())
}

/// `None` forgets every store's view.
pub(crate) fn forget_synced(secrets: &Secrets, store: Option<&str>) -> AppResult<()> {
    bookkeeping(secrets, |conn| {
        conn.execute(
            "DELETE FROM credential_sync_state WHERE ?1 IS NULL OR store = ?1",
            params![store],
        )?;
        conn.execute(
            "DELETE FROM credential_sync_pending WHERE ?1 IS NULL OR store = ?1",
            params![store],
        )
    })?;
    Ok(())
}

fn pending(secrets: &Secrets, store: &str) -> AppResult<BTreeSet<String>> {
    bookkeeping(secrets, |conn| {
        conn.prepare("SELECT id FROM credential_sync_pending WHERE store = ?1")?
            .query_map(params![store], |row| row.get(0))?
            .collect()
    })
}

fn set_pending(secrets: &Secrets, store: &str, id: &str, on: bool) -> AppResult<()> {
    bookkeeping(secrets, |conn| {
        if on {
            conn.execute(
                "INSERT OR IGNORE INTO credential_sync_pending (store, id) VALUES (?1, ?2)",
                params![store, id],
            )
        } else {
            conn.execute(
                "DELETE FROM credential_sync_pending WHERE store = ?1 AND id = ?2",
                params![store, id],
            )
        }
    })?;
    Ok(())
}

/// Records which local records changed since the last pass, and when.
/// Returns each local record's "changed at". A record first seen right after
/// the bookkeeping was reset (a restored `lantern.db`) gets 0: its age is
/// unknown, so any dated version elsewhere is newer.
fn track_seen(
    secrets: &Secrets,
    records: &BTreeMap<String, Value>,
    now: i64,
    age_unknown: bool,
) -> AppResult<HashMap<String, i64>> {
    let seen: HashMap<String, (String, i64)> = bookkeeping(secrets, |conn| {
        conn.prepare("SELECT id, digest, seen_at FROM credential_sync_seen")?
            .query_map([], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
            .collect()
    })?;
    let mut changed_at = HashMap::new();
    for (id, data) in records {
        let current = digest(data);
        let at = match seen.get(id) {
            Some((known, at)) if *known == current => *at,
            Some(_) => now,
            None if age_unknown => 0,
            None => now,
        };
        if seen.get(id).map(|(known, _)| known) != Some(&current) {
            note_seen(secrets, id, Some((&current, at)))?;
        }
        changed_at.insert(id.clone(), at);
    }
    for id in seen.keys().filter(|id| !records.contains_key(*id)) {
        note_seen(secrets, id, None)?;
    }
    Ok(changed_at)
}

fn note_seen(secrets: &Secrets, id: &str, seen: Option<(&str, i64)>) -> AppResult<()> {
    bookkeeping(secrets, |conn| match seen {
        Some((digest, at)) => conn.execute(
            "INSERT INTO credential_sync_seen (id, digest, seen_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET digest = excluded.digest, seen_at = excluded.seen_at",
            params![id, digest, at],
        ),
        None => conn.execute(
            "DELETE FROM credential_sync_seen WHERE id = ?1",
            params![id],
        ),
    })?;
    Ok(())
}

fn library_generation(db: &Db) -> AppResult<Option<String>> {
    Ok(db
        .reader()
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![GENERATION_SETTING],
            |row| row.get(0),
        )
        .optional()?)
}

fn secrets_generation(secrets: &Secrets) -> AppResult<Option<String>> {
    bookkeeping(secrets, |conn| {
        conn.query_row(
            "SELECT value FROM credential_sync_meta WHERE key = 'generation'",
            [],
            |row| row.get(0),
        )
        .optional()
    })
}

fn rotate_generation(db: &Db, secrets: &Secrets) -> AppResult<()> {
    let token = uuid::Uuid::new_v4().to_string();
    bookkeeping(secrets, |conn| {
        conn.execute(
            "INSERT INTO credential_sync_meta (key, value) VALUES ('generation', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![token],
        )
    })?;
    db.conn
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![GENERATION_SETTING, token],
        )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Reconcile

#[derive(Debug)]
enum Step {
    MarkSynced(String),
    Upload,
    ApplyHere,
    /// Both sides had their own version and no common past: the union of
    /// fields, the newer side winning where both have one.
    Merge(Value),
    DeleteHere,
    DeleteRemote,
    Forget,
}

/// The decision table of `docs/impls/credential-sync.md`. Pure, so the table
/// can be tested row by row. `local` carries this device's "changed at".
fn decide(
    id: &str,
    local: Option<(&Value, i64)>,
    remote: Option<&Remote>,
    synced: Option<&str>,
    device: &str,
) -> Step {
    let local_digest = local.map(|(data, _)| digest(data));
    let remote_digest = remote.map(|remote| digest(&remote.data));
    match (local, remote) {
        (None, None) => Step::Forget,
        (Some(_), None) => {
            if synced.is_some() && synced == local_digest.as_deref() {
                Step::DeleteHere
            } else {
                Step::Upload
            }
        }
        (None, Some(_)) => {
            if synced.is_some() && synced == remote_digest.as_deref() {
                Step::DeleteRemote
            } else {
                Step::ApplyHere
            }
        }
        (Some((local, local_at)), Some(remote)) => {
            let local_digest = local_digest.unwrap_or_default();
            let remote_digest = remote_digest.unwrap_or_default();
            let local_is_newer = (local_at, device) > (remote.changed_at, remote.device.as_str());
            if local_digest == remote_digest {
                Step::MarkSynced(local_digest)
            } else if synced == Some(local_digest.as_str()) {
                Step::ApplyHere
            } else if synced == Some(remote_digest.as_str()) {
                Step::Upload
            } else if synced.is_none() && is_singleton(id) {
                let (older, newer) = if local_is_newer {
                    (&remote.data, local)
                } else {
                    (local, &remote.data)
                };
                let mut merged = older.as_object().cloned().unwrap_or_default();
                for (key, value) in newer.as_object().into_iter().flatten() {
                    // Two devices meeting for the first time: an empty choice
                    // on one is most likely a default nobody made, so it does
                    // not wipe a model the other one chose. Once they have
                    // synced, emptying a choice travels like any other change.
                    let keeps_older = PROFILE_CHOICE_KEYS.contains(&key.as_str())
                        && is_empty_choice(value)
                        && merged.get(key).is_some_and(|older| !is_empty_choice(older));
                    if !keeps_older {
                        merged.insert(key.clone(), value.clone());
                    }
                }
                Step::Merge(Value::Object(merged))
            } else if local_is_newer {
                Step::Upload
            } else {
                Step::ApplyHere
            }
        }
    }
}

fn note_local_changes(db: &Db, secrets: &Secrets) -> AppResult<()> {
    if library_generation(db)? != secrets_generation(secrets)? {
        return Ok(()); // The next enabled pass resets and dates everything.
    }
    let local = read_local(db, secrets)?;
    track_seen(
        secrets,
        &local.records,
        chrono::Utc::now().timestamp_millis(),
        false,
    )?;
    Ok(())
}

/// One record's current local form, read again just before it is
/// overwritten, so a save made while this pass ran is not lost under it.
fn local_digest_now(db: &Db, secrets: &Secrets, id: &str) -> AppResult<Option<String>> {
    Ok(read_local(db, secrets)?.records.get(id).map(digest))
}

pub fn reconcile(
    db: &Db,
    secrets: &Secrets,
    store: &dyn RecordStore,
    device: &str,
) -> AppResult<Outcome> {
    let store_name = store.name();
    let now = chrono::Utc::now().timestamp_millis();

    // A different generation means `lantern.db` was replaced (restore,
    // import) since the last pass: the bookkeeping describes other tables.
    // Start over as a device joining, which never deletes.
    let restored = library_generation(db)? != secrets_generation(secrets)?;
    if restored {
        forget_synced(secrets, None)?;
        bookkeeping(secrets, |conn| {
            conn.execute("DELETE FROM credential_sync_seen", [])
        })?;
    }
    adopt_now_known(db, secrets)?;
    let local = read_local(db, secrets)?;
    // Before the store is asked anything, so an edit made while offline
    // keeps the time it was made.
    let local_at = track_seen(secrets, &local.records, now, restored)?;
    if restored {
        rotate_generation(db, secrets)?;
    }

    let tamper = store.host_can_tamper();
    let mut seen_rev: HashMap<String, i64> = HashMap::new();
    let mut highest_rev: HashMap<String, i64> = HashMap::new();
    for (name, id, rev) in revisions(secrets)? {
        if name == store_name {
            seen_rev.insert(id.clone(), rev);
        }
        let highest = highest_rev.entry(id).or_insert(0);
        *highest = (*highest).max(rev);
    }

    let mut remote = BTreeMap::new();
    // Records in the store this pass cannot read: left alone both ways.
    let mut held = BTreeSet::new();
    // Deletion markers, and records older than a revision already seen here
    // (a copy put back on the drive): neither is applied.
    let mut deleted = BTreeSet::new();
    let mut stale = BTreeSet::new();
    let mut has_meta = false;
    for (id, bytes) in store.list()? {
        if id == META_ID {
            has_meta = true;
            continue;
        }
        match decode(&bytes).filter(|_| is_known_id(&id)) {
            Some(record) => {
                let highest = highest_rev.entry(id.clone()).or_insert(0);
                *highest = (*highest).max(record.rev);
                if tamper && record.rev > seen_rev.get(&id).copied().unwrap_or(0) {
                    // Every revision read counts, applied or not: one put
                    // back later is older than this.
                    note_revision(secrets, store_name, &id, record.rev)?;
                }
                if tamper && record.rev < seen_rev.get(&id).copied().unwrap_or(0) {
                    log::warn!(
                        "credential sync: an older copy of a record was put back; replacing it"
                    );
                    stale.insert(id);
                } else if record.deleted {
                    deleted.insert(id);
                } else {
                    remote.insert(id, record);
                }
            }
            None => {
                held.insert(id);
            }
        }
    }
    let mut synced = synced_view(secrets, store_name)?;
    // No marker: the store was reset since we last wrote to it. Join it
    // afresh: upload what is here rather than delete it.
    if !has_meta && !synced.is_empty() {
        log::warn!("credential sync: store was reset; re-uploading");
        forget_synced(secrets, Some(store_name))?;
        synced.clear();
    }
    let unfinished = pending(secrets, store_name)?;

    let ids: BTreeSet<String> = local
        .records
        .keys()
        .chain(remote.keys())
        .chain(synced.keys())
        .chain(unfinished.iter())
        .chain(stale.iter())
        .filter(|id| !held.contains(*id))
        // A profile missing its key here waits for a copy from the store.
        .filter(|id| !local.incomplete.contains(*id) || remote.contains_key(*id))
        .cloned()
        .collect();
    // The revision a write here carries: past every one seen of the record
    // in any store, so it is never taken for an older copy.
    let next_rev = |id: &str| highest_rev.get(id).copied().unwrap_or(0) + 1;
    let mut outcome = Outcome::default();
    let mut applied_profile = false;
    for id in ids {
        let here = local.records.get(&id);
        let there = remote.get(&id);
        let vanished = tamper
            && there.is_none()
            && !deleted.contains(&id)
            && !stale.contains(&id)
            && synced.contains_key(&id);
        let step = if local.incomplete.contains(&id) {
            // Never sent from here (it would delete the key everywhere); the
            // store's copy, key included, repairs it.
            Step::ApplyHere
        } else if stale.contains(&id) || vanished {
            // Not a change anyone made: put back what this device has, or the
            // deletion it knows of.
            match here {
                Some(_) => Step::Upload,
                None if synced.contains_key(&id) || stale.contains(&id) => Step::DeleteRemote,
                None => Step::Forget,
            }
        } else if unfinished.contains(&id) {
            // A write here stopped halfway: finish it rather than mistake the
            // half for a local edit.
            match (here, there) {
                (_, Some(_)) => Step::ApplyHere,
                (Some(_), None) => Step::DeleteHere,
                (None, None) => Step::Forget,
            }
        } else {
            decide(
                &id,
                here.map(|data| (data, local_at.get(&id).copied().unwrap_or(now))),
                there,
                synced.get(&id).map(String::as_str),
                device,
            )
        };
        let snapshot = here.map(digest);
        let changed_meanwhile =
            || -> AppResult<bool> { Ok(local_digest_now(db, secrets, &id)? != snapshot) };
        match step {
            Step::Forget => {
                forget_unknown(secrets, &id)?;
                set_synced(secrets, store_name, &id, None)?;
                set_pending(secrets, store_name, &id, false)?;
            }
            Step::MarkSynced(digest) => {
                set_synced(secrets, store_name, &id, Some(&digest))?;
                if let Some(remote) = there {
                    note_revision(secrets, store_name, &id, remote.rev)?;
                }
            }
            Step::Upload => {
                let data = here.cloned().unwrap_or(Value::Null);
                let at = local_at.get(&id).copied().unwrap_or(now);
                let rev = next_rev(&id);
                store.put(&id, &encode(&data, at, device, rev))?;
                set_synced(secrets, store_name, &id, Some(&digest(&data)))?;
                note_revision(secrets, store_name, &id, rev)?;
                outcome.uploaded += 1;
            }
            Step::ApplyHere | Step::Merge(_) if changed_meanwhile()? => continue,
            Step::DeleteHere if changed_meanwhile()? => continue,
            Step::ApplyHere => {
                let Some(remote) = there else { continue };
                set_pending(secrets, store_name, &id, true)?;
                apply(db, secrets, &id, Some(&remote.data))?;
                let written = digest(&remote.data);
                set_synced(secrets, store_name, &id, Some(&written))?;
                note_revision(secrets, store_name, &id, remote.rev)?;
                // What was just written is the other device's change, not a
                // local one: it keeps that device's time.
                note_seen(secrets, &id, Some((&written, remote.changed_at)))?;
                set_pending(secrets, store_name, &id, false)?;
                applied_profile |= id.starts_with(PROFILE_PREFIX);
                outcome.applied += 1;
            }
            Step::Merge(merged) => {
                set_pending(secrets, store_name, &id, true)?;
                apply(db, secrets, &id, Some(&merged))?;
                let at = there
                    .map_or(now, |remote| remote.changed_at)
                    .max(local_at.get(&id).copied().unwrap_or(0));
                let rev = next_rev(&id);
                store.put(&id, &encode(&merged, at, device, rev))?;
                let written = digest(&merged);
                set_synced(secrets, store_name, &id, Some(&written))?;
                note_revision(secrets, store_name, &id, rev)?;
                note_seen(secrets, &id, Some((&written, at)))?;
                set_pending(secrets, store_name, &id, false)?;
                outcome.applied += 1;
                outcome.uploaded += 1;
            }
            Step::DeleteHere => {
                set_pending(secrets, store_name, &id, true)?;
                apply(db, secrets, &id, None)?;
                set_synced(secrets, store_name, &id, None)?;
                note_seen(secrets, &id, None)?;
                set_pending(secrets, store_name, &id, false)?;
                outcome.deleted_here += 1;
            }
            Step::DeleteRemote => {
                if tamper {
                    // A sealed marker: a file that simply vanishes is not
                    // taken for a deletion (see `vanished`).
                    let rev = next_rev(&id);
                    store.put(&id, &encode_deleted(now, device, rev))?;
                    note_revision(secrets, store_name, &id, rev)?;
                } else {
                    store.delete(&id)?;
                }
                set_synced(secrets, store_name, &id, None)?;
                // Deleted here: a record made again under the same id (the
                // settings records always are) starts without the old fields.
                forget_unknown(secrets, &id)?;
                outcome.deleted_remote += 1;
            }
        }
    }
    if !has_meta {
        store.put(META_ID, &encode(&json!({}), now, device, 0))?;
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
    if outcome != Outcome::default() {
        rotate_generation(db, secrets)?;
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// Running it

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub enabled: bool,
    /// iCloud Keychain. `None` until the first attempt; `false` when this
    /// build cannot use it (no entitlement, or not an Apple platform).
    pub available: Option<bool>,
    pub last_synced_at: Option<i64>,
    pub last_error: Option<String>,
    /// The cloud drive, when this device syncs through one: `"ready"`,
    /// `"needsPairing"` (enter the code from another device) or `"error"`.
    /// `None` when the drive is off here.
    pub drive: Option<&'static str>,
    pub drive_synced_at: Option<i64>,
    pub drive_error: Option<String>,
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

fn log_outcome(store: &str, outcome: &Outcome) {
    if *outcome != Outcome::default() {
        log::info!(
            "credential sync ({store}): applied {}, uploaded {}, deleted here {}, deleted remote {}",
            outcome.applied,
            outcome.uploaded,
            outcome.deleted_here,
            outcome.deleted_remote
        );
    }
}

type Drive = drive::DriveRecords<WebDavStore, tokio::runtime::Handle>;

/// The drive store the worker keeps between passes, with what it was made
/// from, so its cache lasts until the account changes.
static DRIVE: Mutex<Option<(String, Drive)>> = Mutex::new(None);

/// Run `work` on the drive store, when this device syncs through one
/// (`commands::remote_sync::drive_mode`) and its password is stored. The
/// store is kept for the next call; `None` when the drive is off here.
fn with_drive_store<T>(app: &AppHandle, work: impl FnOnce(&mut Drive) -> T) -> Option<T> {
    let (made_from, fresh) = drive_store(app)?;
    let mut kept = DRIVE.lock().ok()?;
    if kept.as_ref().map(|(from, _)| from) != Some(&made_from) {
        *kept = Some((made_from, fresh));
    }
    kept.as_mut().map(|(_, store)| work(store))
}

/// A new drive store, and a fingerprint of the account it uses.
fn drive_store(app: &AppHandle) -> Option<(String, Drive)> {
    use crate::commands::remote_sync::{drive_mode, read_account, PASSWORD_KEY};
    let local_dir = &app.state::<crate::LocalDir>().0;
    drive_mode(local_dir)?;
    let account = read_account(local_dir)?;
    let password = app.state::<Secrets>().get(PASSWORD_KEY).ok()??;
    let device = &app
        .state::<crate::sync::device::DeviceIdentity>()
        .device_uuid;
    let mut config = WebDavConfig::new(&account.server_url, &account.username, &password);
    config.temp_tag = device.clone();
    config.move_overwrite_refused |= account.move_overwrite_refused;
    let made_from = {
        let mut hasher = Sha256::new();
        for part in [&account.server_url, &account.username, &password, device] {
            hasher.update(part.as_bytes());
            hasher.update([0]);
        }
        format!("{:x}", hasher.finalize())
    };
    let store = WebDavStore::new(config).ok()?;
    Some((
        made_from,
        drive::DriveRecords::new(store, tauri::async_runtime::handle().inner().clone()),
    ))
}

/// One pass, if sync is on: iCloud Keychain on Apple devices, and the cloud
/// drive when this device syncs through one (`with_drive`: the drive is
/// asked less often, see [`spawn`]). Emits [`CHANGED_EVENT`] when it changed
/// anything here, so open settings panes reload.
pub fn run_once(app: &AppHandle, with_drive: bool) {
    let db = app.state::<Db>();
    let secrets = app.state::<Secrets>();
    if !is_enabled(&db) {
        // Keep noting when local edits happen, so switching sync back on
        // later can tell a newer key here from an older one there.
        if let Err(error) = note_local_changes(&db, &secrets) {
            log::warn!("credential sync: could not note local changes: {error}");
        }
        return;
    }
    let device = app.state::<crate::sync::device::DeviceIdentity>();
    let Ok(_guard) = RUN_LOCK.lock() else {
        return;
    };
    let mut changed_here = false;

    if crate::platform::keychain::on_this_platform() {
        let store = crate::platform::keychain::store();
        match reconcile(&db, &secrets, store.as_ref(), &device.device_uuid) {
            Ok(outcome) => {
                record_status(|status| {
                    status.available = Some(true);
                    status.last_synced_at = Some(chrono::Utc::now().timestamp_millis());
                    status.last_error = None;
                });
                log_outcome("keychain", &outcome);
                changed_here |= outcome.changed_here();
            }
            Err(error) => {
                let message = error.to_string();
                // A locked device: the next pass after unlock will do.
                if !message.starts_with("KEYCHAIN_LOCKED") {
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
    } else {
        record_status(|status| status.available = Some(false));
    }

    if with_drive {
        let result = with_drive_store(app, |store| {
            store.prepare(&secrets).and_then(|state| match state {
                drive::KeyState::NeedsPairing => Ok(None),
                drive::KeyState::Ready => reconcile(&db, &secrets, &*store, &device.device_uuid)
                    .map(Some)
                    .map_err(|e| StoreError::Other(e.to_string())),
            })
        });
        match result {
            None => record_status(|status| {
                status.drive = None;
                status.drive_error = None;
            }),
            Some(result) => {
                match result {
                    Ok(None) => record_status(|status| {
                        status.drive = Some("needsPairing");
                        status.drive_error = None;
                    }),
                    Ok(Some(outcome)) => {
                        record_status(|status| {
                            status.drive = Some("ready");
                            status.drive_synced_at = Some(chrono::Utc::now().timestamp_millis());
                            status.drive_error = None;
                        });
                        log_outcome("drive", &outcome);
                        changed_here |= outcome.changed_here();
                    }
                    // Offline or throttled: keep the last state, retry later.
                    Err(StoreError::Transient(_)) => {}
                    Err(StoreError::Unavailable(message) | StoreError::Other(message)) => {
                        log::warn!("credential sync (drive) failed: {message}");
                        record_status(|status| {
                            status.drive = Some("error");
                            status.drive_error = Some(message);
                        });
                    }
                }
            }
        }
    }

    if changed_here {
        let _ = app.emit(CHANGED_EVENT, ());
    }
}

/// The drive is asked on every nudge and on every [`DRIVE_EVERY`]th timed
/// pass, so a free 坚果云 account's request allowance goes to the library.
const DRIVE_EVERY: u32 = 5;

/// Start the background worker: a pass at launch, after every [`nudge`], and
/// every [`INTERVAL`].
pub fn spawn(app: AppHandle) {
    let (sender, receiver): (Sender<()>, Receiver<()>) = mpsc::channel();
    if WAKE.set(Mutex::new(sender)).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("credential-sync".into())
        .spawn(move || {
            let mut ticks = 0u32;
            let mut with_drive = true;
            loop {
                run_once(&app, with_drive);
                match receiver.recv_timeout(INTERVAL) {
                    Ok(()) => {
                        // Several nudges in a burst (a save that touches
                        // profile and key) make one pass.
                        std::thread::sleep(Duration::from_millis(300));
                        while receiver.try_recv().is_ok() {}
                        with_drive = true;
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        ticks = ticks.wrapping_add(1);
                        with_drive = ticks.is_multiple_of(DRIVE_EVERY);
                    }
                    Err(RecvTimeoutError::Disconnected) => return,
                }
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
    // Turning it back on later is then a fresh join: nothing is deleted,
    // and where both sides have a version the later edit wins.
    let _guard = RUN_LOCK
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?;
    forget_synced(&secrets, None)?;
    if enabled {
        nudge();
    }
    Ok(())
}

#[tauri::command]
pub fn ai_config_sync_now() {
    nudge();
}

/// The pairing code for another device: this device's drive sync key. Shown
/// only when the reader asks for it; never logged.
#[tauri::command]
pub fn ai_config_sync_pairing_code(secrets: tauri::State<'_, Secrets>) -> AppResult<String> {
    let key =
        drive::stored_key(&secrets)?.ok_or_else(|| AppError::Other("DRIVE_NOT_PAIRED".into()))?;
    Ok(drive::pairing_code(&key))
}

/// Pairing: keep another device's drive key in place of this device's own,
/// and join the drive afresh.
pub(crate) fn take_drive_key(secrets: &Secrets, key: &drive::SyncKey) -> AppResult<()> {
    drive::store_key(secrets, Some(key))?;
    forget_synced(secrets, Some("drive"))?;
    forget_revisions(secrets, "drive")?;
    Ok(())
}

/// Take the sync key from another device's pairing code. Checked against
/// the key the drive's records use, so a mistyped code is refused here.
#[tauri::command]
pub async fn ai_config_sync_pair(app: AppHandle, code: String) -> AppResult<()> {
    let key = drive::parse_pairing_code(&code)
        .ok_or_else(|| AppError::Other("PAIRING_CODE_INVALID".into()))?;
    tauri::async_runtime::spawn_blocking(move || -> AppResult<()> {
        let matches = with_drive_store(&app, |store| store.matches(&key))
            .ok_or_else(|| AppError::Other("DRIVE_OFF".into()))??;
        if !matches {
            return Err(AppError::Other("PAIRING_CODE_WRONG".into()));
        }
        let _guard = RUN_LOCK
            .lock()
            .map_err(|e| AppError::Other(e.to_string()))?;
        // A fresh join with the drive: nothing here is deleted.
        take_drive_key(&app.state::<Secrets>(), &key)
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))??;
    nudge();
    Ok(())
}

/// Start the drive's AI sync over with a new key: for when every device that
/// had the code is gone, or one was given away. The old pairing code then
/// opens nothing; the other devices ask to pair again, and nothing on them
/// is deleted. This device's services and keys go up under the new key.
#[tauri::command]
pub async fn ai_config_sync_start_over(app: AppHandle) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || -> AppResult<()> {
        let _guard = RUN_LOCK
            .lock()
            .map_err(|e| AppError::Other(e.to_string()))?;
        let secrets = app.state::<Secrets>();
        with_drive_store(&app, |store| store.start_over(&secrets))
            .ok_or_else(|| AppError::Other("DRIVE_OFF".into()))??;
        forget_synced(&secrets, Some("drive"))?;
        forget_revisions(&secrets, "drive")?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))??;
    nudge();
    Ok(())
}

pub mod drive;

#[cfg(test)]
mod tests;
