//! [`RemoteStore`] over WebDAV (RFC 4918), the first cloud drive Lantern syncs
//! through: 坚果云 and any other WebDAV server.
//!
//! Only the commonly implemented part of WebDAV is used: `PROPFIND` with
//! `Depth: 0` or `1`, `GET` (with `Range` and `If-Range` to resume), `PUT`,
//! `MOVE`, `DELETE` and `MKCOL`. No locks, no `If:` tagged lists, no
//! `Depth: infinity` (several hosted servers refuse it).
//!
//! **Atomic replace.** WebDAV has no append and no compare-and-swap that every
//! server honours. A write is therefore: upload to a hidden temporary name in
//! the same folder, check the target still has the fingerprint the caller
//! expects, then `MOVE` the temporary file over it. Readers see the old file or
//! the new one, never a part, and a connection dropped mid-upload leaves only a
//! hidden temporary file (cleaned up best-effort). The check and the `MOVE` are
//! two requests, so another writer could slip in between; for this device's
//! own files there is no legitimate other writer, and the check exists to
//! notice an illegitimate one (a copied install with the same device id), not
//! to arbitrate a race. [`UploadMode::Direct`] is the fallback for a server
//! whose `MOVE` turns out not to be usable: a plain `PUT` carrying `If-Match`
//! or `If-None-Match`.
//!
//! **Secrets.** The password only ever goes into the `Authorization` header.
//! `Debug` on [`WebDavConfig`] prints it as `***`, no error message carries a
//! header, and nothing in this module logs a request's headers.

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use quick_xml::events::Event as XmlEvent;
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use reqwest::{Method, RequestBuilder, Response, StatusCode, Url};

use super::store::{
    ChunkSink, Expect, GetOutcome, RemoteEntry, RemoteError, RemoteResult, RemoteStore, UploadBody,
};

/// Everything outside RFC 3986 `pchar` is escaped in a path segment.
const SEGMENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

const PROPFIND_BODY: &str = concat!(
    r#"<?xml version="1.0" encoding="utf-8"?>"#,
    r#"<d:propfind xmlns:d="DAV:"><d:prop>"#,
    r#"<d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/>"#,
    r#"</d:prop></d:propfind>"#
);

/// A PROPFIND reply larger than this is refused. A `Depth: 1` listing of
/// `books/` with a few thousand entries is well under 2 MB.
const MAX_PROPFIND_BYTES: usize = 16 * 1024 * 1024;

/// How a single request is retried before the store gives up on it.
#[derive(Debug, Clone)]
pub struct RetryPolicy {
    /// Total tries, the first included.
    pub attempts: u32,
    /// Wait before the second try; doubles after that.
    pub base_delay: Duration,
    /// No wait is longer than this, `Retry-After` included.
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    /// Conservative until the 坚果云 measurements (package 0) give real
    /// numbers: four tries over about seven seconds, never waiting more than
    /// thirty.
    fn default() -> Self {
        RetryPolicy {
            attempts: 4,
            base_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(30),
        }
    }
}

/// How [`WebDavStore::put`] replaces a file. See the module docs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadMode {
    TempThenMove,
    Direct,
}

/// Uploads larger than this are not retried within one request.
const NO_RETRY_BODY_BYTES: u64 = 8 * 1024 * 1024;

/// Connection settings. Built by the sign-in code from the server address and
/// user name in the local sync settings and the password in `secrets.db`.
#[derive(Clone)]
pub struct WebDavConfig {
    /// The WebDAV endpoint, e.g. `https://dav.jianguoyun.com/dav/`.
    pub server_url: String,
    pub username: String,
    pub password: String,
    /// Folder under `server_url` that holds everything Lantern syncs.
    pub root_dir: String,
    /// Plain `http://` is refused unless the user accepted that the password
    /// and data travel unencrypted.
    pub allow_plain_http: bool,
    pub upload_mode: UploadMode,
    /// The server is known to refuse `MOVE` onto an existing file, so
    /// replacements go straight to a direct `PUT` + `If-Match` instead of
    /// being sent twice the first time. Preset for 坚果云; the caller can
    /// also save [`WebDavStore::move_overwrite_refused`] after a session and
    /// pass it back here.
    pub move_overwrite_refused: bool,
    /// Marks this device's temporary upload names (`.<name>.up-<tag>-…`) so
    /// it can remove its own leftovers without touching another device's
    /// upload in progress. The device id is a good tag; empty turns the
    /// cleanup off.
    pub temp_tag: String,
    pub retry: RetryPolicy,
    pub connect_timeout: Duration,
    /// For one whole request, body included. Generous because a book upload
    /// on a slow line is one request.
    pub request_timeout: Duration,
}

