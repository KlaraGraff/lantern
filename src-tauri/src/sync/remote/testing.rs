//! A small WebDAV server for tests, in process, with switches for the failures
//! the transfer program has to survive: throttling (429 with `Retry-After`),
//! the network going away, a connection cut part way through a download or an
//! upload, a listing that understates a file's size, and another writer
//! changing a file behind the client's back.
//!
//! It speaks the subset `webdav.rs` uses (PROPFIND depth 0/1, GET with Range
//! and If-Range, PUT with If-Match/If-None-Match, MKCOL, MOVE with Overwrite,
//! DELETE, Basic auth), one request per connection. It is not a conformance
//! reference: `remote_conformance` in `tests.rs` runs the same store calls
//! against a real server when `LANTERN_WEBDAV_TEST_URL` is set.

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const PREFIX: &str = "/dav/";
const SEGMENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'&');

#[derive(Debug, Clone)]
pub struct StoredFile {
    pub bytes: Vec<u8>,
    pub etag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Logged {
    pub method: String,
    /// Decoded path under the server root, e.g. `Lantern/logs/x.jsonl`.
    pub path: String,
    pub range: Option<String>,
    pub chunked: bool,
    pub status: u16,
}

#[derive(Debug, Default)]
struct Faults {
    offline: bool,
    throttle_next: u32,
    retry_after_secs: Option<u64>,
    cut_next_get_after: Option<usize>,
    cut_next_put_after: Option<usize>,
    cut_puts: u32,
    understate: BTreeMap<String, u64>,
    /// Behave like 坚果云: MOVE onto an existing file is 409 whatever
    /// `Overwrite` says, and `If-None-Match: *` on PUT is ignored.
    nutstore_quirks: bool,
    /// PUTs whose path contains the key are answered with the status.
    reject_puts: BTreeMap<String, u16>,
}

#[derive(Default)]
struct Shared {
    files: Mutex<BTreeMap<String, StoredFile>>,
    dirs: Mutex<BTreeSet<String>>,
    faults: Mutex<Faults>,
    log: Mutex<Vec<Logged>>,
    counter: AtomicU64,
    auth: String,
}

pub struct DavServer {
    addr: SocketAddr,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for DavServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub const USER: &str = "reader";
pub const PASSWORD: &str = "app-password-123";

impl DavServer {
    pub async fn start() -> DavServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shared = Arc::new(Shared {
            auth: format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(format!("{USER}:{PASSWORD}"))
            ),
            ..Shared::default()
        });
        shared.dirs.lock().unwrap().insert(String::new());
        let accept = shared.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let shared = accept.clone();
                tokio::spawn(async move {
                    let _ = serve(stream, shared).await;
                });
            }
        });
        DavServer { addr, shared, task }
    }

    pub fn url(&self) -> String {
        format!("http://{}{PREFIX}", self.addr)
    }

    pub fn set_offline(&self, offline: bool) {
        self.shared.faults.lock().unwrap().offline = offline;
    }

    /// The next `n` requests get 429, with `Retry-After` when given.
    pub fn throttle_next(&self, n: u32, retry_after_secs: Option<u64>) {
        let mut faults = self.shared.faults.lock().unwrap();
        faults.throttle_next = n;
        faults.retry_after_secs = retry_after_secs;
    }

    /// The next GET sends this many body bytes, then drops the connection.
    pub fn cut_next_get_after(&self, bytes: usize) {
        self.shared.faults.lock().unwrap().cut_next_get_after = Some(bytes);
    }

    /// The next `times` PUTs read this many body bytes, then drop the
    /// connection.
    pub fn cut_puts_after(&self, bytes: usize, times: u32) {
        let mut faults = self.shared.faults.lock().unwrap();
        faults.cut_next_put_after = Some(bytes);
        faults.cut_puts = times;
    }

    /// Switch the 坚果云 behaviour on (see `Faults::nutstore_quirks`).
    pub fn nutstore_quirks(&self, on: bool) {
        self.shared.faults.lock().unwrap().nutstore_quirks = on;
    }

    /// Every PUT whose path contains `fragment` is answered with `status`
    /// (413 for "too large for this drive"), until cleared with `None`.
    pub fn reject_puts(&self, fragment: &str, status: Option<u16>) {
        let mut faults = self.shared.faults.lock().unwrap();
        match status {
            Some(status) => faults.reject_puts.insert(fragment.to_string(), status),
            None => faults.reject_puts.remove(fragment),
        };
    }

    /// Listings report `size` for `path` whatever the file really holds.
    pub fn understate(&self, path: &str, size: u64) {
        self.shared
            .faults
            .lock()
            .unwrap()
            .understate
            .insert(path.to_string(), size);
    }

    /// Write a file as another client would (new etag).
    pub fn put_file(&self, path: &str, bytes: &[u8]) {
        let etag = self.shared.next_etag();
        let mut dirs = self.shared.dirs.lock().unwrap();
        let mut parent = String::new();
        for segment in path
            .split('/')
            .rev()
            .skip(1)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            if !parent.is_empty() {
                parent.push('/');
            }
            parent.push_str(segment);
            dirs.insert(parent.clone());
        }
        self.shared.files.lock().unwrap().insert(
            path.to_string(),
            StoredFile {
                bytes: bytes.to_vec(),
                etag,
            },
        );
    }

    pub fn file(&self, path: &str) -> Option<Vec<u8>> {
        self.shared
            .files
            .lock()
            .unwrap()
            .get(path)
            .map(|f| f.bytes.clone())
    }

    pub fn remove(&self, path: &str) {
        self.shared.files.lock().unwrap().remove(path);
        let mut dirs = self.shared.dirs.lock().unwrap();
        if dirs.remove(path) {
            let prefix = format!("{path}/");
            dirs.retain(|d| !d.starts_with(&prefix));
            self.shared
                .files
                .lock()
                .unwrap()
                .retain(|f, _| !f.starts_with(&prefix));
        }
    }

    pub fn paths(&self) -> Vec<String> {
        self.shared.files.lock().unwrap().keys().cloned().collect()
    }

    pub fn requests(&self) -> Vec<Logged> {
        self.shared.log.lock().unwrap().clone()
    }

    pub fn clear_requests(&self) {
        self.shared.log.lock().unwrap().clear();
    }
}

