//! The cloud drive (WebDAV) as a record store for AI-service sync, end to end
//! encrypted (`docs/impls/credential-sync.md`, "WebDAV store").
//!
//! Layout under the drive's `Lantern/` folder, outside every folder the
//! library transfer mirrors (`sync::remote::paths::SYNC_DIRS`), so none of it
//! ever reaches the local or iCloud sync folder:
//!
//! - `credentials/key.json` — `{"v":1,"key_id":…}`: which sync key the records
//!   are sealed with. The id is a hash of the key, not the key.
//! - `credentials/<record id>.bin` — `1 ‖ nonce(12) ‖ AES-256-GCM(record)`,
//!   with the record id as associated data, so a file renamed on the drive
//!   does not open as another record.
//!
//! The sync key is 32 random bytes made on the first device that turns this
//! on. It lives only in each device's `secrets.db` ([`KEY_SECRET`]) and goes
//! to another device as the pairing code ([`pairing_code`]), which the reader
//! copies across themselves. The drive, its operator and anyone who reads the
//! drive see only ciphertext and the key id.

use std::collections::HashMap;
use std::sync::Mutex;

use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{is_known_id, RecordStore, StoreError, META_ID};
use crate::secrets::Secrets;
use crate::sync::remote::store::{ChunkSink, Expect, RemoteError, RemoteStore, UploadBody};

/// Where this device keeps the sync key, hex-encoded.
pub const KEY_SECRET: &str = "credential_sync.drive_key";
/// Written by an earlier build of this change; removed whenever the key is
/// stored. A replaced key must open nothing (see [`store_key`]).
const RETIRED_PREVIOUS_KEY_SECRET: &str = "credential_sync.drive_key_previous";
pub const DIR: &str = "credentials";
const KEY_FILE: &str = "credentials/key.json";
const SEALED_VERSION: u8 = 1;
/// A record is a few kilobytes; anything near this is not one of ours.
const MAX_RECORD_BYTES: u64 = 256 * 1024;

pub type SyncKey = [u8; 32];

// ---------------------------------------------------------------------------
// The key

pub fn new_key() -> Result<SyncKey, StoreError> {
    let mut key = [0u8; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| StoreError::Other("DRIVE_KEY_RANDOM".into()))?;
    Ok(key)
}

/// A hash of the key that names it on the drive. Says nothing about the key.
pub fn key_id(key: &SyncKey) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"lantern credential sync key id v1\0");
    hasher.update(key);
    hex(&hasher.finalize()[..8])
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(text: &str) -> Option<SyncKey> {
    if text.len() != 64 {
        return None;
    }
    let mut key = [0u8; 32];
    for (index, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(index * 2..index * 2 + 2)?, 16).ok()?;
    }
    Some(key)
}

fn read_key(secrets: &Secrets, name: &str) -> Result<Option<SyncKey>, StoreError> {
    let text = secrets
        .get(name)
        .map_err(|e| StoreError::Other(e.to_string()))?;
    Ok(text.as_deref().and_then(unhex))
}

pub fn stored_key(secrets: &Secrets) -> Result<Option<SyncKey>, StoreError> {
    read_key(secrets, KEY_SECRET)
}

/// Keep `key` as this device's sync key (pairing, start over), and forget
/// the one before. A replaced key is never used again, not even to read:
/// "start over" promises the old pairing code opens nothing. What this
/// device sealed under its old key (two devices that started at once) is
/// not lost either way: such files count as absent, and this device's own
/// copies go up again under the new key.
pub fn store_key(secrets: &Secrets, key: Option<&SyncKey>) -> Result<(), StoreError> {
    let text = key.map(|key| hex(key));
    secrets
        .set_many(&[
            (KEY_SECRET, text.as_deref()),
            (RETIRED_PREVIOUS_KEY_SECRET, None),
        ])
        .map_err(|e| StoreError::Other(e.to_string()))
}

/// The key as the reader copies it to another device: base32, in groups of
/// four, e.g. `ABCD-EFGH-…` (52 letters and digits).
pub fn pairing_code(key: &SyncKey) -> String {
    let text = data_encoding::BASE32_NOPAD.encode(key);
    text.as_bytes()
        .chunks(4)
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect::<Vec<_>>()
        .join("-")
}