/// 坚果云's WebDAV host: refuses MOVE onto an existing file (measured
/// 2026-12-03).
fn is_nutstore(server_url: &str) -> bool {
    Url::parse(server_url)
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|h| h.eq_ignore_ascii_case("dav.jianguoyun.com"))
        })
        .unwrap_or(false)
}

/// The folder Lantern keeps under the WebDAV root. Fixed, like the iCloud
/// container: there is nothing for the user to choose.
pub const DEFAULT_ROOT_DIR: &str = "Lantern";

impl WebDavConfig {
    pub fn new(server_url: &str, username: &str, password: &str) -> Self {
        WebDavConfig {
            server_url: server_url.to_string(),
            username: username.to_string(),
            password: password.to_string(),
            root_dir: DEFAULT_ROOT_DIR.to_string(),
            allow_plain_http: false,
            upload_mode: UploadMode::TempThenMove,
            move_overwrite_refused: is_nutstore(server_url),
            temp_tag: String::new(),
            retry: RetryPolicy::default(),
            connect_timeout: Duration::from_secs(15),
            request_timeout: Duration::from_secs(10 * 60),
        }
    }

    /// Identifies the account and folder this configuration points at, for
    /// telling whether saved transfer state still applies. No password.
    pub fn account_key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.server_url.trim_end_matches('/'),
            self.username,
            self.root_dir
        )
    }
}

impl fmt::Debug for WebDavConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebDavConfig")
            .field("server_url", &self.server_url)
            .field("username", &self.username)
            .field("password", &"***")
            .field("root_dir", &self.root_dir)
            .field("allow_plain_http", &self.allow_plain_http)
            .field("upload_mode", &self.upload_mode)
            .finish_non_exhaustive()
    }
}

pub struct WebDavStore {
    client: reqwest::Client,
    /// The Lantern folder's URL, always ending in `/`.
    root: Url,
    username: String,
    password: String,
    upload_mode: UploadMode,
    temp_tag: String,
    request_timeout: Duration,
    retry: RetryPolicy,
    /// The server refused a `MOVE` onto an existing file (坚果云 answers
    /// 409 even with `Overwrite: T`). From then on, replacing an existing
    /// file is a direct `PUT` with `If-Match`; new files still go through a
    /// temporary name and `MOVE` with `Overwrite: F`, which it honours.
    move_overwrite_refused: AtomicBool,
}

impl fmt::Debug for WebDavStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebDavStore")
            .field("root", &self.root.as_str())
            .field("username", &self.username)
            .finish_non_exhaustive()
    }
}

impl WebDavStore {
    pub fn new(config: WebDavConfig) -> RemoteResult<Self> {
        let mut base = config.server_url.trim().to_string();
        if !base.ends_with('/') {
            base.push('/');
        }
        let base = Url::parse(&base)
            .map_err(|_| RemoteError::Config("server address is not a valid URL".into()))?;
        // Plain http to this device itself never crosses a network: a WebDAV
        // server running on the same phone or computer (and the Android
        // emulator check, which reaches the runner's server through
        // `adb reverse`).
        let loopback = base.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        match base.scheme() {
            "https" => {}
            "http" if config.allow_plain_http || loopback => {}
            "http" => {
                return Err(RemoteError::Config(
                    "plain http needs the user's consent".into(),
                ))
            }
            _ => return Err(RemoteError::Config("server address must be https".into())),
        }
        if !base.username().is_empty() || base.password().is_some() {
            // Credentials belong in the fields, where they are kept out of
            // logs; a URL gets printed.
            return Err(RemoteError::Config(
                "server address must not contain a user name or password".into(),
            ));
        }
        let root_dir = config.root_dir.trim_matches('/');
        let root = if root_dir.is_empty() {
            base
        } else {
            let mut joined = base.as_str().to_string();
            for segment in root_dir.split('/') {
                joined.push_str(&utf8_percent_encode(segment, SEGMENT).to_string());
                joined.push('/');
            }
            Url::parse(&joined).map_err(|_| RemoteError::Config("bad root folder".into()))?
        };

        crate::tls::install_crypto_provider();
        let client = reqwest::Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| RemoteError::Config(format!("http client: {e}")))?;