impl Shared {
    fn next_etag(&self) -> String {
        format!("\"{}\"", self.counter.fetch_add(1, Ordering::SeqCst) + 1)
    }

    fn record(&self, method: &str, path: &str, range: Option<String>, chunked: bool, status: u16) {
        self.log.lock().unwrap().push(Logged {
            method: method.to_string(),
            path: path.to_string(),
            range,
            chunked,
            status,
        });
    }
}

struct Request {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
}

fn decode_path(target: &str) -> Option<String> {
    let path = if let Some(rest) = target.strip_prefix("http://") {
        &rest[rest.find('/')?..]
    } else {
        target
    };
    let path = path.split('?').next()?;
    let rest = path
        .strip_prefix(PREFIX)
        .or_else(|| (path == "/dav").then_some(""))?;
    let decoded = percent_decode_str(rest).decode_utf8().ok()?.into_owned();
    Some(decoded.trim_end_matches('/').to_string())
}

fn encode_path(path: &str, dir: bool) -> String {
    let mut out = PREFIX.to_string();
    if !path.is_empty() {
        let segments: Vec<String> = path
            .split('/')
            .map(|s| utf8_percent_encode(s, SEGMENT).to_string())
            .collect();
        out.push_str(&segments.join("/"));
        if dir {
            out.push('/');
        }
    }
    out
}