/// Reads a pairing code back, forgiving case, spaces, dashes and the digits
/// people type for look-alike letters.
pub fn parse_pairing_code(code: &str) -> Option<SyncKey> {
    let cleaned: String = code
        .chars()
        // Full-width letters and digits, as a Chinese input method types
        // them in full-width mode.
        .map(|c| match c as u32 {
            0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_uppercase() {
            '0' => 'O',
            '1' => 'I',
            '8' => 'B',
            other => other,
        })
        .collect();
    let bytes = data_encoding::BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .ok()?;
    bytes.try_into().ok()
}

// ---------------------------------------------------------------------------
// Sealing

fn aad(id: &str) -> Vec<u8> {
    format!("lantern credential record v1\0{id}").into_bytes()
}

pub fn seal(key: &SyncKey, id: &str, plain: &[u8]) -> Result<Vec<u8>, StoreError> {
    let fail = || StoreError::Other("DRIVE_SEAL_FAILED".into());
    let sealing = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).map_err(|_| fail())?);
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new().fill(&mut nonce).map_err(|_| fail())?;
    let mut body = plain.to_vec();
    sealing
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(aad(id)),
            &mut body,
        )
        .map_err(|_| fail())?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + body.len());
    out.push(SEALED_VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&body);
    Ok(out)
}

/// `None` for anything not sealed under this key for this id.
pub fn open(key: &SyncKey, id: &str, sealed: &[u8]) -> Option<Vec<u8>> {
    let (&version, rest) = sealed.split_first()?;
    if version != SEALED_VERSION || rest.len() < NONCE_LEN {
        return None;
    }
    let (nonce, body) = rest.split_at(NONCE_LEN);
    let opening = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).ok()?);
    let mut body = body.to_vec();
    let plain = opening
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).ok()?,
            Aad::from(aad(id)),
            &mut body,
        )
        .ok()?;
    Some(plain.to_vec())
}

// ---------------------------------------------------------------------------
// The store

/// Runs the drive's async calls from the sync worker's own thread.
pub trait Blocker: Send + Sync {
    fn block_on<F: std::future::Future>(&self, future: F) -> F::Output;
}

impl Blocker for tokio::runtime::Handle {
    fn block_on<F: std::future::Future>(&self, future: F) -> F::Output {
        tokio::runtime::Handle::block_on(self, future)
    }
}

struct Buffer(Vec<u8>);

impl ChunkSink for Buffer {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.0.extend_from_slice(chunk);
        Ok(())
    }
    fn restart(&mut self) -> std::io::Result<()> {
        self.0.clear();
        Ok(())
    }
}

fn drive_error(error: RemoteError) -> StoreError {
    let code = format!("DRIVE_{}", error.code().to_uppercase());
    if error.is_transient() {
        StoreError::Transient(code)
    } else {
        StoreError::Other(code)
    }
}

/// What the drive says about the sync key, before any record is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyState {
    /// This device holds the key the drive's records use.
    Ready,
    /// The drive's records use a key this device does not have: the reader
    /// enters the pairing code from a device that does.
    NeedsPairing,
}

/// An etag and what the file opened to (`None`: this key does not open it).
type Cached = (String, Option<Vec<u8>>);

/// Kept by the sync worker across passes (`credential_sync::run_once`), so
/// the cache below lasts.
pub struct DriveRecords<S, B> {
    store: S,
    blocker: B,
    key: Option<SyncKey>,
    /// Record id → (etag on the drive, opened record or `None` when this key
    /// does not open it), so a pass downloads only what changed since the
    /// last one. A server without etags is not cached. Only good for the key
    /// it was filled with ([`Self::cache_key`]).
    cache: Mutex<HashMap<String, Cached>>,
    cache_key: Option<SyncKey>,
    dir_ready: std::sync::atomic::AtomicBool,
}