        Ok(WebDavStore {
            client,
            root,
            username: config.username,
            password: config.password,
            upload_mode: config.upload_mode,
            temp_tag: config
                .temp_tag
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(36)
                .collect(),
            request_timeout: config.request_timeout,
            retry: config.retry,
            move_overwrite_refused: AtomicBool::new(config.move_overwrite_refused),
        })
    }

    /// URL of `path` under the root. Folders get a trailing slash.
    fn url(&self, path: &str, is_dir: bool) -> Url {
        let mut out = self.root.as_str().to_string();
        let path = path.trim_matches('/');
        if !path.is_empty() {
            let encoded: Vec<String> = path
                .split('/')
                .map(|segment| utf8_percent_encode(segment, SEGMENT).to_string())
                .collect();
            out.push_str(&encoded.join("/"));
            if is_dir {
                out.push('/');
            }
        }
        // Every segment is encoded, so the result always parses.
        Url::parse(&out).expect("encoded URL parses")
    }

    fn request(&self, method: Method, url: Url) -> RequestBuilder {
        self.client
            .request(method, url)
            .basic_auth(&self.username, Some(&self.password))
    }

    /// Send a request built by `build`, retrying transient failures. `build`
    /// is called once per try, so a streamed body is reopened each time.
    async fn send<F>(&self, build: F) -> RemoteResult<Response>
    where
        F: Fn() -> RemoteResult<RequestBuilder> + Send + Sync,
    {
        self.send_tries(build, false).await
    }

    /// Whether `body` is a large upload: one cut off by a timeout or a
    /// dropped connection is not resent within the request (that would send
    /// it several times in a row); the next pass sends it again. A drive
    /// that asks to wait (429/503) has not taken the body, so that still
    /// gets one more try.
    fn is_large(body: &UploadBody) -> bool {
        body.len() > NO_RETRY_BODY_BYTES
    }

    async fn send_tries<F>(&self, build: F, large_body: bool) -> RemoteResult<Response>
    where
        F: Fn() -> RemoteResult<RequestBuilder> + Send + Sync,
    {
        let attempts = if large_body {
            self.retry.attempts.min(2)
        } else {
            self.retry.attempts
        };
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            let outcome = match build()?.send().await {
                Ok(response) => {
                    let status = response.status();
                    if status == StatusCode::TOO_MANY_REQUESTS
                        || status == StatusCode::SERVICE_UNAVAILABLE
                    {
                        Err(RemoteError::Throttled {
                            retry_after: retry_after(response.headers()),
                        })
                    } else if status.is_server_error() && status != StatusCode::INSUFFICIENT_STORAGE
                    {
                        Err(RemoteError::Server(status.as_u16()))
                    } else {
                        Ok(response)
                    }
                }
                Err(error) => Err(network_error(&error)),
            };
            match outcome {
                Ok(response) => return Ok(response),
                Err(error)
                    if error.is_transient()
                        && attempt < attempts
                        && (!large_body || matches!(error, RemoteError::Throttled { .. })) =>
                {
                    let backoff = self
                        .retry
                        .base_delay
                        .saturating_mul(1 << (attempt - 1).min(16));
                    let wait = match &error {
                        RemoteError::Throttled {
                            retry_after: Some(after),
                        } => (*after).max(backoff),
                        _ => backoff,
                    }
                    .min(self.retry.max_delay);
                    log::info!(
                        "[sync/webdav] {} (try {attempt} of {}), waiting {:?}",
                        error.code(),
                        attempts,
                        wait
                    );
                    tokio::time::sleep(wait).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn propfind(
        &self,
        path: &str,
        is_dir: bool,
        depth: &'static str,
    ) -> RemoteResult<Option<Vec<Listed>>> {
        let url = self.url(path, is_dir);
        let method = Method::from_bytes(b"PROPFIND").expect("valid method");
        let response = self
            .send(|| {
                Ok(self
                    .request(method.clone(), url.clone())
                    .header("Depth", depth)
                    .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                    .body(PROPFIND_BODY))
            })
            .await?;
        match response.status() {
            StatusCode::MULTI_STATUS => {}
            StatusCode::NOT_FOUND => return Ok(None),
            status => return Err(status_error(status)),
        }
        let body = read_capped(response, MAX_PROPFIND_BYTES).await?;
        let text = String::from_utf8(body)
            .map_err(|_| RemoteError::Protocol("PROPFIND reply is not UTF-8".into()))?;
        parse_multistatus(&text).map(Some)
    }

    async fn delete_raw(&self, path: &str) -> RemoteResult<()> {
        let url = self.url(path, false);
        let response = self
            .send(|| Ok(self.request(Method::DELETE, url.clone())))
            .await?;
        match response.status() {
            status if status.is_success() => Ok(()),
            StatusCode::NOT_FOUND => Ok(()),
            status => Err(status_error(status)),
        }
    }

    fn upload_request(
        &self,
        method: Method,
        url: &Url,
        body: &UploadBody,
    ) -> RemoteResult<RequestBuilder> {
        // A big book on a slow line must not hit the whole-request timeout:
        // allow at least 50 KB/s plus a minute on top of the base timeout.
        let timeout = self
            .request_timeout
            .max(Duration::from_secs(60 + body.len() / (50 * 1024)));
        let builder = self
            .request(method, url.clone())
            .timeout(timeout)
            .header(CONTENT_TYPE, "application/octet-stream");
        Ok(match body {
            UploadBody::Bytes(bytes) => builder.body(bytes.clone()),
            UploadBody::File { path, len } => {
                let file = std::fs::File::open(path)?;
                let stream = futures::stream::unfold(
                    tokio::fs::File::from_std(file),
                    |mut file| async move {
                        use tokio::io::AsyncReadExt;
                        let mut buf = vec![0u8; 64 * 1024];
                        match file.read(&mut buf).await {
                            Ok(0) => None,
                            Ok(n) => {
                                buf.truncate(n);
                                Some((Ok::<_, std::io::Error>(buf), file))
                            }
                            Err(e) => Some((Err(e), file)),
                        }
                    },
                );
                // An explicit length keeps the upload out of chunked transfer
                // encoding, which several WebDAV servers reject on PUT.
                builder
                    .header(CONTENT_LENGTH, *len)
                    .body(reqwest::Body::wrap_stream(stream))
            }
        })
    }

    async fn check(&self, path: &str, expect: &Expect) -> RemoteResult<()> {
        let current = match expect {
            Expect::Any => return Ok(()),
            _ => self.stat(path).await?,
        };
        match (expect, current) {
            (Expect::Absent, None) => Ok(()),
            (Expect::Absent, Some(_)) => Err(RemoteError::Precondition(format!("{path} exists"))),
            (Expect::Fingerprint(_), None) => {
                Err(RemoteError::Precondition(format!("{path} is gone")))
            }
            (Expect::Fingerprint(want), Some(entry)) if &entry.fingerprint() == want => Ok(()),
            (Expect::Fingerprint(_), Some(_)) => {
                Err(RemoteError::Precondition(format!("{path} changed")))
            }
            (Expect::Any, _) => Ok(()),
        }
    }

    async fn put_direct(&self, path: &str, body: &UploadBody, expect: &Expect) -> RemoteResult<()> {
        let url = self.url(path, false);
        let precondition: Option<(&str, String)> = match expect {
            Expect::Any => None,
            Expect::Absent => {
                // Some servers (坚果云) ignore `If-None-Match: *` and
                // overwrite; look first, then send the header anyway.
                self.check(path, expect).await?;
                Some(("If-None-Match", "*".to_string()))
            }
            Expect::Fingerprint(fp) => match fp.strip_prefix("e:") {
                Some(etag) => Some(("If-Match", etag.to_string())),
                None => {
                    self.check(path, expect).await?;
                    None
                }
            },
        };
        let response = self
            .send_tries(
                || {
                    let mut builder = self.upload_request(Method::PUT, &url, body)?;
                    if let Some((name, value)) = &precondition {
                        builder = builder.header(*name, value.as_str());
                    }
                    Ok(builder)
                },
                Self::is_large(body),
            )
            .await
            .map_err(upload_error)?;
        match response.status() {
            status if status.is_success() => Ok(()),
            StatusCode::PRECONDITION_FAILED => {
                Err(RemoteError::Precondition(format!("{path} changed")))
            }
            status => Err(status_error(status)),
        }
    }

    /// `Ok(false)`: the server refused to move onto the existing file
    /// (nothing changed; the temporary file is removed).
    /// Whether this store has learned (or was told) that the server refuses
    /// `MOVE` onto an existing file. Worth saving with the account settings.
    pub fn move_overwrite_refused(&self) -> bool {
        self.move_overwrite_refused.load(Ordering::Relaxed)
    }

    async fn put_via_temp(
        &self,
        path: &str,
        body: &UploadBody,
        expect: &Expect,
    ) -> RemoteResult<bool> {
        let (dir, name) = match path.rsplit_once('/') {
            Some((dir, name)) => (format!("{dir}/"), name),
            None => (String::new(), path),
        };
        let temp = format!(
            "{dir}.{name}.up-{}-{:016x}",
            self.temp_tag,
            rand::random::<u64>()
        );
        let temp_url = self.url(&temp, false);
        let response = self
            .send_tries(
                || self.upload_request(Method::PUT, &temp_url, body),
                Self::is_large(body),
            )
            .await
            .map_err(upload_error);
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                let _ = self.delete_raw(&temp).await;
                return Err(error);
            }
        };
        if !response.status().is_success() {
            let _ = self.delete_raw(&temp).await;
            return Err(status_error(response.status()));
        }
        let moved = async {
            self.check(path, expect).await?;
            let destination = self.url(path, false);
            let overwrite = if *expect == Expect::Absent { "F" } else { "T" };
            let method = Method::from_bytes(b"MOVE").expect("valid method");
            let response = self
                .send(|| {
                    Ok(self
                        .request(method.clone(), temp_url.clone())
                        .header("Destination", destination.as_str())
                        .header("Overwrite", overwrite))
                })
                .await?;
            match response.status() {
                status if status.is_success() => Ok(true),
                StatusCode::PRECONDITION_FAILED => {
                    Err(RemoteError::Precondition(format!("{path} exists")))
                }
                // 409 also means "parent folder missing"; it only says
                // "will not overwrite" when the destination is there.
                StatusCode::CONFLICT if overwrite == "T" && self.stat(path).await?.is_some() => {
                    Ok(false)
                }
                status => Err(status_error(status)),
            }
        }
        .await;
        if !matches!(moved, Ok(true)) {
            let _ = self.delete_raw(&temp).await;
        }
        moved
    }
}