async fn read_head(stream: &mut TcpStream, buf: &mut Vec<u8>) -> std::io::Result<Option<usize>> {
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok(Some(pos + 4));
        }
        if buf.len() > 64 * 1024 {
            return Ok(None);
        }
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// Read the request body. `None` when the connection should be dropped
/// (an injected cut, or the client went away).
async fn read_body(
    stream: &mut TcpStream,
    mut buf: Vec<u8>,
    headers: &BTreeMap<String, String>,
    cut_after: Option<usize>,
) -> std::io::Result<Option<(Vec<u8>, bool)>> {
    let mut chunk = [0u8; 16 * 1024];
    if headers
        .get("transfer-encoding")
        .is_some_and(|v| v.contains("chunked"))
    {
        let mut body = Vec::new();
        loop {
            let Some(line_end) = buf.windows(2).position(|w| w == b"\r\n") else {
                let n = stream.read(&mut chunk).await?;
                if n == 0 {
                    return Ok(None);
                }
                buf.extend_from_slice(&chunk[..n]);
                continue;
            };
            let size_text = String::from_utf8_lossy(&buf[..line_end]).to_string();
            let size =
                usize::from_str_radix(size_text.split(';').next().unwrap().trim(), 16).unwrap_or(0);
            while buf.len() < line_end + 2 + size + 2 {
                let n = stream.read(&mut chunk).await?;
                if n == 0 {
                    return Ok(None);
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            if size == 0 {
                return Ok(Some((body, true)));
            }
            body.extend_from_slice(&buf[line_end + 2..line_end + 2 + size]);
            buf.drain(..line_end + 2 + size + 2);
            if cut_after.is_some_and(|cut| body.len() >= cut) {
                return Ok(None);
            }
        }
    }
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < length {
        if cut_after.is_some_and(|cut| buf.len() >= cut) {
            return Ok(None);
        }
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    if cut_after.is_some() {
        return Ok(None);
    }
    buf.truncate(length);
    Ok(Some((buf, false)))
}

async fn respond(
    stream: &mut TcpStream,
    status: u16,
    headers: &[(&str, String)],
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        206 => "Partial Content",
        207 => "Multi-Status",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        412 => "Precondition Failed",
        416 => "Range Not Satisfiable",
        429 => "Too Many Requests",
        _ => "Other",
    };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn serve(mut stream: TcpStream, shared: Arc<Shared>) -> std::io::Result<()> {
    if shared.faults.lock().unwrap().offline {
        return Ok(()); // drop the connection unanswered
    }
    let mut buf = Vec::new();
    let Some(head_len) = read_head(&mut stream, &mut buf).await? else {
        return Ok(());
    };
    let head = String::from_utf8_lossy(&buf[..head_len]).to_string();
    let rest = buf[head_len..].to_vec();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let target = first.next().unwrap_or("").to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let Some(path) = decode_path(&target) else {
        return respond(&mut stream, 404, &[], b"").await;
    };
    let request = Request {
        method,
        path,
        headers,
    };
    let range = request.headers.get("range").cloned();

    let (throttled, retry_after) = {
        let mut faults = shared.faults.lock().unwrap();
        if faults.throttle_next > 0 {
            faults.throttle_next -= 1;
            (true, faults.retry_after_secs)
        } else {
            (false, None)
        }
    };
    if throttled {
        // Take the body first, like a real drive behind a proxy: answering
        // before it is read makes some systems (Windows) reset the
        // connection, and the client would see that instead of the 429.
        if request.method == "PUT" {
            let _ = read_body(&mut stream, rest.clone(), &request.headers, None).await;
        }
        shared.record(&request.method, &request.path, range, false, 429);
        let headers: Vec<(&str, String)> = retry_after
            .map(|s| ("Retry-After", s.to_string()))
            .into_iter()
            .collect();
        return respond(&mut stream, 429, &headers, b"").await;
    }
    if request.headers.get("authorization") != Some(&shared.auth) {
        shared.record(&request.method, &request.path, range, false, 401);
        return respond(
            &mut stream,
            401,
            &[("WWW-Authenticate", "Basic realm=\"dav\"".into())],
            b"",
        )
        .await;
    }

    let cut_put = if request.method == "PUT" {
        let mut faults = shared.faults.lock().unwrap();
        if faults.cut_puts > 0 {
            faults.cut_puts -= 1;
            faults.cut_next_put_after
        } else {
            None
        }
    } else {
        None
    };
    let Some((body, chunked)) = read_body(&mut stream, rest, &request.headers, cut_put).await?
    else {
        shared.record(&request.method, &request.path, range, false, 0);
        return Ok(());
    };

    match request.method.as_str() {
        "PROPFIND" => {
            let depth = request
                .headers
                .get("depth")
                .cloned()
                .unwrap_or_else(|| "1".into());
            let xml = propfind_xml(&shared, &request.path, &depth);
            match xml {
                Some(xml) => {
                    shared.record("PROPFIND", &request.path, None, false, 207);
                    respond(
                        &mut stream,
                        207,
                        &[("Content-Type", "application/xml".into())],
                        xml.as_bytes(),
                    )
                    .await
                }
                None => {
                    shared.record("PROPFIND", &request.path, None, false, 404);
                    respond(&mut stream, 404, &[], b"").await
                }
            }
        }
        "GET" | "HEAD" => {
            let Some(file) = shared.files.lock().unwrap().get(&request.path).cloned() else {
                shared.record(&request.method, &request.path, range, false, 404);
                return respond(&mut stream, 404, &[], b"").await;
            };
            let if_range_ok = request
                .headers
                .get("if-range")
                .is_none_or(|tag| tag == &file.etag);
            let start = range
                .as_deref()
                .and_then(|r| r.strip_prefix("bytes="))
                .and_then(|r| r.strip_suffix('-'))
                .and_then(|r| r.parse::<usize>().ok())
                .filter(|_| if_range_ok);
            let (status, slice, mut headers) = match start {
                Some(start) if start >= file.bytes.len() => {
                    shared.record(&request.method, &request.path, range, false, 416);
                    return respond(&mut stream, 416, &[], b"").await;
                }
                Some(start) => (
                    206,
                    &file.bytes[start..],
                    vec![(
                        "Content-Range",
                        format!(
                            "bytes {start}-{}/{}",
                            file.bytes.len() - 1,
                            file.bytes.len()
                        ),
                    )],
                ),
                None => (200, &file.bytes[..], vec![]),
            };
            headers.push(("ETag", file.etag.clone()));
            shared.record(&request.method, &request.path, range, false, status);
            let cut = if request.method == "GET" {
                shared.faults.lock().unwrap().cut_next_get_after.take()
            } else {
                None
            };
            if let Some(cut) = cut {
                let mut head = format!(
                    "HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\n",
                    slice.len()
                );
                for (name, value) in &headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str("\r\n");
                stream.write_all(head.as_bytes()).await?;
                stream.write_all(&slice[..cut.min(slice.len())]).await?;
                stream.flush().await?;
                return Ok(()); // dropped mid-body
            }
            let body = if request.method == "HEAD" {
                &[][..]
            } else {
                slice
            };
            respond(&mut stream, status, &headers, body).await
        }
        "PUT" => {
            let rejected = {
                let faults = shared.faults.lock().unwrap();
                faults
                    .reject_puts
                    .iter()
                    .find(|(fragment, _)| request.path.contains(fragment.as_str()))
                    .map(|(_, status)| *status)
            };
            if let Some(status) = rejected {
                shared.record("PUT", &request.path, None, chunked, status);
                return respond(&mut stream, status, &[], b"").await;
            }
            let parent = request
                .path
                .rsplit_once('/')
                .map(|(p, _)| p.to_string())
                .unwrap_or_default();
            let parent_exists = shared.dirs.lock().unwrap().contains(&parent);
            let (status, etag) = if !parent_exists {
                (409, None)
            } else {
                let mut files = shared.files.lock().unwrap();
                let current = files.get(&request.path);
                let failed = match (
                    request.headers.get("if-match"),
                    request.headers.get("if-none-match"),
                ) {
                    (Some(tag), _) => current.is_none_or(|f| &f.etag != tag),
                    (_, Some(star)) if star == "*" => {
                        current.is_some() && !shared.faults.lock().unwrap().nutstore_quirks
                    }
                    _ => false,
                };
                if failed {
                    (412, None)
                } else {
                    let existed = current.is_some();
                    let etag = shared.next_etag();
                    files.insert(
                        request.path.clone(),
                        StoredFile {
                            bytes: body,
                            etag: etag.clone(),
                        },
                    );
                    (if existed { 204 } else { 201 }, Some(etag))
                }
            };
            shared.record("PUT", &request.path, None, chunked, status);
            let headers: Vec<(&str, String)> = etag.map(|e| ("ETag", e)).into_iter().collect();
            respond(&mut stream, status, &headers, b"").await
        }
        "MKCOL" => {
            let parent = request
                .path
                .rsplit_once('/')
                .map(|(p, _)| p.to_string())
                .unwrap_or_default();
            let status = {
                let is_file = shared.files.lock().unwrap().contains_key(&request.path);
                let mut dirs = shared.dirs.lock().unwrap();
                if dirs.contains(&request.path) || is_file {
                    405
                } else if !dirs.contains(&parent) {
                    409
                } else {
                    dirs.insert(request.path.clone());
                    201
                }
            };
            shared.record("MKCOL", &request.path, None, false, status);
            respond(&mut stream, status, &[], b"").await
        }
        "MOVE" => {
            let destination = request
                .headers
                .get("destination")
                .and_then(|d| decode_path(d));
            let overwrite = request.headers.get("overwrite").is_none_or(|v| v != "F");
            let quirks = shared.faults.lock().unwrap().nutstore_quirks;
            let status = {
                let mut files = shared.files.lock().unwrap();
                match destination {
                    None => 400,
                    Some(_) if !files.contains_key(&request.path) => 404,
                    Some(dest) if files.contains_key(&dest) && quirks => 409,
                    Some(dest) if files.contains_key(&dest) && !overwrite => 412,
                    Some(dest) => {
                        let existed = files.contains_key(&dest);
                        let mut file = files.remove(&request.path).unwrap();
                        file.etag = shared.next_etag();
                        files.insert(dest, file);
                        if existed {
                            204
                        } else {
                            201
                        }
                    }
                }
            };
            shared.record("MOVE", &request.path, None, false, status);
            respond(&mut stream, status, &[], b"").await
        }
        "DELETE" => {
            let existed = shared.files.lock().unwrap().contains_key(&request.path)
                || shared.dirs.lock().unwrap().contains(&request.path);
            let status = if existed {
                DavServer::remove_in(&shared, &request.path);
                204
            } else {
                404
            };
            shared.record("DELETE", &request.path, None, false, status);
            respond(&mut stream, status, &[], b"").await
        }
        _ => {
            shared.record(&request.method, &request.path, None, false, 405);
            respond(&mut stream, 405, &[], b"").await
        }
    }
}

fn propfind_xml(shared: &Shared, path: &str, depth: &str) -> Option<String> {
    let files = shared.files.lock().unwrap();
    let dirs = shared.dirs.lock().unwrap();
    let understate = shared.faults.lock().unwrap().understate.clone();
    let file_xml = |path: &str, f: &StoredFile| {
        let size = understate
            .get(path)
            .copied()
            .unwrap_or(f.bytes.len() as u64);
        format!(
            "<d:response><d:href>{}</d:href><d:propstat><d:prop><d:resourcetype/>\
             <d:getcontentlength>{size}</d:getcontentlength><d:getetag>{}</d:getetag>\
             <d:getlastmodified>Wed, 03 Dec 2026 10:00:00 GMT</d:getlastmodified>\
             </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            encode_path(path, false),
            f.etag.replace('"', "&quot;")
        )
    };
    let dir_xml = |path: &str| {
        format!(
            "<d:response><d:href>{}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>\
             </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
            encode_path(path, true)
        )
    };
    let mut xml =
        String::from(r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">"#);
    if let Some(file) = files.get(path) {
        xml.push_str(&file_xml(path, file));
    } else if dirs.contains(path) {
        xml.push_str(&dir_xml(path));
        if depth != "0" {
            let prefix = if path.is_empty() {
                String::new()
            } else {
                format!("{path}/")
            };
            for (child, file) in files.iter() {
                if let Some(name) = child.strip_prefix(&prefix) {
                    if !name.contains('/') {
                        xml.push_str(&file_xml(child, file));
                    }
                }
            }
            for dir in dirs.iter() {
                if let Some(name) = dir.strip_prefix(&prefix) {
                    if !name.is_empty() && !name.contains('/') {
                        xml.push_str(&dir_xml(dir));
                    }
                }
            }
        }
    } else {
        return None;
    }
    xml.push_str("</d:multistatus>");
    Some(xml)
}

impl DavServer {
    fn remove_in(shared: &Shared, path: &str) {
        shared.files.lock().unwrap().remove(path);
        let mut dirs = shared.dirs.lock().unwrap();
        if dirs.remove(path) {
            let prefix = format!("{path}/");
            dirs.retain(|d| !d.starts_with(&prefix));
            shared
                .files
                .lock()
                .unwrap()
                .retain(|f, _| !f.starts_with(&prefix));
        }
    }
}
