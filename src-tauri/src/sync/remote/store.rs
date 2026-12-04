//! The storage contract the transfer layer talks to.
//!
//! [`RemoteStore`] is the whole vocabulary the transfer program needs from a
//! cloud drive: list one folder, read a file (from an offset, for resuming),
//! write a file whole and atomically under a precondition, delete under a
//! precondition, and create a folder. WebDAV is the first implementation
//! ([`super::webdav::WebDavStore`]); a later OneDrive or Google Drive store
//! implements the same five calls and the transfer program does not change.
//!
//! Paths are always relative to the store's root (the `Lantern/` folder on the
//! drive), use `/` as the separator, and never start or end with one:
//! `logs`, `logs/<uuid>.jsonl`, `books/Some Title.epub`.

use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

/// One entry of a remote folder listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteEntry {
    /// File name only (no folder), already percent-decoded.
    pub name: String,
    pub size: u64,
    /// The server's entity tag, verbatim (quotes and `W/` included).
    pub etag: Option<String>,
    /// `getlastmodified`, verbatim. Only used when there is no etag.
    pub modified: Option<String>,
}

impl RemoteEntry {
    /// What "this file has not changed" is judged by. The etag when the
    /// server gives one; otherwise size plus modification time, which is what
    /// a server without etags leaves us.
    pub fn fingerprint(&self) -> String {
        match &self.etag {
            Some(etag) => format!("e:{etag}"),
            None => format!(
                "m:{}:{}",
                self.size,
                self.modified.as_deref().unwrap_or("")
            ),
        }
    }
}

/// What a write or delete requires of the file it replaces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expect {
    /// Write whatever is there.
    Any,
    /// The file must not exist yet.
    Absent,
    /// The file must still have this [`RemoteEntry::fingerprint`].
    Fingerprint(String),
}

/// Where an upload's bytes come from. A file is streamed, so a 200 MB book is
/// never held in memory; bytes are for the small files the transfer program
/// has already read (and, for a log, cut back to its last whole line).
#[derive(Debug, Clone)]
pub enum UploadBody {
    Bytes(Vec<u8>),
    File { path: PathBuf, len: u64 },
}

impl UploadBody {
    pub fn len(&self) -> u64 {
        match self {
            UploadBody::Bytes(bytes) => bytes.len() as u64,
            UploadBody::File { len, .. } => *len,
        }
    }
}

/// Receives a download as it arrives.
pub trait ChunkSink: Send {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()>;
    /// The server ignored the requested offset and is sending the whole file:
    /// drop whatever was kept from before.
    fn restart(&mut self) -> std::io::Result<()>;
}