impl RemoteStore for WebDavStore {
    async fn list(&self, dir: &str) -> RemoteResult<Option<Vec<RemoteEntry>>> {
        Ok(self.propfind(dir, true, "1").await?.map(|listed| {
            listed
                .into_iter()
                .filter(|item| !item.is_dir)
                .filter_map(|item| item.entry)
                .collect()
        }))
    }

    async fn stat(&self, path: &str) -> RemoteResult<Option<RemoteEntry>> {
        let listed = self.propfind(path, false, "0").await?;
        Ok(listed.and_then(|listed| {
            listed
                .into_iter()
                .find(|item| !item.is_dir)
                .and_then(|item| item.entry)
        }))
    }

    async fn get(
        &self,
        path: &str,
        offset: u64,
        if_unchanged: Option<&str>,
        max_bytes: u64,
        sink: &mut dyn ChunkSink,
    ) -> RemoteResult<GetOutcome> {
        let url = self.url(path, false);
        // Resume only against a real etag: `If-Range` with a date is too
        // coarse to trust for a file that is rewritten in place.
        let mut resume_etag = if offset > 0 {
            if_unchanged
                .and_then(|fp| fp.strip_prefix("e:"))
                .filter(|etag| !etag.starts_with("W/"))
                .map(str::to_string)
        } else {
            None
        };
        let (response, resumed) = loop {
            let ranged = resume_etag.clone();
            let response = self
                .send(|| {
                    let mut builder = self.request(Method::GET, url.clone());
                    if let Some(etag) = &ranged {
                        builder = builder
                            .header("Range", format!("bytes={offset}-"))
                            .header("If-Range", etag.as_str());
                    }
                    Ok(builder)
                })
                .await?;
            match response.status() {
                StatusCode::PARTIAL_CONTENT if ranged.is_some() => {
                    let starts_at = response
                        .headers()
                        .get("Content-Range")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("bytes "))
                        .and_then(|v| v.split('-').next())
                        .and_then(|v| v.trim().parse::<u64>().ok());
                    if starts_at != Some(offset) {
                        return Err(RemoteError::Protocol("Content-Range does not match".into()));
                    }
                    break (response, true);
                }
                StatusCode::OK => break (response, false),
                // The file shrank under us: fetch it again from the start.
                StatusCode::RANGE_NOT_SATISFIABLE if ranged.is_some() => resume_etag = None,
                StatusCode::NOT_FOUND => return Err(RemoteError::NotFound),
                status => return Err(status_error(status)),
            }
        };
        if !resumed && offset > 0 {
            sink.restart()?;
        }
        let mut total = if resumed { offset } else { 0 };
        if let Some(length) = response.content_length() {
            if total + length > max_bytes {
                return Err(RemoteError::TooLarge {
                    size: total + length,
                    cap: max_bytes,
                });
            }
        }
        let mut response = response;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    total += chunk.len() as u64;
                    if total > max_bytes {
                        return Err(RemoteError::TooLarge {
                            size: total,
                            cap: max_bytes,
                        });
                    }
                    sink.write(&chunk)?;
                }
                Ok(None) => break,
                Err(error) => return Err(RemoteError::Interrupted(describe(&error))),
            }
        }
        Ok(GetOutcome { resumed })
    }

    async fn put(&self, path: &str, body: UploadBody, expect: Expect) -> RemoteResult<RemoteEntry> {
        let direct = match self.upload_mode {
            UploadMode::Direct => true,
            UploadMode::TempThenMove => {
                expect != Expect::Absent && self.move_overwrite_refused.load(Ordering::Relaxed)
            }
        };
        if direct {
            self.put_direct(path, &body, &expect).await?;
        } else if !self.put_via_temp(path, &body, &expect).await? {
            log::info!(
                "[sync/webdav] server refuses MOVE onto an existing file; replacing files directly"
            );
            self.move_overwrite_refused.store(true, Ordering::Relaxed);
            self.put_direct(path, &body, &expect).await?;
        }
        self.stat(path)
            .await?
            .ok_or_else(|| RemoteError::Protocol(format!("{path} missing right after upload")))
    }

    async fn delete(&self, path: &str, expect: Expect) -> RemoteResult<()> {
        if let Expect::Fingerprint(_) = expect {
            match self.check(path, &expect).await {
                Ok(()) => {}
                // Already gone is what the caller wanted.
                Err(RemoteError::Precondition(_)) if self.stat(path).await?.is_none() => {
                    return Ok(())
                }
                Err(error) => return Err(error),
            }
        }
        self.delete_raw(path).await
    }

    fn is_own_leftover(&self, name: &str) -> bool {
        !self.temp_tag.is_empty()
            && name.starts_with('.')
            && name.contains(&format!(".up-{}-", self.temp_tag))
    }

    async fn ensure_dir(&self, dir: &str) -> RemoteResult<()> {
        let url = self.url(dir, true);
        let method = Method::from_bytes(b"MKCOL").expect("valid method");
        let response = self
            .send(|| Ok(self.request(method.clone(), url.clone())))
            .await?;
        match response.status() {
            status if status.is_success() => Ok(()),
            // 405: something already exists there. Make sure it is a folder.
            StatusCode::METHOD_NOT_ALLOWED => match self.propfind(dir, true, "0").await? {
                Some(listed) if listed.iter().any(|item| item.is_dir) => Ok(()),
                _ => Err(RemoteError::Protocol(format!(
                    "{dir} exists and is not a folder"
                ))),
            },
            status => Err(status_error(status)),
        }
    }
}