impl<S: RemoteStore, B: Blocker> DriveRecords<S, B> {
    pub fn new(store: S, blocker: B) -> Self {
        DriveRecords {
            store,
            blocker,
            key: None,
            cache: Mutex::new(HashMap::new()),
            cache_key: None,
            dir_ready: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn get_small(&self, path: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let mut sink = Buffer(Vec::new());
        match self
            .blocker
            .block_on(self.store.get(path, 0, None, MAX_RECORD_BYTES, &mut sink))
        {
            Ok(_) => Ok(Some(sink.0)),
            Err(RemoteError::NotFound) => Ok(None),
            Err(error) => Err(drive_error(error)),
        }
    }

    fn ensure_dir(&self) -> Result<(), StoreError> {
        use std::sync::atomic::Ordering;
        if self.dir_ready.load(Ordering::Relaxed) {
            return Ok(());
        }
        // `Lantern/` itself first: a drive signed in to but never synced yet
        // may not have it.
        self.blocker
            .block_on(async {
                self.store.ensure_dir("").await?;
                self.store.ensure_dir(DIR).await
            })
            .map_err(drive_error)?;
        self.dir_ready.store(true, Ordering::Relaxed);
        Ok(())
    }

    fn remote_key_id(&self) -> Result<Option<String>, StoreError> {
        Ok(self
            .get_small(KEY_FILE)?
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| value.get("key_id")?.as_str().map(str::to_string)))
    }

    fn write_key_file(&self, key: &SyncKey) -> Result<(), StoreError> {
        let body = serde_json::to_vec(&json!({"v": 1, "key_id": key_id(key)}))
            .map_err(|e| StoreError::Other(e.to_string()))?;
        self.ensure_dir()?;
        self.blocker
            .block_on(
                self.store
                    .put(KEY_FILE, UploadBody::Bytes(body), Expect::Absent),
            )
            .map(|_| ())
            .or_else(|error| match error {
                // Another device wrote one first; the re-read below decides.
                RemoteError::Precondition(_) => Ok(()),
                error => Err(drive_error(error)),
            })
    }

    /// Settle which key this device uses. Makes the key on the first device
    /// (no key here, none on the drive); a device whose key does not match
    /// the drive's waits for pairing and touches no record.
    pub fn prepare(&mut self, secrets: &Secrets) -> Result<KeyState, StoreError> {
        self.key = None;
        let remote = self.remote_key_id()?;
        let local = stored_key(secrets)?;
        let key = match (local, remote) {
            (Some(key), Some(id)) if key_id(&key) == id => key,
            (_, Some(_)) => return Ok(KeyState::NeedsPairing),
            (local, None) => {
                // No key named on the drive: the first device, or the drive
                // was emptied. Name this device's key (a new one if it has
                // none), then read back which key the file names: two devices
                // starting at once both write, and 坚果云 ignores "only if
                // absent", so the one whose key is not named pairs instead.
                let key = match local {
                    Some(key) => key,
                    None => new_key()?,
                };
                self.write_key_file(&key)?;
                if self.remote_key_id()?.as_deref() != Some(key_id(&key).as_str()) {
                    return Ok(KeyState::NeedsPairing);
                }
                key
            }
        };
        if local.is_none() {
            store_key(secrets, Some(&key))?;
        }
        self.use_key(key);
        Ok(KeyState::Ready)
    }

    /// Start over (every device lost, or a device given away): a new key,
    /// named in `key.json` whatever it said before, and every sealed file
    /// removed, since nothing can open it any more. Other devices then ask to
    /// pair again; the old pairing code opens nothing.
    pub fn start_over(&mut self, secrets: &Secrets) -> Result<(), StoreError> {
        let key = new_key()?;
        let body = serde_json::to_vec(&json!({"v": 1, "key_id": key_id(&key)}))
            .map_err(|e| StoreError::Other(e.to_string()))?;
        self.ensure_dir()?;
        self.blocker
            .block_on(
                self.store
                    .put(KEY_FILE, UploadBody::Bytes(body), Expect::Any),
            )
            .map_err(drive_error)?;
        store_key(secrets, Some(&key))?;
        let entries = self
            .blocker
            .block_on(self.store.list(DIR))
            .map_err(drive_error)?
            .unwrap_or_default();
        for entry in entries.iter().filter(|entry| entry.name.ends_with(".bin")) {
            self.blocker
                .block_on(
                    self.store
                        .delete(&format!("{DIR}/{}", entry.name), Expect::Any),
                )
                .map_err(drive_error)?;
        }
        if let Ok(mut cache) = self.cache.lock() {
            cache.clear();
        }
        self.use_key(key);
        Ok(())
    }

    /// Read and write with `key` from now on. What the cache holds was
    /// opened with another key if the key changed (pairing, start over), so
    /// it goes.
    fn use_key(&mut self, key: SyncKey) {
        if self.cache_key != Some(key) {
            if let Ok(mut cache) = self.cache.lock() {
                cache.clear();
            }
            self.cache_key = Some(key);
        }
        self.key = Some(key);
    }

    /// Whether `key` is the one the drive's records use (pairing check).
    pub fn matches(&self, key: &SyncKey) -> Result<bool, StoreError> {
        Ok(self.remote_key_id()?.as_deref() == Some(key_id(key).as_str()))
    }

    fn key(&self) -> Result<&SyncKey, StoreError> {
        self.key
            .as_ref()
            .ok_or_else(|| StoreError::Unavailable("DRIVE_NOT_PAIRED".into()))
    }

    fn path(id: &str) -> Result<String, StoreError> {
        let safe = !id.is_empty()
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            && !id.starts_with('.');
        if !safe {
            return Err(StoreError::Other("DRIVE_BAD_ID".into()));
        }
        Ok(format!("{DIR}/{id}.bin"))
    }
}

impl<S: RemoteStore, B: Blocker> RecordStore for DriveRecords<S, B> {
    fn name(&self) -> &'static str {
        "drive"
    }