/// How a `get` went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GetOutcome {
    /// The server honoured the offset (206) and the sink received only the
    /// rest of the file.
    pub resumed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum RemoteError {
    /// No connection: DNS, refused, reset, TLS, or a timeout.
    #[error("network unavailable: {0}")]
    Offline(String),
    /// 429 or 503 after the store's own retries ran out.
    #[error("server asked to slow down")]
    Throttled { retry_after: Option<Duration> },
    /// Any other 5xx after retries.
    #[error("server error {0}")]
    Server(u16),
    /// 401 or 403: the user name or password (app password on 坚果云) is wrong
    /// or no longer valid.
    #[error("sign-in rejected")]
    Auth,
    #[error("not found")]
    NotFound,
    /// The file is not what the caller expected ([`Expect`]). For this
    /// device's own files that means another install wrote them.
    #[error("precondition failed: {0}")]
    Precondition(String),
    /// The file is over the limit its readers accept, so it is not fetched.
    #[error("file is {size} bytes, over the {cap} byte limit")]
    TooLarge { size: u64, cap: u64 },
    /// The connection dropped part way through a body.
    #[error("transfer interrupted: {0}")]
    Interrupted(String),
    /// Out of space on the drive (507).
    #[error("remote storage is full")]
    Full,
    /// The server said something we cannot work with.
    #[error("unexpected reply: {0}")]
    Protocol(String),
    /// The configuration is not usable (for example plain http without the
    /// user's consent).
    #[error("configuration: {0}")]
    Config(String),
    /// "Remove device" could not first read that device's current files, so
    /// nothing was deleted.
    #[error("could not read {0} before removing it")]
    PeerNotRead(String),
    /// Reading or writing the local copy failed.
    #[error("local file: {0}")]
    Local(#[from] std::io::Error),
}

impl RemoteError {
    /// Worth trying again later without anything changing on our side.
    pub fn is_transient(&self) -> bool {
        matches!(
            self,
            RemoteError::Offline(_)
                | RemoteError::Throttled { .. }
                | RemoteError::Server(_)
                | RemoteError::Interrupted(_)
        )
    }

    /// Whether the failure concerns the connection or the account (every
    /// file would fail the same way), so the pass stops. Anything else is the
    /// one file's problem: it is recorded and the pass moves on.
    pub fn stops_the_pass(&self) -> bool {
        matches!(
            self,
            RemoteError::Offline(_)
                | RemoteError::Throttled { .. }
                | RemoteError::Auth
                | RemoteError::Full
        )
    }

    /// Will not succeed by trying the same file again: too large for the
    /// drive or its readers. Other refusals (an odd 4xx, a redirect) are
    /// retried after a long wait instead, in case they were passing.
    pub fn is_permanent(&self) -> bool {
        matches!(self, RemoteError::TooLarge { .. })
    }

    /// A refusal that is not about the connection but may still pass:
    /// retried on a long backoff.
    pub fn is_refusal(&self) -> bool {
        matches!(self, RemoteError::Protocol(_) | RemoteError::Config(_) | RemoteError::PeerNotRead(_))
    }

    /// A short, stable code for status and logs. Never carries a secret.
    pub fn code(&self) -> &'static str {
        match self {
            RemoteError::Offline(_) => "offline",
            RemoteError::Throttled { .. } => "throttled",
            RemoteError::Server(_) => "server_error",
            RemoteError::Auth => "auth",
            RemoteError::NotFound => "not_found",
            RemoteError::Precondition(_) => "precondition",
            RemoteError::TooLarge { .. } => "too_large",
            RemoteError::Interrupted(_) => "interrupted",
            RemoteError::Full => "storage_full",
            RemoteError::Protocol(_) => "protocol",
            RemoteError::Config(_) => "config",
            RemoteError::PeerNotRead(_) => "peer_not_read",
            RemoteError::Local(_) => "local_io",
        }
    }
}

pub type RemoteResult<T> = Result<T, RemoteError>;

/// A cloud drive, seen from the transfer program. See the module docs for the
/// path rules.
///
/// Implementations retry transient failures of a single request themselves
/// (with backoff, honouring `Retry-After`) and return an error only once that
/// is used up.
pub trait RemoteStore: Send + Sync {
    /// The files directly inside `dir` (folders are left out). `Ok(None)`
    /// when `dir` does not exist.
    fn list(&self, dir: &str) -> impl Future<Output = RemoteResult<Option<Vec<RemoteEntry>>>> + Send;

    /// One file's entry, or `None` when it does not exist.
    fn stat(&self, path: &str) -> impl Future<Output = RemoteResult<Option<RemoteEntry>>> + Send;

    /// Read `path` into `sink`, starting at byte `offset`. When `offset > 0`
    /// the read is only resumed if the file still has fingerprint
    /// `if_unchanged`; otherwise the store calls [`ChunkSink::restart`] and
    /// sends the whole file. Stops with [`RemoteError::TooLarge`] as soon as
    /// more than `max_bytes` would have been received in total.
    fn get(
        &self,
        path: &str,
        offset: u64,
        if_unchanged: Option<&str>,
        max_bytes: u64,
        sink: &mut dyn ChunkSink,
    ) -> impl Future<Output = RemoteResult<GetOutcome>> + Send;

    /// Replace `path` with `body` as one step: readers see the old file or the
    /// new one, never a part. Fails with [`RemoteError::Precondition`] when
    /// the current file does not meet `expect`. Returns the new entry.
    fn put(
        &self,
        path: &str,
        body: UploadBody,
        expect: Expect,
    ) -> impl Future<Output = RemoteResult<RemoteEntry>> + Send;

    /// Remove `path` if it meets `expect`. Missing is success.
    fn delete(&self, path: &str, expect: Expect) -> impl Future<Output = RemoteResult<()>> + Send;

    /// Create folder `dir` (one level; its parent exists). Existing is success.
    fn ensure_dir(&self, dir: &str) -> impl Future<Output = RemoteResult<()>> + Send;

    /// Whether a listed name is a temporary upload this device left behind
    /// (a pass was cut off). Such files are removed by the next pass.
    fn is_own_leftover(&self, _name: &str) -> bool {
        false
    }
}