/// One `<response>` of a multistatus reply.
#[derive(Debug, Default)]
struct Listed {
    is_dir: bool,
    entry: Option<RemoteEntry>,
}

fn parse_multistatus(xml: &str) -> RemoteResult<Vec<Listed>> {
    #[derive(Clone, Copy, PartialEq)]
    enum Field {
        None,
        Href,
        Length,
        Etag,
        Modified,
    }
    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut out = Vec::new();
    let mut field = Field::None;
    let mut href = String::new();
    let mut length = String::new();
    let mut etag = String::new();
    let mut modified = String::new();
    let mut is_dir = false;
    let mut in_response = false;
    loop {
        let event = reader
            .read_event()
            .map_err(|e| RemoteError::Protocol(format!("PROPFIND reply: {e}")))?;
        let empty = matches!(event, XmlEvent::Empty(_));
        match event {
            XmlEvent::Start(tag) | XmlEvent::Empty(tag) => match tag.local_name().as_ref() {
                b"response" => {
                    in_response = true;
                    href.clear();
                    length.clear();
                    etag.clear();
                    modified.clear();
                    is_dir = false;
                }
                b"collection" if in_response => is_dir = true,
                b"href" if !empty => field = Field::Href,
                b"getcontentlength" if !empty => field = Field::Length,
                b"getetag" if !empty => field = Field::Etag,
                b"getlastmodified" if !empty => field = Field::Modified,
                _ => {}
            },
            XmlEvent::Text(text) => {
                let value = text
                    .decode()
                    .map_err(|e| RemoteError::Protocol(format!("PROPFIND reply: {e}")))?;
                push_field(
                    field,
                    &value,
                    &mut href,
                    &mut length,
                    &mut etag,
                    &mut modified,
                );
            }
            XmlEvent::CData(text) => {
                let value = text
                    .decode()
                    .map_err(|e| RemoteError::Protocol(format!("PROPFIND reply: {e}")))?;
                push_field(
                    field,
                    &value,
                    &mut href,
                    &mut length,
                    &mut etag,
                    &mut modified,
                );
            }
            XmlEvent::GeneralRef(reference) => {
                let resolved = match reference
                    .resolve_char_ref()
                    .map_err(|e| RemoteError::Protocol(format!("PROPFIND reply: {e}")))?
                {
                    Some(ch) => ch.to_string(),
                    None => match reference
                        .decode()
                        .map_err(|e| RemoteError::Protocol(format!("PROPFIND reply: {e}")))?
                        .as_ref()
                    {
                        "amp" => "&".into(),
                        "lt" => "<".into(),
                        "gt" => ">".into(),
                        "quot" => "\"".into(),
                        "apos" => "'".into(),
                        other => {
                            return Err(RemoteError::Protocol(format!(
                                "PROPFIND reply: unknown entity &{other};"
                            )))
                        }
                    },
                };
                push_field(
                    field,
                    &resolved,
                    &mut href,
                    &mut length,
                    &mut etag,
                    &mut modified,
                );
            }
            XmlEvent::End(tag) => match tag.local_name().as_ref() {
                b"href" | b"getcontentlength" | b"getetag" | b"getlastmodified" => {
                    field = Field::None
                }
                b"response" => {
                    in_response = false;
                    let entry = name_from_href(&href).map(|name| RemoteEntry {
                        name,
                        size: length.trim().parse().unwrap_or(0),
                        etag: Some(etag.trim().to_string()).filter(|v| !v.is_empty()),
                        modified: Some(modified.trim().to_string()).filter(|v| !v.is_empty()),
                    });
                    out.push(Listed { is_dir, entry });
                }
                _ => {}
            },
            XmlEvent::Eof => break,
            _ => {}
        }
    }

    fn push_field(
        field: Field,
        value: &str,
        href: &mut String,
        length: &mut String,
        etag: &mut String,
        modified: &mut String,
    ) {
        match field {
            Field::Href => href.push_str(value),
            Field::Length => length.push_str(value),
            Field::Etag => etag.push_str(value),
            Field::Modified => modified.push_str(value),
            Field::None => {}
        }
    }

    Ok(out)
}