    /// The drive's host can remove or put back files; reconcile then keeps
    /// deletions as sealed markers and refuses older revisions.
    fn host_can_tamper(&self) -> bool {
        true
    }

    fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
        let key = *self.key()?;
        let entries = self
            .blocker
            .block_on(self.store.list(DIR))
            .map_err(drive_error)?
            .unwrap_or_default();
        let mut cache = self
            .cache
            .lock()
            .map_err(|e| StoreError::Other(e.to_string()))?;
        let mut seen = Vec::new();
        let mut records = Vec::new();
        for entry in entries {
            let Some(id) = entry.name.strip_suffix(".bin") else {
                continue;
            };
            if !(id == META_ID || is_known_id(id)) || Self::path(id).is_err() {
                continue;
            }
            seen.push(id.to_string());
            let cached = entry.etag.as_ref().and_then(|etag| {
                cache
                    .get(id)
                    .filter(|(cached, _)| cached == etag)
                    .map(|(_, plain)| plain.clone())
            });
            let plain = match cached {
                Some(plain) => plain,
                None => {
                    let Some(sealed) = self.get_small(&Self::path(id)?)? else {
                        continue;
                    };
                    let plain = open(&key, id, &sealed);
                    if let Some(etag) = &entry.etag {
                        cache.insert(id.to_string(), (etag.clone(), plain.clone()));
                    }
                    plain
                }
            };
            // A file the drive's own key does not open belongs to a key that
            // was replaced (a race, or "start over"): it is as good as
            // absent, and this device's copy, if it has one, replaces it.
            if let Some(plain) = plain {
                records.push((id.to_string(), plain));
            }
        }
        cache.retain(|id, _| seen.contains(id));
        Ok(records)
    }

    fn put(&self, id: &str, bytes: &[u8]) -> Result<(), StoreError> {
        let sealed = seal(self.key()?, id, bytes)?;
        let path = Self::path(id)?;
        self.ensure_dir()?;
        let entry = self
            .blocker
            .block_on(
                self.store
                    .put(&path, UploadBody::Bytes(sealed), Expect::Any),
            )
            .map_err(drive_error)?;
        if let (Ok(mut cache), Some(etag)) = (self.cache.lock(), entry.etag) {
            cache.insert(id.to_string(), (etag, Some(bytes.to_vec())));
        }
        Ok(())
    }

    fn delete(&self, id: &str) -> Result<(), StoreError> {
        self.key()?;
        let path = Self::path(id)?;
        self.blocker
            .block_on(self.store.delete(&path, Expect::Any))
            .map_err(drive_error)?;
        if let Ok(mut cache) = self.cache.lock() {
            cache.remove(id);
        }
        Ok(())
    }
}
