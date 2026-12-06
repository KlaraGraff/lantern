//! What the transfer program remembers between passes: for every file that
//! was last in step on both sides, the remote fingerprint and the local size
//! and modification time at that moment. Comparing both sides against this
//! record is what tells "changed here", "changed there", "deleted here" and
//! "deleted there" apart (a three-way comparison; two-way cannot tell a new
//! file on one side from a deleted one on the other).
//!
//! Kept as one small JSON file in the local app folder, never in the sync
//! folder (it would be uploaded) and never in `lantern.db` (it describes one
//! machine's copy, not app data). Written atomically after every change, so a
//! crash loses at most the last operation's record, which the next pass
//! redoes or recognises (see `transfer.rs`, "own file changed elsewhere").

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

const STATE_VERSION: u32 = 1;

/// Local file facts used to notice a change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalStamp {
    pub size: u64,
    /// Modification time in nanoseconds since the epoch; 0 when unknown.
    pub mtime_ns: u128,
}

impl LocalStamp {
    pub fn of(path: &Path) -> std::io::Result<LocalStamp> {
        let meta = fs::metadata(path)?;
        Ok(LocalStamp::from_meta(&meta))
    }

    pub fn from_meta(meta: &fs::Metadata) -> LocalStamp {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        LocalStamp {
            size: meta.len(),
            mtime_ns,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Synced {
    /// [`super::store::RemoteEntry::fingerprint`] when last in step.
    pub remote: String,
    pub local: LocalStamp,
    /// For this device's own log: SHA-256 of the bytes uploaded, so the next
    /// upload can check locally that the log only grew since (an append)
    /// and was not started over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_sha256: Option<String>,
}

/// A file that failed on its own (not because the connection did).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failure {
    /// The version that failed: the remote fingerprint for a download, the
    /// local size and time for an upload. A new version is tried afresh.
    pub version: String,
    /// [`super::store::RemoteError::code`].
    pub code: String,
    pub attempts: u32,
    /// Unix millis before which it is not tried again.
    pub retry_at_ms: i64,
    /// Will not succeed as it is (too large for the drive or its readers):
    /// not retried at all until the file changes.
    pub permanent: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferState {
    pub version: u32,
    /// [`super::webdav::WebDavConfig::account_key`] the record belongs to.
    /// A different account or folder starts from an empty record.
    pub account: String,
    /// Files in step on both sides, by relative path.
    #[serde(default)]
    pub synced: BTreeMap<String, Synced>,
    /// Downloads cut off part way, by relative path: the remote fingerprint
    /// the kept part belongs to. Resumed only against the same fingerprint.
    #[serde(default)]
    pub partial: BTreeMap<String, String>,
    /// Remote files refused for being over their size cap, by relative path:
    /// the fingerprint refused, so the same file is not fetched and refused
    /// again every pass.
    #[serde(default)]
    pub refused: BTreeMap<String, String>,
    /// Files that failed on their own, by relative path.
    #[serde(default)]
    pub failed: BTreeMap<String, Failure>,
    /// Remote deletions asked for explicitly (the engine removed a book's
    /// files, sync was turned off). The transfer never infers a remote
    /// deletion from a file missing here.
    #[serde(default)]
    pub pending_deletes: BTreeSet<String>,
}

pub struct StateFile {
    path: PathBuf,
    pub state: TransferState,
}

impl StateFile {
    /// Load the record at `path`, or start an empty one when it is missing,
    /// unreadable, from another version, or for another account.
    pub fn load(path: &Path, account: &str) -> StateFile {
        let loaded = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<TransferState>(&bytes).ok())
            .filter(|state| state.version == STATE_VERSION && state.account == account);
        let mut state = loaded.unwrap_or_else(|| TransferState {
            version: STATE_VERSION,
            account: account.to_string(),
            ..TransferState::default()
        });
        // Records written when every refusal counted as permanent: only
        // "too large" still does; the rest go back to being retried.
        for failure in state.failed.values_mut() {
            if failure.permanent && failure.code != "too_large" {
                failure.permanent = false;
                failure.retry_at_ms = 0;
            }
        }
        StateFile {
            path: path.to_path_buf(),
            state,
        }
    }

    pub fn save(&self) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec(&self.state).map_err(std::io::Error::other)?;
        let dir = self.path.parent().unwrap_or(Path::new("."));
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        std::io::Write::write_all(&mut temp, &bytes)?;
        temp.persist(&self.path).map_err(|e| e.error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_resets_for_another_account() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut file = StateFile::load(&path, "acct-a");
        file.state.synced.insert(
            "logs/x.jsonl".into(),
            Synced {
                remote: "e:\"1\"".into(),
                local: LocalStamp {
                    size: 3,
                    mtime_ns: 9,
                },
                sent_sha256: None,
            },
        );
        file.save().unwrap();
        assert_eq!(StateFile::load(&path, "acct-a").state, file.state);
        assert!(StateFile::load(&path, "acct-b").state.synced.is_empty());
        fs::write(&path, b"{not json").unwrap();
        assert!(StateFile::load(&path, "acct-a").state.synced.is_empty());
    }

    #[test]
    fn old_permanent_refusals_are_retried_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut file = StateFile::load(&path, "acct");
        let failure = |code: &str| Failure {
            version: "v".into(),
            code: code.into(),
            attempts: 1,
            retry_at_ms: i64::MAX,
            permanent: true,
        };
        file.state
            .failed
            .insert("books/a.epub".into(), failure("protocol"));
        file.state
            .failed
            .insert("books/b.epub".into(), failure("too_large"));
        file.save().unwrap();
        let loaded = StateFile::load(&path, "acct").state;
        let a = &loaded.failed["books/a.epub"];
        assert!(!a.permanent && a.retry_at_ms == 0, "{a:?}");
        assert!(loaded.failed["books/b.epub"].permanent);
    }
}