/// Last path segment of an `href` (absolute URL or absolute path),
/// percent-decoded. `None` when there is no usable name.
fn name_from_href(href: &str) -> Option<String> {
    let href = href.trim();
    let path = match Url::parse(href) {
        Ok(url) => url.path().to_string(),
        Err(_) => href.split(['?', '#']).next().unwrap_or("").to_string(),
    };
    let last = path.trim_end_matches('/').rsplit('/').next()?;
    let name = percent_decode_str(last).decode_utf8().ok()?.into_owned();
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        None
    } else {
        Some(name)
    }
}

fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    headers
        .get("Retry-After")
        .and_then(|v: &HeaderValue| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

fn status_error(status: StatusCode) -> RemoteError {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => RemoteError::Auth,
        StatusCode::NOT_FOUND => RemoteError::NotFound,
        StatusCode::PRECONDITION_FAILED => RemoteError::Precondition("server refused".into()),
        StatusCode::INSUFFICIENT_STORAGE => RemoteError::Full,
        StatusCode::PAYLOAD_TOO_LARGE => RemoteError::TooLarge { size: 0, cap: 0 },
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => {
            RemoteError::Throttled { retry_after: None }
        }
        status if status.is_server_error() => RemoteError::Server(status.as_u16()),
        status => RemoteError::Protocol(format!("HTTP {}", status.as_u16())),
    }
}

/// An upload's connection dropping is an interruption, not "offline": the
/// server was reachable a moment ago.
fn upload_error(error: RemoteError) -> RemoteError {
    error
}

fn network_error(error: &reqwest::Error) -> RemoteError {
    let text = describe(error);
    if error.is_body() || error.is_decode() {
        RemoteError::Interrupted(text)
    } else {
        RemoteError::Offline(text)
    }
}

/// What kind of failure and its causes, without the URL (reqwest's own
/// message includes it and the address could hold something private).
fn describe(error: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut text = String::from(if error.is_timeout() {
        "timed out"
    } else if error.is_connect() {
        "could not connect"
    } else if error.is_body() {
        "body"
    } else {
        "request failed"
    });
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

async fn read_capped(mut response: Response, cap: usize) -> RemoteResult<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > cap {
                    return Err(RemoteError::Protocol("reply too large".into()));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(body),
            Err(error) => return Err(RemoteError::Interrupted(describe(&error))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_typical_multistatus_reply() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
 <D:response><D:href>/dav/Lantern/books/</D:href><D:propstat><D:prop>
   <D:resourcetype><D:collection/></D:resourcetype><D:getlastmodified>Wed, 03 Dec 2026 10:00:00 GMT</D:getlastmodified>
 </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
 <D:response><D:href>https://dav.example.com/dav/Lantern/books/Pride%20%26%20Prejudice%20%E5%82%B2%E6%85%A2.epub</D:href><D:propstat><D:prop>
   <D:resourcetype/><D:getcontentlength>12345</D:getcontentlength><D:getetag>"abc&amp;1"</D:getetag>
 </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
 <D:response><D:href>/dav/Lantern/books/no-etag.pdf</D:href><D:propstat><D:prop>
   <D:getcontentlength>7</D:getcontentlength><D:getlastmodified>Wed, 03 Dec 2026 10:00:01 GMT</D:getlastmodified>
 </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
 <D:propstat><D:prop><D:getetag/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>
</D:multistatus>"#;
        let listed = parse_multistatus(xml).unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed[0].is_dir);
        let book = listed[1].entry.as_ref().unwrap();
        assert!(!listed[1].is_dir);
        assert_eq!(book.name, "Pride & Prejudice 傲慢.epub");
        assert_eq!(book.size, 12345);
        assert_eq!(book.etag.as_deref(), Some("\"abc&1\""));
        let plain = listed[2].entry.as_ref().unwrap();
        assert_eq!(plain.etag, None);
        assert_eq!(plain.fingerprint(), "m:7:Wed, 03 Dec 2026 10:00:01 GMT");
    }

    #[test]
    fn hostile_hrefs_give_no_name() {
        assert_eq!(name_from_href("/dav/Lantern/logs/.."), None);
        assert_eq!(name_from_href("/dav/Lantern/logs/a%2Fb"), None);
        assert_eq!(name_from_href("/dav/Lantern/logs/a%5Cb"), None);
        assert_eq!(name_from_href(""), None);
        assert_eq!(name_from_href("/x/y.jsonl?z").as_deref(), Some("y.jsonl"));
    }

    #[test]
    fn debug_never_prints_the_password() {
        let config = WebDavConfig::new("https://dav.example.com/dav/", "me", "s3cret-pw");
        let printed = format!("{config:?}");
        assert!(!printed.contains("s3cret-pw"), "{printed}");
        let store = WebDavStore::new(config).unwrap();
        assert!(!format!("{store:?}").contains("s3cret-pw"));
    }

    #[test]
    fn refuses_plain_http_and_credentials_in_the_url() {
        let config = WebDavConfig::new("http://dav.example.com/", "me", "pw");
        assert!(matches!(
            WebDavStore::new(config),
            Err(RemoteError::Config(_))
        ));
        let mut config = WebDavConfig::new("http://dav.example.com/", "me", "pw");
        config.allow_plain_http = true;
        assert!(WebDavStore::new(config).is_ok());
        let config = WebDavConfig::new("https://me:pw@dav.example.com/", "me", "pw");
        assert!(matches!(
            WebDavStore::new(config),
            Err(RemoteError::Config(_))
        ));
        let config = WebDavConfig::new("ftp://dav.example.com/", "me", "pw");
        assert!(matches!(
            WebDavStore::new(config),
            Err(RemoteError::Config(_))
        ));
    }

    #[test]
    fn plain_http_to_this_device_needs_no_consent() {
        for url in [
            "http://127.0.0.1:5065/",
            "http://localhost/dav/",
            "http://[::1]:8080/",
        ] {
            assert!(
                WebDavStore::new(WebDavConfig::new(url, "me", "pw")).is_ok(),
                "{url}"
            );
        }
        for url in [
            "http://192.168.1.2/",
            "http://localhost.example.com/",
            "http://127.0.0.1.example.com/",
        ] {
            assert!(
                WebDavStore::new(WebDavConfig::new(url, "me", "pw")).is_err(),
                "{url}"
            );
        }
    }

    #[test]
    fn urls_encode_each_segment_under_the_root() {
        let store =
            WebDavStore::new(WebDavConfig::new("https://dav.example.com/dav", "me", "pw")).unwrap();
        assert_eq!(
            store.url("", true).as_str(),
            "https://dav.example.com/dav/Lantern/"
        );
        assert_eq!(
            store.url("logs", true).as_str(),
            "https://dav.example.com/dav/Lantern/logs/"
        );
        assert_eq!(
            store.url("books/A #1? 傲慢.epub", false).as_str(),
            "https://dav.example.com/dav/Lantern/books/A%20%231%3F%20%E5%82%B2%E6%85%A2.epub"
        );
    }

    #[test]
    fn nutstore_is_known_to_refuse_move_overwrite() {
        assert!(
            WebDavConfig::new("https://dav.jianguoyun.com/dav/", "u", "p").move_overwrite_refused
        );
        assert!(
            WebDavConfig::new("https://DAV.jianguoyun.com/dav", "u", "p").move_overwrite_refused
        );
        assert!(
            !WebDavConfig::new("https://dav.example.com/dav/", "u", "p").move_overwrite_refused
        );
        assert!(
            !WebDavConfig::new("https://dav.jianguoyun.com.evil.test/", "u", "p")
                .move_overwrite_refused
        );
    }
}
