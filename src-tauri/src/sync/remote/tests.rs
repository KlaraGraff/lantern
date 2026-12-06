//! Transfer program against the in-process WebDAV server (`testing.rs`): two
//! simulated devices syncing through it, and every failure package 1 has to
//! survive. Each device is a temporary local sync folder plus app folder.

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::TempDir;
use uuid::Uuid;

use super::paths::MAX_MANIFEST_BYTES;
use super::relay;
use super::runner::{self, RunnerConfig};
use super::store::{Expect, RemoteError, RemoteStore, UploadBody};
use super::testing::{DavServer, PASSWORD, USER};
use super::transfer::{AlsoOwned, RelayConfig, RelayRole, Transfer, TransferConfig};
use super::webdav::{RetryPolicy, UploadMode, WebDavConfig, WebDavStore};
use crate::db::Db;
use crate::sync::events::{BookImportPayload, EventBody};
use crate::sync::log::{EventLog, MAX_LOG_FILE_BYTES};
use crate::sync::replay::ReplayEngine;

const A: &str = "aaaaaaaa-0000-4000-8000-00000000000a";
const B: &str = "bbbbbbbb-0000-4000-8000-00000000000b";

fn config(server: &DavServer) -> WebDavConfig {
    let mut config = WebDavConfig::new(&server.url(), USER, PASSWORD);
    config.allow_plain_http = true;
    config.retry = RetryPolicy {
        attempts: 4,
        base_delay: Duration::from_millis(5),
        max_delay: Duration::from_millis(50),
    };
    config
}

fn store(server: &DavServer) -> WebDavStore {
    WebDavStore::new(config(server)).unwrap()
}

struct Device {
    _dir: TempDir,
    uuid: Uuid,
    data: PathBuf,
    transfer: Transfer<WebDavStore>,
}

impl Device {
    fn new(server: &DavServer, uuid: &str, download_books: bool) -> Device {
        Device::with_config(config(server), uuid, download_books)
    }

    fn with_config(config: WebDavConfig, uuid: &str, download_books: bool) -> Device {
        Device::with_options(config, uuid, download_books, None)
    }

    fn with_options(
        config: WebDavConfig,
        uuid: &str,
        download_books: bool,
        also_owned: Option<AlsoOwned>,
    ) -> Device {
        Device::build(config, uuid, download_books, also_owned, None)
    }

    /// An Apple device with both switches on: its folder stands for the
    /// iCloud folder.
    fn relay(server: &DavServer, uuid: &str, platform: &str) -> Device {
        let relay = RelayConfig {
            name: format!("relay {platform}"),
            platform: platform.to_string(),
        };
        Device::build(config(server), uuid, true, None, Some(relay))
    }

    fn build(
        config: WebDavConfig,
        uuid: &str,
        download_books: bool,
        also_owned: Option<AlsoOwned>,
        relay: Option<RelayConfig>,
    ) -> Device {
        let dir = TempDir::new().unwrap();
        // A drive device's folder has the cloud-drive folder's name, so the
        // manifests it writes say so; a relay's stands for the iCloud one.
        let data = dir.path().join(if relay.is_some() {
            "icloud"
        } else {
            crate::sync::migration::WEBDAV_DIR_NAME
        });
        fs::create_dir_all(&data).unwrap();
        let account = config.account_key();
        let transfer = Transfer::new(
            WebDavStore::new(config).unwrap(),
            TransferConfig {
                device_uuid: Uuid::parse_str(uuid).unwrap(),
                data_dir: data.clone(),
                state_path: dir.path().join("local").join("remote-sync-state.json"),
                account,
                download_books,
                upload_books: true,
                also_owned,
                relay,
            },
        );
        Device {
            _dir: dir,
            uuid: Uuid::parse_str(uuid).unwrap(),
            data,
            transfer,
        }
    }

    fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.data.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        fs::read(self.data.join(rel)).ok()
    }

    fn log_rel(&self) -> String {
        format!("logs/{}.jsonl", self.uuid)
    }
}

fn remote(rel: &str) -> String {
    format!("Lantern/{rel}")
}

/// A database the way the replay tests build one.
fn test_db(dir: &std::path::Path) -> Db {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    Db::run_migrations_on(&conn).unwrap();
    crate::db::register_unicode_lower(&conn).unwrap();
    let conn = Arc::new(crate::db::ConnMutex::new(conn));
    Db {
        read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
        conn,
        data_dir: Arc::new(Mutex::new(dir.to_path_buf())),
        local_dir: Arc::new(Mutex::new(dir.to_path_buf())),
    }
}

fn import(id: &str, file: &str) -> EventBody {
    EventBody::BookImport(BookImportPayload {
        id: id.into(),
        title: format!("Book {id}"),
        author: "Author".into(),
        description: None,
        cover_path: None,
        file_path: file.into(),
        format: "epub".into(),
        source_format: None,
        render_format: None,
        source_file_path: None,
        source_sha256: None,
        conversion_version: 0,
        genre: None,
        pages: Some(100),
    })
}

fn book_titles(db: &Db) -> Vec<String> {
    let conn = db.conn.lock().unwrap();
    let mut stmt = conn.prepare("SELECT id FROM books ORDER BY id").unwrap();
    stmt.query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_devices_sync_each_other_through_webdav() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);

    // Device A: a book with a non-ASCII file name, its cover, and the event.
    let book_rel = "books/傲慢与偏见 & more_aaaaaaaa.epub";
    a.write(book_rel, b"epub bytes from A");
    a.write("covers/book-a.0123.img", b"cover A");
    let a_log = Arc::new(EventLog::open(&a.data.join(a.log_rel()), A, false).unwrap());
    a_log
        .append(import("book-a", book_rel), 1_700_000_000_000)
        .unwrap();
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();

    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded.len(), 4, "{report:?}");
    assert_eq!(
        server.file(&remote(book_rel)).unwrap(),
        b"epub bytes from A"
    );

    // Device B brings it down and its engine replays it.
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.downloaded.len(), 4, "{report:?}");
    assert_eq!(b.read(book_rel).unwrap(), b"epub bytes from A");
    let b_db = test_db(&b.data);
    let b_log = Arc::new(EventLog::open(&b.data.join(b.log_rel()), B, false).unwrap());
    let b_engine = ReplayEngine::new(b.data.clone(), B.to_string(), b_log.clone());
    b_engine.tick(&b_db).unwrap();
    assert_eq!(book_titles(&b_db), vec!["book-a"]);

    // Device B writes back; A receives it.
    b_log
        .append(import("book-b", "books/b.epub"), 1_700_000_000_100)
        .unwrap();
    b.write("books/b.epub", b"epub bytes from B");
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.contains(&b.log_rel()), "{report:?}");
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.downloaded.contains(&b.log_rel()), "{report:?}");
    assert_eq!(a.read("books/b.epub").unwrap(), b"epub bytes from B");
    let a_db = test_db(&a.data);
    let a_engine = ReplayEngine::new(a.data.clone(), A.to_string(), a_log);
    a_engine.tick(&a_db).unwrap();
    // A replays its own log too (that is how a reinstalled device recovers).
    assert_eq!(book_titles(&a_db), vec!["book-a", "book-b"]);

    // The tick rewrote A's manifest (its last-seen time); that goes up at
    // most every MANIFEST_MIN_INTERVAL, so not yet.
    let report = a.transfer.run_pass().await.unwrap();
    assert!(
        !report.uploaded.contains(&format!("devices/{A}.json")),
        "{report:?}"
    );

    // Nothing changed since: a quiet pass on each side moves nothing.
    for device in [&mut a, &mut b] {
        let report = device.transfer.run_pass().await.unwrap();
        assert!(!report.changed_anything(), "{report:?}");
    }
}

/// An imported export (package 12) sits in the sync folder as a snapshot
/// named after a derived id. The device that imported it is its only writer:
/// it goes up from there, comes down everywhere else, and a change made to it
/// elsewhere stops the importer's uploads like any own file.
#[tokio::test]
async fn files_claimed_as_own_follow_the_own_file_rules() {
    const IMPORTED: &str = "cccccccc-0000-4000-8000-00000000000c";
    let server = DavServer::start().await;
    let claimed = Uuid::parse_str(IMPORTED).unwrap();
    let owns = AlsoOwned::new(move |id: &Uuid| *id == claimed);
    let mut a = Device::with_options(config(&server), A, true, Some(owns));
    let mut b = Device::new(&server, B, true);
    let rel = format!("logs/{IMPORTED}.snapshot.json");

    a.write(&rel, b"{\"v\":1}");
    a.transfer.run_pass().await.unwrap();
    b.transfer.run_pass().await.unwrap();
    assert_eq!(b.read(&rel).unwrap(), b"{\"v\":1}");

    // Changed on the drive by someone else: A does not overwrite it.
    server.put_file(&remote(&rel), b"{\"v\":\"elsewhere\"}");
    a.write(&rel, b"{\"v\":2}");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict.as_deref(), Some(rel.as_str()));
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        b"{\"v\":\"elsewhere\"}"
    );
}

#[tokio::test]
async fn a_quiet_pass_lists_only_logs_and_devices() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write("covers/x.1.img", b"c");
    a.transfer.run_pass().await.unwrap();
    server.clear_requests();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.listed_dirs, vec!["logs", "devices"]);
    let requests = server.requests();
    assert_eq!(requests.len(), 2, "{requests:?}");
    assert!(requests.iter().all(|r| r.method == "PROPFIND"));

    // A local content change brings the content folders back in.
    a.write("covers/y.2.img", b"d");
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.listed_dirs.contains(&"covers"));
    assert_eq!(report.uploaded, vec!["covers/y.2.img"]);
}

#[tokio::test]
async fn snapshot_goes_up_before_its_log_and_covers_before_both() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"{\"line\":1}\n");
    a.write(&format!("logs/{A}.snapshot.json"), b"{}");
    a.write("covers/x.1.img", b"c");
    a.transfer.run_pass().await.unwrap();
    let moves: Vec<String> = server
        .requests()
        .into_iter()
        .filter(|r| r.method == "MOVE")
        .map(|r| r.path)
        .collect();
    let at = |needle: &str| moves.iter().position(|p| p.contains(needle)).unwrap();
    assert!(at(".x.1.img") < at(".snapshot.json"), "{moves:?}");
    assert!(at(".snapshot.json") < at(".jsonl"), "{moves:?}");
    // Uploads never show up half-written: no PUT targets a visible name.
    assert!(server
        .requests()
        .iter()
        .filter(|r| r.method == "PUT")
        .all(|r| r.path.rsplit('/').next().unwrap().starts_with('.')));
    assert!(server.requests().iter().all(|r| !r.chunked));
}

/// A peer's snapshot lands here (renamed into place) before its log: with the
/// log first, a tick in between could move the watermark past the events the
/// snapshot carries.
#[tokio::test]
async fn a_peers_snapshot_comes_down_before_its_log() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, true);
    server.put_file(&format!("Lantern/logs/{A}.jsonl"), b"1\n");
    server.put_file(&format!("Lantern/logs/{A}.snapshot.json"), b"{}");
    server.put_file(&format!("Lantern/devices/{A}.json"), b"{}");
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.downloaded,
        vec![
            format!("logs/{A}.snapshot.json"),
            format!("logs/{A}.jsonl"),
            format!("devices/{A}.json")
        ]
    );
    let gets: Vec<String> = server
        .requests()
        .into_iter()
        .filter(|r| r.method == "GET")
        .map(|r| r.path)
        .collect();
    assert!(
        gets[0].ends_with(".snapshot.json") && gets[1].ends_with(".jsonl"),
        "{gets:?}"
    );
}

#[tokio::test]
async fn a_log_is_sent_in_whole_lines_only() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"{\"line\":1}\n{\"line\":2, \"half");
    a.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        b"{\"line\":1}\n"
    );
    a.write(&a.log_rel(), b"{\"line\":1}\n{\"line\":2}\n");
    a.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        b"{\"line\":1}\n{\"line\":2}\n"
    );
}

#[tokio::test]
async fn offline_pass_fails_and_the_next_one_catches_up() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();

    server.set_offline(true);
    a.write(&a.log_rel(), b"1\n2\n");
    a.write("covers/x.1.img", b"c");
    let error = a.transfer.run_pass().await.unwrap_err();
    assert!(matches!(error, RemoteError::Offline(_)), "{error:?}");
    assert!(error.is_transient());

    server.set_offline(false);
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
    assert_eq!(server.file("Lantern/covers/x.1.img").unwrap(), b"c");
    assert_eq!(report.uploaded.len(), 2, "{report:?}");
}

#[tokio::test]
async fn throttling_is_retried_and_then_reported() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n");
    server.throttle_next(2, Some(0));
    a.transfer.run_pass().await.unwrap();
    let throttled = server.requests().iter().filter(|r| r.status == 429).count();
    assert_eq!(throttled, 2);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n");

    // More 429s than the store's tries: the pass gives up and says why.
    server.throttle_next(100, None);
    a.write(&a.log_rel(), b"1\n2\n");
    let error = a.transfer.run_pass().await.unwrap_err();
    assert!(matches!(error, RemoteError::Throttled { .. }), "{error:?}");
    server.throttle_next(0, None);
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
}

#[tokio::test]
async fn retry_after_is_honoured_up_to_the_cap() {
    let server = DavServer::start().await;
    let mut config = config(&server);
    config.retry.max_delay = Duration::from_secs(5);
    let store = WebDavStore::new(config).unwrap();
    store.ensure_dir("").await.unwrap();
    server.throttle_next(1, Some(1));
    let started = std::time::Instant::now();
    store.list("").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(950),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn an_upload_cut_off_part_way_leaves_the_remote_copy_whole() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let first: Vec<u8> = (0..2000)
        .map(|i| format!("{{\"n\":{i}}}\n"))
        .collect::<String>()
        .into_bytes();
    a.write(&a.log_rel(), &first);
    a.transfer.run_pass().await.unwrap();

    let mut second = first.clone();
    second.extend_from_slice(b"{\"n\":\"more\"}\n");
    a.write(&a.log_rel(), &second);
    // One cut is retried by the store at once.
    server.cut_puts_after(4096, 1);
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), second);

    // Cut on every try: the pass gives up and the old copy stays whole.
    let mut third = second.clone();
    third.extend_from_slice(b"{\"n\":\"again\"}\n");
    a.write(&a.log_rel(), &third);
    server.cut_puts_after(4096, 100);
    let error = a.transfer.run_pass().await.unwrap_err();
    assert!(error.is_transient(), "{error:?}");
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        second,
        "readers still see the old log whole"
    );
    assert!(
        server
            .paths()
            .iter()
            .all(|p| !p.rsplit('/').next().unwrap().starts_with('.')),
        "no temporary file left behind: {:?}",
        server.paths()
    );

    server.cut_puts_after(0, 0);
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), third);
}

#[tokio::test]
async fn a_download_cut_off_part_way_resumes_where_it_stopped() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, true);
    let book: Vec<u8> = (0..1_000_000u32).map(|i| (i % 251) as u8).collect();
    server.put_file("Lantern/books/big_00000000.pdf", &book);

    server.cut_next_get_after(600_000);
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.failed,
        vec![(
            "books/big_00000000.pdf".to_string(),
            "interrupted".to_string()
        )]
    );
    assert!(
        b.read("books/big_00000000.pdf").is_none(),
        "nothing visible until complete"
    );

    server.clear_requests();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.resumed, vec!["books/big_00000000.pdf"]);
    assert_eq!(report.bytes_down, 400_000);
    assert_eq!(b.read("books/big_00000000.pdf").unwrap(), book);
    let get = server
        .requests()
        .into_iter()
        .find(|r| r.method == "GET")
        .unwrap();
    assert_eq!(get.range.as_deref(), Some("bytes=600000-"));
    assert_eq!(get.status, 206);

    // A part kept for a version that has since changed is thrown away.
    let newer: Vec<u8> = book.iter().rev().copied().collect();
    server.put_file("Lantern/books/big_00000000.pdf", &newer);
    b.transfer.list_everything_next_pass();
    server.cut_next_get_after(500_000);
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.failed.len(), 1, "{report:?}");
    let replaced: Vec<u8> = book.iter().map(|x| x.wrapping_add(1)).collect();
    server.put_file("Lantern/books/big_00000000.pdf", &replaced);
    b.transfer.run_pass().await.unwrap();
    assert_eq!(b.read("books/big_00000000.pdf").unwrap(), replaced);
}

#[tokio::test]
async fn an_own_file_changed_elsewhere_stops_own_uploads() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"mine 1\n");
    a.transfer.run_pass().await.unwrap();

    // Another install with the same device id writes A's log.
    server.put_file(&remote(&a.log_rel()), b"someone else\n");
    a.write(&a.log_rel(), b"mine 1\nmine 2\n");
    a.write("covers/x.1.img", b"c");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict.as_deref(), Some(a.log_rel().as_str()));
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        b"someone else\n",
        "not overwritten"
    );
    assert!(
        report.uploaded.contains(&"covers/x.1.img".to_string()),
        "shared files still move"
    );

    // Still paused on the next pass, for every own file.
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.own_conflict.is_some());
    assert!(report.uploaded.is_empty(), "{report:?}");

    // The user keeps this device's copy.
    a.transfer.take_over_own_files().unwrap();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        b"mine 1\nmine 2\n"
    );
}

#[tokio::test]
async fn a_lost_record_after_an_upload_is_not_taken_for_a_conflict() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();
    // Same bytes, new etag: what a crash between the upload and saving the
    // record looks like from the next pass.
    server.put_file(&remote(&a.log_rel()), b"1\n");
    a.write(&a.log_rel(), b"1\n2\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
}

#[tokio::test]
async fn oversize_files_are_not_fetched_and_reported_once() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, true);
    let big_log = vec![b'x'; MAX_LOG_FILE_BYTES as usize + 1];
    server.put_file(&format!("Lantern/logs/{A}.jsonl"), &big_log);

    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.refused,
        vec![(format!("logs/{A}.jsonl"), MAX_LOG_FILE_BYTES + 1)]
    );
    assert!(b.read(&format!("logs/{A}.jsonl")).is_none());
    assert!(
        server.requests().iter().all(|r| r.method != "GET"),
        "refused from the listing alone"
    );

    // A server that understates a size is caught while reading.
    server.put_file(
        &format!("Lantern/devices/{A}.json"),
        &vec![b'{'; MAX_MANIFEST_BYTES as usize + 10],
    );
    server.understate(&format!("Lantern/devices/{A}.json"), 100);
    let report = b.transfer.run_pass().await.unwrap();
    assert!(
        report
            .refused
            .iter()
            .any(|(p, _)| p == &format!("devices/{A}.json")),
        "{report:?}"
    );
    assert!(b.read(&format!("devices/{A}.json")).is_none());
    server.clear_requests();
    b.transfer.run_pass().await.unwrap();
    assert!(
        server.requests().iter().all(|r| r.method != "GET"),
        "not fetched again"
    );
}

/// Review P0-1, with the reviewer's steps: B's whole local sync folder is
/// wiped while its transfer record stays. Nothing may go from the drive; B
/// brings everything back down, its own files included.
#[tokio::test]
async fn a_wiped_local_folder_deletes_nothing_on_the_drive() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.write(&format!("logs/{A}.snapshot.json"), b"{}");
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();
    a.write("covers/x.1.img", b"c");
    a.write("books/x_11111111.epub", b"book");
    a.transfer.run_pass().await.unwrap();
    b.write(&b.log_rel(), b"b1\n");
    b.transfer.run_pass().await.unwrap();
    let before = server.paths();

    fs::remove_dir_all(&b.data).unwrap();
    b.transfer.list_everything_next_pass();
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.deleted_remote.is_empty(), "{report:?}");
    assert!(report.uploaded.is_empty(), "{report:?}");
    assert_eq!(server.paths(), before, "the drive is untouched");
    for rel in [
        a.log_rel(),
        format!("logs/{A}.snapshot.json"),
        format!("devices/{A}.json"),
        "covers/x.1.img".to_string(),
        "books/x_11111111.epub".to_string(),
        b.log_rel(),
    ] {
        assert!(b.read(&rel).is_some(), "{rel} came back: {report:?}");
    }
    assert_eq!(
        b.read(&b.log_rel()).unwrap(),
        b"b1\n",
        "own history restored"
    );
}

/// After a local reset the engine may write a new, shorter own log before the
/// transfer runs. That must not replace the history on the drive.
#[tokio::test]
async fn a_restarted_own_log_does_not_replace_the_history_on_the_drive() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n2\n");
    a.transfer.run_pass().await.unwrap();

    fs::remove_dir_all(&a.data).unwrap();
    a.write(&a.log_rel(), b"fresh\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict.as_deref(), Some(a.log_rel().as_str()));
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
}

/// Review P0-2, with the reviewer's steps: B's copy of A's log gets a new
/// modification time (and then new content). B fetches A's version again and
/// never uploads; once A's log is gone from the drive, B does not bring it
/// back.
#[tokio::test]
async fn a_peers_file_touched_here_is_fetched_again_never_uploaded() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();
    b.transfer.run_pass().await.unwrap();
    server.clear_requests();

    std::thread::sleep(Duration::from_millis(20));
    b.write(&a.log_rel(), b"1\n");
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.is_empty(), "{report:?}");
    assert_eq!(report.downloaded, vec![a.log_rel()]);

    b.write(&a.log_rel(), b"stale or damaged\n");
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.is_empty(), "{report:?}");
    assert_eq!(
        b.read(&a.log_rel()).unwrap(),
        b"1\n",
        "the owner's version wins"
    );

    server.remove(&remote(&a.log_rel()));
    std::thread::sleep(Duration::from_millis(20));
    b.write(&a.log_rel(), b"1\n");
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.is_empty(), "{report:?}");
    assert!(
        server.file(&remote(&a.log_rel())).is_none(),
        "not resurrected"
    );
    assert!(
        server.requests().iter().all(|r| r.method != "PUT"),
        "B never wrote A's files"
    );
}

/// Remote deletions come from the explicit queue only; a file missing on one
/// side is never taken for a deletion on the other (review P1-2), and another
/// device's files cannot be queued at all.
#[tokio::test]
async fn deletions_go_only_from_the_queue() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.write("covers/x.1.img", b"c");
    a.transfer.run_pass().await.unwrap();
    b.transfer.run_pass().await.unwrap();

    // Gone here without a request: fetched again, not deleted there.
    fs::remove_file(b.data.join("covers/x.1.img")).unwrap();
    b.transfer.list_everything_next_pass();
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.deleted_remote.is_empty());
    assert_eq!(report.downloaded, vec!["covers/x.1.img"]);

    // Another device's files cannot be queued.
    assert!(b.transfer.queue_remote_delete(&a.log_rel()).is_err());
    assert!(b
        .transfer
        .queue_remote_delete(&format!("devices/{A}.json"))
        .is_err());

    // Asked for: the engine removed a book's cover.
    fs::remove_file(b.data.join("covers/x.1.img")).unwrap();
    b.transfer.queue_remote_delete("covers/x.1.img").unwrap();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.deleted_remote, vec!["covers/x.1.img"]);
    assert!(server.file("Lantern/covers/x.1.img").is_none());
    assert!(server.file(&remote(&a.log_rel())).is_some());

    // Missing on the drive is not a deletion here either (an incomplete
    // listing looks the same). A keeps its copy and leaves the drive alone;
    // its engine removes the copy when it applies the tombstone.
    a.transfer.list_everything_next_pass();
    let report = a.transfer.run_pass().await.unwrap();
    assert!(!report.changed_anything(), "{report:?}");
    assert_eq!(a.read("covers/x.1.img").unwrap(), b"c");
    fs::remove_file(a.data.join("covers/x.1.img")).unwrap();
    a.transfer.list_everything_next_pass();
    let report = a.transfer.run_pass().await.unwrap();
    assert!(!report.changed_anything(), "{report:?}");
}

/// Too many queued deletions wait for the user; only the deletions wait,
/// everything else keeps syncing, and the queued files are not fetched back.
#[tokio::test]
async fn many_queued_deletions_wait_for_confirmation() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    for i in 0..7 {
        a.write(&format!("covers/x.{i}.img"), b"c");
    }
    a.transfer.run_pass().await.unwrap();
    for i in 0..7 {
        fs::remove_file(a.data.join(format!("covers/x.{i}.img"))).unwrap();
        a.transfer
            .queue_remote_delete(&format!("covers/x.{i}.img"))
            .unwrap();
    }
    a.write(&a.log_rel(), b"1\n");
    server.clear_requests();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.held_deletions.len(), 7, "{report:?}");
    assert_eq!(report.uploaded, vec![a.log_rel()], "the rest syncs");
    assert!(
        report.downloaded.is_empty(),
        "queued files are not fetched back: {report:?}"
    );
    assert_eq!(
        server
            .paths()
            .iter()
            .filter(|p| p.contains("covers/x."))
            .count(),
        7
    );
    assert!(server.requests().iter().all(|r| r.method != "DELETE"));

    // Still held on the next pass until confirmed.
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.held_deletions.len(), 7);

    a.transfer.confirm_deletions();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.deleted_remote.len(), 7);
    assert!(report.held_deletions.is_empty());
    assert_eq!(
        server
            .paths()
            .iter()
            .filter(|p| p.contains("covers/x."))
            .count(),
        0
    );
}

/// "Remove device" is the one way another device's files leave the drive
/// from here: an explicit call that first reads them, then deletes them only
/// if unchanged. Other devices notice and delete nothing of their own.
#[tokio::test]
async fn removing_a_device_deletes_its_files_from_the_drive_after_reading_them() {
    const C: &str = "cccccccc-0000-4000-8000-00000000000c";
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    let mut c = Device::new(&server, C, true);
    a.write(&a.log_rel(), b"1\n");
    a.write(&format!("logs/{A}.snapshot.json"), b"{}");
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();
    a.transfer.run_pass().await.unwrap();
    c.transfer.run_pass().await.unwrap();

    // A wrote more that B has not seen yet: B reads it before deleting.
    a.write(&a.log_rel(), b"1\n2\n");
    a.transfer.run_pass().await.unwrap();
    let a_uuid = Uuid::parse_str(A).unwrap();
    b.transfer.remove_peer_remote(&a_uuid, false).await.unwrap();
    assert_eq!(b.read(&a.log_rel()).unwrap(), b"1\n2\n", "read first");
    for rel in [
        a.log_rel(),
        format!("logs/{A}.snapshot.json"),
        format!("devices/{A}.json"),
    ] {
        assert!(server.file(&remote(&rel)).is_none(), "{rel}");
    }
    crate::sync::peers::delete_peer(&b.data, A, B).unwrap();
    let report = b.transfer.run_pass().await.unwrap();
    assert!(!report.changed_anything(), "{report:?}");

    // C sees A gone: it keeps its copies and deletes nothing.
    let report = c.transfer.run_pass().await.unwrap();
    assert_eq!(report.peers_gone, vec![a_uuid]);
    assert!(
        report.deleted_remote.is_empty() && report.uploaded.is_empty(),
        "{report:?}"
    );
    assert!(c.read(&a.log_rel()).is_some());

    // Never this device, nor another device's files through the queue.
    assert!(b
        .transfer
        .remove_peer_remote(&Uuid::parse_str(B).unwrap(), false)
        .await
        .is_err());
    assert!(b.transfer.queue_remote_delete(&c.log_rel()).is_err());

    // A device still in use comes back when it writes again.
    a.write(&a.log_rel(), b"1\n2\n3\n");
    a.transfer.run_pass().await.unwrap();
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.downloaded.contains(&a.log_rel()), "{report:?}");
}

/// A device whose files cannot be read first is not deleted.
#[tokio::test]
async fn removing_a_device_stops_when_its_files_cannot_be_read() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();
    let a_uuid = Uuid::parse_str(A).unwrap();

    // Over the read cap: cannot be read, so it stays.
    server.put_file(
        &remote(&a.log_rel()),
        &vec![b'x'; MAX_LOG_FILE_BYTES as usize + 1],
    );
    let error = b
        .transfer
        .remove_peer_remote(&a_uuid, false)
        .await
        .unwrap_err();
    assert!(matches!(error, RemoteError::PeerNotRead(_)), "{error:?}");
    assert!(server.file(&remote(&a.log_rel())).is_some());

    // Confirmed by the user, told its content cannot reach this library.
    b.transfer.remove_peer_remote(&a_uuid, true).await.unwrap();
    assert!(server.file(&remote(&a.log_rel())).is_none());

    // Offline: nothing deleted.
    server.put_file(&remote(&a.log_rel()), b"1\n");
    server.set_offline(true);
    assert!(b.transfer.remove_peer_remote(&a_uuid, false).await.is_err());
    server.set_offline(false);
    assert!(server.file(&remote(&a.log_rel())).is_some());
}

/// Review P1-1: a file the drive refuses (413 here) is recorded and skipped;
/// everything else in the pass still moves, and the same version is not sent
/// again. A transient error on one file backs off for that file alone.
#[tokio::test]
async fn a_file_the_drive_refuses_is_skipped_and_not_sent_again() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    server.reject_puts("big_11111111", Some(413));
    server.reject_puts("bad.2.img", Some(500));
    a.write("books/big_11111111.epub", b"too big for this drive");
    a.write("covers/bad.2.img", b"x");
    a.write("covers/x.1.img", b"c");
    a.write(&a.log_rel(), b"1\n");

    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.uploaded,
        vec!["covers/x.1.img".to_string(), a.log_rel()]
    );
    let codes: Vec<(&str, &str)> = report
        .failed
        .iter()
        .map(|(p, c)| (p.as_str(), c.as_str()))
        .collect();
    assert!(
        codes.contains(&("books/big_11111111.epub", "too_large")),
        "{codes:?}"
    );
    assert!(
        codes.contains(&("covers/bad.2.img", "server_error")),
        "{codes:?}"
    );

    let puts_for = |fragment: &str| {
        server
            .requests()
            .iter()
            .filter(|r| r.method == "PUT" && r.path.contains(fragment))
            .count()
    };
    server.clear_requests();
    a.transfer.list_everything_next_pass();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(puts_for("big_11111111"), 0, "not sent again");
    assert_eq!(puts_for("bad.2.img"), 0, "backing off");
    assert_eq!(report.failed.len(), 2, "still shown: {report:?}");

    // A new version is tried afresh.
    server.reject_puts("big_11111111", None);
    std::thread::sleep(Duration::from_millis(20));
    a.write("books/big_11111111.epub", b"smaller now");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded, vec!["books/big_11111111.epub"]);
}

/// Over the upload limit is known before sending: no bytes are spent.
#[tokio::test]
async fn a_book_over_the_upload_limit_is_not_sent() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let path = a.data.join("books/huge_11111111.pdf");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::File::create(&path)
        .unwrap()
        .set_len(super::paths::MAX_UPLOAD_BYTES + 1)
        .unwrap();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.failed,
        vec![(
            "books/huge_11111111.pdf".to_string(),
            "too_large".to_string()
        )]
    );
    assert!(report
        .refused
        .iter()
        .any(|(p, _)| p == "books/huge_11111111.pdf"));
    assert!(server.requests().iter().all(|r| r.method != "PUT"));
}

/// Review P1-3: with no record of having written it (record lost, copied app
/// folder), an own file on the drive is compared first, never overwritten
/// blindly.
#[tokio::test]
async fn an_own_file_without_a_record_is_compared_before_writing() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();

    // Same bytes: adopted, nothing sent.
    let mut same = Device::new(&server, A, true);
    same.write(&same.log_rel(), b"1\n");
    server.clear_requests();
    let report = same.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert!(
        report.uploaded.is_empty() || report.uploaded == vec![same.log_rel()],
        "{report:?}"
    );
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n");

    // The drive's copy is an earlier version of the local one: sent.
    let mut longer = Device::new(&server, A, true);
    longer.write(&longer.log_rel(), b"1\n2\n");
    let report = longer.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");

    // Something else: stop and report.
    let mut other = Device::new(&server, A, true);
    other.write(&other.log_rel(), b"other install\n");
    let report = other.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict.as_deref(), Some(a.log_rel().as_str()));
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
}

#[tokio::test]
async fn an_own_log_over_the_event_cap_is_not_sent() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(
        &a.log_rel(),
        "1\n"
            .repeat(crate::sync::log::MAX_LOG_EVENTS + 1)
            .as_bytes(),
    );
    let report = a.transfer.run_pass().await.unwrap();
    assert!(
        report.refused.iter().any(|(p, _)| p == &a.log_rel()),
        "{report:?}"
    );
    assert!(server.file(&remote(&a.log_rel())).is_none());
}

#[tokio::test]
async fn temporary_uploads_left_by_this_device_are_cleaned_up() {
    let server = DavServer::start().await;
    let mut config = config(&server);
    config.temp_tag = "dev1".into();
    let mut a = Device::with_config(config, A, true);
    a.transfer.run_pass().await.unwrap();
    server.put_file(
        "Lantern/books/.x_11111111.epub.up-dev1-00000000000000ab",
        b"half",
    );
    server.put_file(
        "Lantern/books/.x_11111111.epub.up-other-00000000000000ab",
        b"theirs",
    );
    a.transfer.list_everything_next_pass();
    a.transfer.run_pass().await.unwrap();
    assert!(server
        .file("Lantern/books/.x_11111111.epub.up-dev1-00000000000000ab")
        .is_none());
    assert!(server
        .file("Lantern/books/.x_11111111.epub.up-other-00000000000000ab")
        .is_some());
}

#[tokio::test]
async fn hostile_names_in_a_listing_are_ignored() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, true);
    for path in [
        "Lantern/logs/not-a-device.jsonl",
        "Lantern/logs/.hidden.jsonl",
        "Lantern/books/a:b.epub",
        "Lantern/books/run.exe",
        "Lantern/elsewhere/x.epub",
        "Lantern/devices/AAAAAAAA-0000-4000-8000-00000000000A.json",
    ] {
        server.put_file(path, b"x");
    }
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.downloaded.is_empty(), "{report:?}");
    for dir in ["logs", "books", "devices", "elsewhere"] {
        let entries = fs::read_dir(b.data.join(dir))
            .map(|d| d.count())
            .unwrap_or(0);
        assert_eq!(entries, 0, "{dir}");
    }
}

#[tokio::test]
async fn books_come_down_on_demand_unless_set_to_eager() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, false);
    server.put_file("Lantern/books/x_11111111.epub", b"book");
    server.put_file("Lantern/covers/x.1.img", b"cover");
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.downloaded, vec!["covers/x.1.img"]);
    assert_eq!(report.remote_only_books, 1);
    assert!(b.read("books/x_11111111.epub").is_none());

    assert!(b.transfer.fetch("books/x_11111111.epub").await.unwrap());
    assert_eq!(b.read("books/x_11111111.epub").unwrap(), b"book");
    assert!(!b
        .transfer
        .fetch("books/missing_11111111.epub")
        .await
        .unwrap());
    assert!(
        b.transfer.fetch(&format!("logs/{B}.jsonl")).await.is_err(),
        "own files are never fetched"
    );

    // Fetched is now in step: the next pass neither re-downloads nor deletes.
    server.clear_requests();
    let report = b.transfer.run_pass().await.unwrap();
    assert!(!report.changed_anything(), "{report:?}");
    assert_eq!(report.remote_only_books, 0);

    // Not uploading books (metered connection): a new local book waits.
    b.transfer.set_upload_books(false);
    b.write("books/y_22222222.epub", b"new");
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.is_empty());
    b.transfer.set_upload_books(true);
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded, vec!["books/y_22222222.epub"]);
}

#[tokio::test]
async fn a_wiped_remote_folder_is_refilled_not_mirrored_as_deletions() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write("covers/x.1.img", b"c");
    a.write("books/x_11111111.epub", b"book");
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();

    server.remove("Lantern");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded.len(), 3, "{report:?}");
    assert_eq!(a.read("covers/x.1.img").unwrap(), b"c");
    assert_eq!(a.read("books/x_11111111.epub").unwrap(), b"book");
    assert_eq!(server.file("Lantern/covers/x.1.img").unwrap(), b"c");
    assert_eq!(
        server.file("Lantern/books/x_11111111.epub").unwrap(),
        b"book"
    );
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n");
}

#[tokio::test]
async fn direct_upload_mode_uses_if_match() {
    let server = DavServer::start().await;
    let mut config = config(&server);
    config.upload_mode = UploadMode::Direct;
    let mut a = Device::with_config(config, A, true);
    a.write(&a.log_rel(), b"1\n");
    a.transfer.run_pass().await.unwrap();
    assert!(server.requests().iter().all(|r| r.method != "MOVE"));
    server.put_file(&remote(&a.log_rel()), b"other\n");
    a.write(&a.log_rel(), b"1\n2\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.own_conflict.is_some());
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"other\n");
}

#[tokio::test]
async fn wrong_password_is_an_auth_error() {
    let server = DavServer::start().await;
    let mut config = config(&server);
    config.password = "wrong".into();
    let store = WebDavStore::new(config).unwrap();
    let error = store.list("").await.unwrap_err();
    assert!(matches!(error, RemoteError::Auth), "{error:?}");
    assert!(!error.is_transient());
}

#[tokio::test]
async fn store_preconditions() {
    let server = DavServer::start().await;
    let store = store(&server);
    store.ensure_dir("").await.unwrap();
    store.ensure_dir("").await.unwrap();
    store.ensure_dir("logs").await.unwrap();
    let first = store
        .put(
            "logs/f.json",
            UploadBody::Bytes(b"1".to_vec()),
            Expect::Absent,
        )
        .await
        .unwrap();
    assert!(matches!(
        store
            .put(
                "logs/f.json",
                UploadBody::Bytes(b"2".to_vec()),
                Expect::Absent
            )
            .await,
        Err(RemoteError::Precondition(_))
    ));
    let second = store
        .put(
            "logs/f.json",
            UploadBody::Bytes(b"2".to_vec()),
            Expect::Fingerprint(first.fingerprint()),
        )
        .await
        .unwrap();
    assert!(matches!(
        store
            .put(
                "logs/f.json",
                UploadBody::Bytes(b"3".to_vec()),
                Expect::Fingerprint(first.fingerprint())
            )
            .await,
        Err(RemoteError::Precondition(_))
    ));
    assert!(matches!(
        store
            .delete("logs/f.json", Expect::Fingerprint(first.fingerprint()))
            .await,
        Err(RemoteError::Precondition(_))
    ));
    store
        .delete("logs/f.json", Expect::Fingerprint(second.fingerprint()))
        .await
        .unwrap();
    store.delete("logs/f.json", Expect::Any).await.unwrap();
    assert_eq!(store.stat("logs/f.json").await.unwrap(), None);
    assert_eq!(store.list("nope").await.unwrap(), None);
}

#[tokio::test]
async fn the_runner_paces_passes_and_backs_off_after_failures() {
    let server = DavServer::start().await;
    let a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"1\n");
    let data = a.data.clone();
    let log_rel = a.log_rel();
    let passes = Arc::new(Mutex::new(0usize));
    let counter = passes.clone();
    let handle = runner::spawn(
        &tokio::runtime::Handle::current(),
        a.transfer,
        RunnerConfig {
            foreground_poll: Duration::from_secs(3600),
            background_poll: None,
            local_debounce: Duration::from_millis(50),
            failure_backoff: Duration::from_millis(100),
            failure_backoff_max: Duration::from_millis(400),
        },
        Some(Arc::new(move |report: Option<&_>| {
            if report.is_some() {
                *counter.lock().unwrap() += 1;
            }
        })),
    );
    let wait_for = |want: usize| {
        let passes = passes.clone();
        async move {
            for _ in 0..200 {
                if *passes.lock().unwrap() >= want {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("no pass {want}");
        }
    };
    wait_for(1).await;
    assert_eq!(server.file(&remote(&log_rel)).unwrap(), b"1\n");

    // A local write goes up after the debounce, without waiting an hour.
    fs::write(data.join(&log_rel), b"1\n2\n").unwrap();
    handle.local_changed();
    wait_for(2).await;
    assert_eq!(server.file(&remote(&log_rel)).unwrap(), b"1\n2\n");

    // Offline: failures are counted and retried on the backoff.
    server.set_offline(true);
    handle.sync_now();
    for _ in 0..100 {
        if handle.status().failures_in_a_row >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let status = handle.status();
    assert!(status.failures_in_a_row >= 2, "{status:?}");
    assert_eq!(status.last_error.as_deref(), Some("offline"));

    server.set_offline(false);
    fs::write(data.join(&log_rel), b"1\n2\n3\n").unwrap();
    for _ in 0..100 {
        if handle.status().failures_in_a_row == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(handle.status().last_error, None);
    assert_eq!(server.file(&remote(&log_rel)).unwrap(), b"1\n2\n3\n");

    server.put_file("Lantern/books/z_33333333.epub", b"z");
    assert!(handle.fetch("books/z_33333333.epub").await.unwrap());
    assert_eq!(fs::read(data.join("books/z_33333333.epub")).unwrap(), b"z");
    handle.stop();
}

/// The store calls against a real WebDAV server (dufs in CI, or 坚果云 with a
/// test account). Set `LANTERN_WEBDAV_TEST_URL`, `_USER` and `_PASSWORD`;
/// skipped otherwise. Works in a fresh random folder and removes it.
#[tokio::test]
async fn remote_conformance() {
    let Ok(url) = std::env::var("LANTERN_WEBDAV_TEST_URL") else {
        eprintln!("LANTERN_WEBDAV_TEST_URL not set; skipped");
        return;
    };
    let user = std::env::var("LANTERN_WEBDAV_TEST_USER").unwrap_or_default();
    let password = std::env::var("LANTERN_WEBDAV_TEST_PASSWORD").unwrap_or_default();
    // A random folder under a fixed parent: 坚果云 treats every top-level
    // folder as a "sync folder" that WebDAV cannot delete, so only the
    // parent stays behind, and it is reused.
    let parent =
        std::env::var("LANTERN_WEBDAV_TEST_PARENT").unwrap_or_else(|_| "lantern-ci".into());
    let folder = format!("{parent}/lantern-conformance-{:08x}", rand::random::<u32>());
    let mut config = WebDavConfig::new(&url, &user, &password);
    config.allow_plain_http =
        url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
    let mut root_config = config.clone();
    root_config.root_dir = String::new();
    let root = WebDavStore::new(root_config).unwrap();
    root.ensure_dir(&parent).await.unwrap();
    config.root_dir = folder.clone();
    let store = WebDavStore::new(config.clone()).unwrap();

    store.ensure_dir("").await.unwrap();
    store.ensure_dir("books").await.unwrap();
    store.ensure_dir("books").await.unwrap();
    let name = "books/傲慢 & 偏见 #1.epub";
    let first = store
        .put(name, UploadBody::Bytes(vec![7u8; 300_000]), Expect::Absent)
        .await
        .unwrap();
    assert_eq!(first.size, 300_000);
    let listed = store.list("books").await.unwrap().unwrap();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0].name, "傲慢 & 偏见 #1.epub");
    assert_eq!(listed[0].fingerprint(), first.fingerprint());
    let second = store
        .put(
            name,
            UploadBody::Bytes(vec![8u8; 300_001]),
            Expect::Fingerprint(first.fingerprint()),
        )
        .await
        .unwrap();
    eprintln!("etags in listings: {}", first.etag.is_some());
    if let Some(etag) = &first.etag {
        // A weak etag would make If-Match and If-Range unreliable.
        assert!(!etag.starts_with("W/"), "weak etag: {etag}");
    }
    assert_ne!(
        first.fingerprint(),
        second.fingerprint(),
        "a rewrite changes the fingerprint"
    );
    assert!(matches!(
        store
            .put(
                name,
                UploadBody::Bytes(vec![9]),
                Expect::Fingerprint(first.fingerprint())
            )
            .await,
        Err(RemoteError::Precondition(_))
    ));
    assert!(matches!(
        store
            .put(name, UploadBody::Bytes(vec![9]), Expect::Absent)
            .await,
        Err(RemoteError::Precondition(_))
    ));
    // A second replacement (on 坚果云 by then a direct PUT with If-Match).
    let second = store
        .put(
            name,
            UploadBody::Bytes(vec![8u8; 300_001]),
            Expect::Fingerprint(second.fingerprint()),
        )
        .await
        .unwrap();
    // The same through a store that does not know the server's MOVE rule:
    // it must find out and still replace the file, and still refuse a stale
    // fingerprint.
    let mut fresh_config = config.clone();
    fresh_config.move_overwrite_refused = false;
    let fresh = WebDavStore::new(fresh_config).unwrap();
    let second = fresh
        .put(
            name,
            UploadBody::Bytes(vec![8u8; 300_001]),
            Expect::Fingerprint(second.fingerprint()),
        )
        .await
        .unwrap();
    eprintln!(
        "server refuses MOVE overwrite: {}",
        fresh.move_overwrite_refused()
    );
    assert!(matches!(
        fresh
            .put(
                name,
                UploadBody::Bytes(vec![9]),
                Expect::Fingerprint(first.fingerprint())
            )
            .await,
        Err(RemoteError::Precondition(_))
    ));

    struct Sink(Vec<u8>);
    impl super::store::ChunkSink for Sink {
        fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
            self.0.extend_from_slice(chunk);
            Ok(())
        }
        fn restart(&mut self) -> std::io::Result<()> {
            self.0.clear();
            Ok(())
        }
    }
    let mut sink = Sink(vec![8u8; 100_000]);
    let outcome = store
        .get(
            name,
            100_000,
            Some(&second.fingerprint()),
            1 << 20,
            &mut sink,
        )
        .await
        .unwrap();
    eprintln!("range resume honoured: {}", outcome.resumed);
    assert_eq!(sink.0, vec![8u8; 300_001]);

    store
        .delete(name, Expect::Fingerprint(second.fingerprint()))
        .await
        .unwrap();
    assert_eq!(store.stat(name).await.unwrap(), None);
    // Clean up the test folder.
    root.delete(&format!("{folder}/books"), Expect::Any)
        .await
        .unwrap();
    root.delete(&folder, Expect::Any).await.unwrap();
}

/// A compaction (new snapshot, shorter log) is an ordinary own change: the
/// snapshot goes up, then the shorter log.
#[tokio::test]
async fn a_compacted_own_log_still_goes_up() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let snapshot = format!("logs/{A}.snapshot.json");
    a.write(&snapshot, b"{\"v\":1}");
    a.write(&a.log_rel(), b"1\n2\n");
    a.transfer.run_pass().await.unwrap();

    a.write(&snapshot, b"{\"v\":2}");
    a.write(&a.log_rel(), b"3\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert_eq!(report.uploaded, vec![snapshot.clone(), a.log_rel()]);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"3\n");
}

/// 坚果云 refuses MOVE onto an existing file (409 even with `Overwrite: T`)
/// and ignores `If-None-Match: *`. Replacing a file falls back to a direct PUT
/// with `If-Match`, once and then for good; creating one keeps temp + MOVE.
#[tokio::test]
async fn a_server_that_refuses_move_overwrite_still_syncs() {
    let server = DavServer::start().await;
    server.nutstore_quirks(true);
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.write("covers/x.1.img", b"c1");
    a.transfer.run_pass().await.unwrap();
    b.transfer.run_pass().await.unwrap();

    a.write(&a.log_rel(), b"1\n2\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded, vec![a.log_rel()], "{report:?}");
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n");
    a.write(&a.log_rel(), b"1\n2\n3\n");
    server.clear_requests();
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"1\n2\n3\n");
    assert!(
        server.requests().iter().all(|r| r.method != "MOVE"),
        "direct from then on"
    );
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.downloaded.contains(&a.log_rel()));

    // A stale replacement is still refused (If-Match).
    server.put_file(&remote(&a.log_rel()), b"someone else\n");
    a.write(&a.log_rel(), b"1\n2\n3\n4\n");
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.own_conflict.is_some());
    assert_eq!(
        server.file(&remote(&a.log_rel())).unwrap(),
        b"someone else\n"
    );

    // A new file that appeared meanwhile is not overwritten.
    let store = store(&server);
    store
        .put(
            "covers/y.2.img",
            UploadBody::Bytes(b"first".to_vec()),
            Expect::Absent,
        )
        .await
        .unwrap();
    let again = store
        .put(
            "covers/y.2.img",
            UploadBody::Bytes(b"second".to_vec()),
            Expect::Absent,
        )
        .await;
    assert!(
        matches!(again, Err(RemoteError::Precondition(_))),
        "{again:?}"
    );
    assert_eq!(server.file("Lantern/covers/y.2.img").unwrap(), b"first");

    // Told up front (saved from an earlier session, or the 坚果云 host):
    // replacements never try MOVE.
    let mut known = config(&server);
    known.move_overwrite_refused = true;
    let known = WebDavStore::new(known).unwrap();
    let current = known.stat("covers/y.2.img").await.unwrap().unwrap();
    server.clear_requests();
    known
        .put(
            "covers/y.2.img",
            UploadBody::Bytes(b"third".to_vec()),
            Expect::Fingerprint(current.fingerprint()),
        )
        .await
        .unwrap();
    assert!(server.requests().iter().all(|r| r.method != "MOVE"));
    assert!(known.move_overwrite_refused());
}

/// Against a real server (`LANTERN_WEBDAV_TEST_URL`, as `remote_conformance`):
/// a direct PUT over an existing file that is cut off part way must leave the
/// old file whole, not a half one (on 坚果云 replacements are direct PUTs).
#[tokio::test]
async fn remote_cut_off_direct_put_leaves_the_old_file() {
    let Ok(url) = std::env::var("LANTERN_WEBDAV_TEST_URL") else {
        eprintln!("LANTERN_WEBDAV_TEST_URL not set; skipped");
        return;
    };
    let user = std::env::var("LANTERN_WEBDAV_TEST_USER").unwrap_or_default();
    let password = std::env::var("LANTERN_WEBDAV_TEST_PASSWORD").unwrap_or_default();
    let parent =
        std::env::var("LANTERN_WEBDAV_TEST_PARENT").unwrap_or_else(|_| "lantern-ci".into());
    let folder = format!("{parent}/lantern-cutput-{:08x}", rand::random::<u32>());
    let mut config = WebDavConfig::new(&url, &user, &password);
    config.allow_plain_http =
        url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
    let mut root_config = config.clone();
    root_config.root_dir = String::new();
    let root = WebDavStore::new(root_config).unwrap();
    root.ensure_dir(&parent).await.unwrap();
    config.root_dir = folder.clone();
    let store = WebDavStore::new(config).unwrap();
    store.ensure_dir("").await.unwrap();
    store.ensure_dir("books").await.unwrap();

    const LEN: usize = 4 * 1024 * 1024;
    let old = store
        .put(
            "books/cut.bin",
            UploadBody::Bytes(vec![1u8; LEN]),
            Expect::Absent,
        )
        .await
        .unwrap();

    // A PUT announcing the full length that dies after a quarter.
    let file_url = format!("{}/{folder}/books/cut.bin", url.trim_end_matches('/'));
    let chunks: Vec<Result<Vec<u8>, std::io::Error>> = vec![
        Ok(vec![2u8; LEN / 4]),
        Err(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "cut",
        )),
    ];
    let client = reqwest::Client::new();
    let mut request = client
        .put(&file_url)
        .basic_auth(&user, Some(&password))
        .header("Content-Length", LEN.to_string())
        .body(reqwest::Body::wrap_stream(futures::stream::iter(chunks)));
    if let Some(etag) = &old.etag {
        request = request.header("If-Match", etag.as_str());
    }
    let cut = request.send().await;
    eprintln!(
        "cut-off PUT: {}",
        match &cut {
            Ok(response) => format!("answered {}", response.status()),
            Err(_) => "connection failed, as intended".into(),
        }
    );
    tokio::time::sleep(Duration::from_secs(2)).await;

    let after = store.stat("books/cut.bin").await.unwrap();
    struct Sink(Vec<u8>);
    impl super::store::ChunkSink for Sink {
        fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
            self.0.extend_from_slice(chunk);
            Ok(())
        }
        fn restart(&mut self) -> std::io::Result<()> {
            self.0.clear();
            Ok(())
        }
    }
    let mut sink = Sink(Vec::new());
    if after.is_some() {
        store
            .get("books/cut.bin", 0, None, 1 << 30, &mut sink)
            .await
            .unwrap();
    }
    eprintln!(
        "after the cut: exists {}, size {:?}, same as before {}",
        after.is_some(),
        after.as_ref().map(|e| e.size),
        sink.0 == vec![1u8; LEN]
    );

    let _ = store.delete("books/cut.bin", Expect::Any).await;
    let _ = root.delete(&format!("{folder}/books"), Expect::Any).await;
    let _ = root.delete(&folder, Expect::Any).await;
    assert_eq!(
        sink.0,
        vec![1u8; LEN],
        "a cut-off replacement left a different file behind"
    );
}

// ---------------------------------------------------------------------------
// Relay: an Apple device with both iCloud and the drive on
// (docs/impls/sync-channel-switches.md, phase 2). Its folder stands for the
// iCloud folder; an iCloud-only device writes into that same folder, as
// iCloud would deliver its files.
// ---------------------------------------------------------------------------

const PHONE: &str = "cccccccc-0000-4000-8000-00000000000c";
const MAC: &str = "dddddddd-0000-4000-8000-00000000000d";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_relay_lets_an_icloud_device_and_a_drive_device_sync() {
    let server = DavServer::start().await;
    let mut windows = Device::new(&server, A, true);
    let mut mac = Device::relay(&server, MAC, "macos");

    // Windows imports a book through the drive.
    windows.write("books/w.epub", b"epub from windows");
    let w_log = Arc::new(EventLog::open(&windows.data.join(windows.log_rel()), A, false).unwrap());
    w_log
        .append(import("book-w", "books/w.epub"), 1_700_000_000_000)
        .unwrap();
    crate::sync::peers::write_own_manifest(&windows.data, A, "PC", "windows", "4.1.0", 1).unwrap();
    windows.transfer.run_pass().await.unwrap();

    // The Mac relays it into the iCloud folder, where the iPhone's engine
    // reads it as an ordinary peer.
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(report.relay, Some(RelayRole::Active));
    assert!(report.downloaded.contains(&windows.log_rel()), "{report:?}");
    assert_eq!(mac.read("books/w.epub").unwrap(), b"epub from windows");
    let phone_db = test_db(&mac.data);
    let phone_log_rel = format!("logs/{PHONE}.jsonl");
    let phone_log = Arc::new(EventLog::open(&mac.data.join(&phone_log_rel), PHONE, false).unwrap());
    let phone = ReplayEngine::new(mac.data.clone(), PHONE.to_string(), phone_log.clone());
    phone.tick(&phone_db).unwrap();
    assert_eq!(book_titles(&phone_db), vec!["book-w"]);

    // The iPhone writes back through iCloud; the Mac carries it up.
    mac.write("books/p.epub", b"epub from iphone");
    phone_log
        .append(import("book-p", "books/p.epub"), 1_700_000_000_100)
        .unwrap();
    crate::sync::peers::write_own_manifest(&mac.data, PHONE, "iPhone", "ios", "4.1.0", 2).unwrap();
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(report.uploaded.contains(&phone_log_rel), "{report:?}");
    assert!(
        report.uploaded.contains(&format!("devices/{PHONE}.json")),
        "{report:?}"
    );
    assert!(
        !report.uploaded.contains(&windows.log_rel()),
        "a relayed file is not sent back: {report:?}"
    );

    // Windows sees the iPhone as one more device and gets its book.
    windows.transfer.run_pass().await.unwrap();
    assert_eq!(windows.read("books/p.epub").unwrap(), b"epub from iphone");
    let w_db = test_db(&windows.data);
    ReplayEngine::new(windows.data.clone(), A.to_string(), w_log)
        .tick(&w_db)
        .unwrap();
    assert_eq!(book_titles(&w_db), vec!["book-p", "book-w"]);
    let peers = crate::sync::peers::list_peers(&windows.data, A).unwrap();
    assert!(peers.iter().any(|p| p.device_uuid == PHONE), "{peers:?}");

    // Quiet afterwards on both sides.
    for device in [&mut mac, &mut windows] {
        let report = device.transfer.run_pass().await.unwrap();
        assert!(!report.changed_anything(), "{report:?}");
    }
}

fn line(id: &str) -> String {
    format!("{{\"id\":\"{id}\",\"ts\":1,\"device\":\"{PHONE}\",\"v\":1}}\n")
}

fn manifest_json(platform: &str, via: &str, last_seen: i64) -> String {
    format!(
        r#"{{"device_uuid":"{PHONE}","name":"n","platform":"{platform}","app_version":"4.1.0","last_seen":{last_seen},"via":"{via}"}}"#
    )
}

/// An iCloud device's files go up when the iCloud copy has got further, and
/// are never written back into the iCloud folder, where their owner writes.
#[tokio::test]
async fn an_icloud_devices_files_only_go_up() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{PHONE}.jsonl");
    let manifest = format!("devices/{PHONE}.json");
    mac.write(&manifest, manifest_json("ios", "icloud", 5).as_bytes());
    let older = line("01A");
    let newer = format!("{older}{}", line("01B"));

    mac.write(&rel, newer.as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&rel)).unwrap(), newer.as_bytes());
    assert!(server.file(&remote(&manifest)).is_some());

    // iCloud hands this device an older version for a while: the drive
    // keeps the newer one, and nothing is written into the iCloud folder.
    mac.write(&rel, older.as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&rel)).unwrap(), newer.as_bytes());
    assert_eq!(mac.read(&rel).unwrap(), older.as_bytes(), "{report:?}");
    // Nor from the drive when the iCloud copy is not here yet.
    fs::remove_file(mac.data.join(&rel)).unwrap();
    server.put_file(&remote(&rel), format!("{newer}{}", line("01C")).as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(mac.read(&rel).is_none(), "{report:?}");

    // Once iCloud brings the owner's latest, it goes up.
    let latest = format!("{newer}{}{}", line("01C"), line("01D"));
    mac.write(&rel, latest.as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&rel)).unwrap(), latest.as_bytes());

    // A copy with no event in it is never put over one that has some.
    mac.write(&rel, b"");
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&rel)).unwrap(), latest.as_bytes());
    assert!(report.relay_skipped.contains(&rel), "{report:?}");
}

/// A drive device's files come down when the drive copy has got further,
/// and are never sent up from the iCloud folder.
#[tokio::test]
async fn a_drive_devices_files_only_come_down() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{PHONE}.jsonl");
    let manifest = format!("devices/{PHONE}.json");
    // An iPhone that moved to the drive: its drive manifest says so.
    server.put_file(
        &remote(&manifest),
        manifest_json("ios", "webdav", 5).as_bytes(),
    );
    let first = line("01A");
    server.put_file(&remote(&rel), first.as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(mac.read(&rel).unwrap(), first.as_bytes(), "{report:?}");
    assert!(mac.read(&manifest).is_some());

    // Its log goes on on the drive: the newer copy comes down.
    let further = format!("{first}{}", line("01B"));
    server.put_file(&remote(&rel), further.as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(mac.read(&rel).unwrap(), further.as_bytes());

    // Something in the iCloud folder that got further (a stale copy from
    // before it moved, say) is not sent up over the owner's drive copy.
    let stray = format!("{further}{}", line("01C"));
    mac.write(&rel, stray.as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        further.as_bytes(),
        "{report:?}"
    );
    // Nor is one that is only here.
    let snapshot = format!("logs/{PHONE}.snapshot.json");
    mac.write(
        &snapshot,
        br#"{"v":1,"device":"d","id":"01Z","generated_at":5,"state":{}}"#,
    );
    mac.transfer.run_pass().await.unwrap();
    assert!(server.file(&remote(&snapshot)).is_none());
}

/// A device that left iCloud for the drive left a note in its iCloud
/// manifest; its drive files come down over its old iCloud ones.
#[tokio::test]
async fn a_device_that_moved_to_the_drive_is_at_home_there() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{PHONE}.jsonl");
    crate::sync::peers::write_moved_manifest(
        &mac.data, PHONE, "iPhone", "ios", "4.1.0", 5, "webdav",
    )
    .unwrap();
    mac.write(&rel, line("01A").as_bytes());
    let on_drive = format!("{}{}", line("01B"), line("01C"));
    server.put_file(&remote(&rel), on_drive.as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(mac.read(&rel).unwrap(), on_drive.as_bytes());
}

/// Standing by right after joining iCloud, a device still puts its own
/// iCloud files over its drive copies once, so that the relay finds the two
/// in step instead of an older iCloud log beside a newer drive one.
#[tokio::test]
async fn a_standby_device_takes_over_its_own_files_once_after_joining_icloud() {
    let server = DavServer::start().await;
    let mut phone = Device::relay(&server, PHONE, "ios");
    // The Mac relays.
    let now = chrono::Utc::now().timestamp_millis();
    relay::write_heartbeat(
        &phone.data,
        &relay::RelayCandidate {
            device_uuid: MAC.into(),
            name: "Mac".into(),
            platform: "macos".into(),
            last_seen: now,
            active: true,
        },
    )
    .unwrap();
    let rel = phone.log_rel();
    server.put_file(
        &remote(&rel),
        format!("{}{}", line("01A"), line("01B")).as_bytes(),
    );
    phone.write(&rel, line("01C").as_bytes());
    phone.write("books/x.epub", b"book");
    phone.transfer.take_over_on_first_pass();
    let report = phone.transfer.run_pass().await.unwrap();
    assert!(
        matches!(report.relay, Some(RelayRole::Standby { .. })),
        "{report:?}"
    );
    assert_eq!(server.file(&remote(&rel)).unwrap(), line("01C").as_bytes());
    // Only its own files: the rest is the relay's.
    assert!(server.file(&remote("books/x.epub")).is_none());
    // After that, a standby pass sends nothing.
    phone.write(&rel, format!("{}{}", line("01C"), line("01D")).as_bytes());
    server.clear_requests();
    phone.transfer.run_pass().await.unwrap();
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn a_relay_deletes_nothing_and_does_not_fetch_back_what_icloud_removed() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let manifest = format!("devices/{PHONE}.json");
    mac.write(
        &manifest,
        br#"{"device_uuid":"x","name":"iPhone","platform":"ios","app_version":"4","last_seen":5}"#,
    );
    mac.write("books/gone.epub", b"book");
    mac.transfer.run_pass().await.unwrap();
    assert!(server.file(&remote("books/gone.epub")).is_some());

    // Removed on another Apple device: iCloud removes the files here.
    fs::remove_file(mac.data.join("books/gone.epub")).unwrap();
    fs::remove_file(mac.data.join(&manifest)).unwrap();
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(report.removed_here, vec!["books/gone.epub".to_string()]);
    assert!(mac.read("books/gone.epub").is_none());
    assert!(mac.read(&manifest).is_none(), "{report:?}");
    // Still on the drive: deleting is the caller's call, through the queue.
    assert!(server.file(&remote("books/gone.epub")).is_some());
    assert!(server.file(&remote(&manifest)).is_some());

    // Removed on the drive (a device removed on Windows): kept here, not
    // sent back.
    let log = format!("logs/{PHONE}.jsonl");
    mac.write(&log, line("01A").as_bytes());
    mac.transfer.run_pass().await.unwrap();
    server.remove(&remote(&log));
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(server.file(&remote(&log)).is_none(), "{report:?}");
    assert!(mac.read(&log).is_some());
    // Until that device writes again.
    mac.write(&log, format!("{}{}", line("01A"), line("01B")).as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert!(server.file(&remote(&log)).is_some());
}

#[tokio::test]
async fn an_evicted_file_is_neither_fetched_over_nor_sent() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{PHONE}.jsonl");
    server.put_file(&remote(&rel), line("01A").as_bytes());
    // iCloud evicted the local copy and left its placeholder.
    mac.write(&format!("logs/.{PHONE}.jsonl.icloud"), b"placeholder");
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(mac.read(&rel).is_none(), "{report:?}");
    assert!(!report.downloaded.contains(&rel));
}

#[tokio::test]
async fn only_one_device_relays() {
    let server = DavServer::start().await;
    let mut phone = Device::relay(&server, PHONE, "ios");
    let mut mac = Device::relay(&server, MAC, "macos");

    // Alone, the iPhone relays.
    let report = phone.transfer.run_pass().await.unwrap();
    assert_eq!(report.relay, Some(RelayRole::Active));
    let mac_report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(mac_report.relay, Some(RelayRole::Active));

    // Once the Mac's heartbeat reaches the iPhone through iCloud, the Mac
    // relays and the iPhone stands by without a request to the drive.
    fs::copy(
        relay::heartbeat_path(&mac.data, MAC),
        relay::heartbeat_path(&phone.data, MAC),
    )
    .unwrap();
    server.clear_requests();
    let report = phone.transfer.run_pass().await.unwrap();
    assert!(
        matches!(&report.relay, Some(RelayRole::Standby { device_uuid, .. }) if device_uuid == MAC),
        "{report:?}"
    );
    assert!(server.requests().is_empty());
    // The heartbeat is not something the drive ever sees.
    assert!(
        server.paths().iter().all(|p| !p.contains(".relay")),
        "{:?}",
        server.paths()
    );
}

// ---------------------------------------------------------------------------
// Review of #263 phase 2 (relay). An iCloud member writes its own log in the
// iCloud folder; a second writer of that file makes iCloud resolve a
// conflict, and the version it keeps may lack the owner's latest events.
// ---------------------------------------------------------------------------

/// A device that has just turned iCloud on beside the drive (it stands by,
/// the Mac relays) writes its own log in iCloud again. The drive still holds
/// the log it wrote while on the drive alone, whose last event is later than
/// the one in its old iCloud log. The relay must not write that drive copy
/// over the file its owner now appends to in iCloud.
#[tokio::test]
async fn review_263_relay_does_not_write_over_a_log_its_owner_writes_in_icloud() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    // The Mac relays already (a device elected while another one may be
    // relaying waits for the handover first).
    mac.transfer.run_pass().await.unwrap();
    let rel = format!("logs/{PHONE}.jsonl");
    // The iPhone's own iCloud log, as it stands when it rejoins iCloud.
    let icloud_copy = line("01A");
    mac.write(&rel, icloud_copy.as_bytes());
    // It has both switches on: its heartbeat is in the iCloud folder.
    let now = chrono::Utc::now().timestamp_millis();
    relay::write_heartbeat(
        &mac.data,
        &relay::RelayCandidate {
            device_uuid: PHONE.into(),
            name: "iPhone".into(),
            platform: "ios".into(),
            last_seen: now,
            active: false,
        },
    )
    .unwrap();
    crate::sync::peers::write_own_manifest(&mac.data, PHONE, "iPhone", "ios", "4.1.0", now)
        .unwrap();
    // The log it wrote on the drive while it was there alone.
    server.put_file(
        &remote(&rel),
        format!("{}{}{}", line("01A"), line("01B"), line("01C")).as_bytes(),
    );

    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(report.relay, Some(RelayRole::Active));
    assert_eq!(
        mac.read(&rel).unwrap(),
        icloud_copy.as_bytes(),
        "the relay wrote over a log that its owner writes in iCloud: {report:?}"
    );
}

/// Same hazard with an iCloud-only device: the relay's iCloud copy of its
/// log is behind (iCloud has not brought the newest version to this device
/// yet; `file_readability` calls such a file Available), and the drive copy,
/// put there earlier by another relay, is ahead of it. Writing the drive copy
/// into iCloud races the owner's own appends.
#[tokio::test]
async fn review_263_relay_does_not_write_into_icloud_for_an_icloud_member() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{PHONE}.jsonl");
    let now = chrono::Utc::now().timestamp_millis();
    crate::sync::peers::write_own_manifest(&mac.data, PHONE, "iPad", "ios", "4.1.0", now).unwrap();
    let stale = line("01A");
    mac.write(&rel, stale.as_bytes());
    server.put_file(
        &remote(&rel),
        format!("{}{}", line("01A"), line("01B")).as_bytes(),
    );

    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(mac.read(&rel).unwrap(), stale.as_bytes(), "{report:?}");
}

/// A book iCloud removed is reported on every pass until the caller queues
/// its deletion (the library may still use it the first time), without the
/// content folders being listed again for it.
#[tokio::test]
async fn a_book_removed_in_icloud_is_reported_until_it_is_queued() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    mac.write("books/gone.epub", b"book");
    mac.transfer.run_pass().await.unwrap();
    fs::remove_file(mac.data.join("books/gone.epub")).unwrap();
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(report.removed_here, vec!["books/gone.epub".to_string()]);
    // Still in use: not queued. The next pass reports it again.
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        report.removed_here,
        vec!["books/gone.epub".to_string()],
        "{report:?}"
    );
    assert!(!report.listed_dirs.contains(&"books"), "{report:?}");
    // Queued: deleted through the queue, and no longer reported.
    mac.transfer.queue_remote_delete("books/gone.epub").unwrap();
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(report.removed_here.is_empty(), "{report:?}");
    assert!(server.file(&remote("books/gone.epub")).is_none());
}

/// Review of #263 phase 2 fixes: a drive-alone iPhone turns iCloud on beside
/// the drive. Its standby take-over puts its iCloud log and its new manifest
/// (`via: icloud`) on the drive at once; its heartbeat and manifest reach the
/// relay through iCloud later. Meanwhile the relay's iCloud copy of its
/// manifest is still the one it relayed down while the iPhone was on the
/// drive (`via: webdav`), so the relay takes the iPhone for a drive device
/// and writes the drive copy of its log into iCloud, where the iPhone now
/// appends to it.
#[tokio::test]
async fn review_263_relay_reads_the_newer_manifest_to_find_a_home() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    mac.transfer.run_pass().await.unwrap();
    let log = format!("logs/{PHONE}.jsonl");
    let manifest = format!("devices/{PHONE}.json");
    // Relayed down earlier, while the iPhone was on the drive alone.
    let stale_manifest = format!(
        r#"{{"device_uuid":"{PHONE}","name":"iPhone","platform":"ios","app_version":"4.1.0","max_event_schema":16,"last_seen":1000,"via":"webdav"}}"#
    );
    mac.write(&manifest, stale_manifest.as_bytes());
    let icloud_copy = line("01A");
    mac.write(&log, icloud_copy.as_bytes());
    mac.transfer.run_pass().await.unwrap();
    // The iPhone's take-over on the drive: its iCloud manifest and log.
    server.put_file(
        &remote(&manifest),
        format!(
            r#"{{"device_uuid":"{PHONE}","name":"iPhone","platform":"ios","app_version":"4.1.0","max_event_schema":16,"last_seen":2000,"via":"icloud"}}"#
        )
        .as_bytes(),
    );
    server.put_file(
        &remote(&log),
        format!("{}{}", line("01A"), line("01B")).as_bytes(),
    );

    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        mac.read(&log).unwrap(),
        icloud_copy.as_bytes(),
        "{report:?}"
    );
}

/// A large upload that is cut off is not resent within the same request;
/// the file backs off on its own instead of burning the drive's traffic.
#[tokio::test]
async fn a_large_upload_is_not_retried_within_one_request() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write("books/big_11111111.pdf", &vec![7u8; 9 * 1024 * 1024]);
    server.cut_puts_after(1024 * 1024, 10);
    let report = a.transfer.run_pass().await.unwrap_or_default();
    let puts = server
        .requests()
        .iter()
        .filter(|r| r.method == "PUT")
        .count();
    assert_eq!(puts, 1, "{report:?}");
}

/// A drive that asks a large upload to wait (429/503) has not taken the
/// body, so it gets one more try within the request.
#[tokio::test]
async fn a_large_upload_asked_to_wait_is_tried_once_more() {
    let server = DavServer::start().await;
    let store = WebDavStore::new(config(&server)).unwrap();
    store.ensure_dir("").await.unwrap();
    store.ensure_dir("books").await.unwrap();
    server.clear_requests();
    server.throttle_next(1, Some(0));
    let body = vec![5u8; 9 * 1024 * 1024];
    store
        .put(
            "books/big.bin",
            UploadBody::Bytes(body.clone()),
            Expect::Any,
        )
        .await
        .unwrap();
    let puts: Vec<u16> = server
        .requests()
        .iter()
        .filter(|r| r.method == "PUT")
        .map(|r| r.status)
        .collect();
    assert_eq!(puts.first(), Some(&429), "{puts:?}");
    assert_eq!(
        server.file("Lantern/books/big.bin").map(|f| f.len()),
        Some(body.len())
    );

    // Asked to wait again on the second try: it gives up, no third send.
    server.clear_requests();
    server.throttle_next(5, Some(0));
    let error = store
        .put("books/big.bin", UploadBody::Bytes(body), Expect::Any)
        .await
        .unwrap_err();
    assert!(matches!(error, RemoteError::Throttled { .. }), "{error:?}");
    let puts = server
        .requests()
        .iter()
        .filter(|r| r.method == "PUT")
        .count();
    assert!(puts <= 2, "{puts}");
    server.throttle_next(0, None);
}

/// The other device in the Android emulator check (scripts/android-sync-check.mjs,
/// `.github/workflows/android-sync.yml`): a cloud-drive device run on the
/// runner, through the same transfer code, against the same WebDAV server as
/// the app in the emulator. Its folder (`$LANTERN_E2E_DIR`) outlives a phase.
///
/// - `seed`: a book (`$LANTERN_E2E_EPUB`, titled "Lantern Peer Book") and the
///   word `$LANTERN_E2E_WORD` in this device's log, its manifest, one pass up;
/// - `expect`: one pass down, the logs replayed into a fresh database; every
///   word in `$LANTERN_E2E_WORDS` (comma-separated) must be there. With
///   `$LANTERN_E2E_OTHER_BOOKS` = `absent` (or `present`), the other device's
///   book files must not (must) be on the drive: it was on mobile data (Wi-Fi).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "run by scripts/android-sync-check.mjs"]
async fn e2e_android_drive_peer() {
    const PEER: &str = "eeeeeeee-0000-4000-8000-0000000000e2";
    let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
    let root = PathBuf::from(env("LANTERN_E2E_DIR"));
    let data = root.join(crate::sync::migration::WEBDAV_DIR_NAME);
    fs::create_dir_all(&data).unwrap();
    let mut config = WebDavConfig::new(
        &env("LANTERN_E2E_DAV_URL"),
        &env("LANTERN_E2E_DAV_USER"),
        &env("LANTERN_E2E_DAV_PASSWORD"),
    );
    config.temp_tag = PEER.to_string();
    let account = config.account_key();
    let store = WebDavStore::new(config.clone()).unwrap();
    let mut transfer = Transfer::new(
        WebDavStore::new(config).unwrap(),
        TransferConfig {
            device_uuid: Uuid::parse_str(PEER).unwrap(),
            data_dir: data.clone(),
            state_path: root.join("remote-sync-state.json"),
            account,
            download_books: true,
            upload_books: true,
            also_owned: None,
            relay: None,
        },
    );
    let log_path = data.join(format!("logs/{PEER}.jsonl"));
    fs::create_dir_all(log_path.parent().unwrap()).unwrap();
    let log = Arc::new(EventLog::open(&log_path, PEER, false).unwrap());
    let now = chrono::Utc::now().timestamp_millis();
    match env("LANTERN_E2E_PHASE").as_str() {
        "seed" => {
            let book_rel = "books/lantern-peer-book_e2e00001.epub";
            let book_path = data.join(book_rel);
            fs::create_dir_all(book_path.parent().unwrap()).unwrap();
            fs::copy(env("LANTERN_E2E_EPUB"), &book_path).unwrap();
            let mut book = match import("e2e-peer-book", book_rel) {
                EventBody::BookImport(payload) => payload,
                _ => unreachable!(),
            };
            book.title = "Lantern Peer Book".into();
            book.author = "Peer".into();
            let word = env("LANTERN_E2E_WORD");
            let vocab: crate::sync::events::VocabPayload =
                serde_json::from_value(serde_json::json!({
                    "id": "e2e-peer-word",
                    "book_id": "e2e-peer-book",
                    "word": word,
                    "definition": "written on the peer device",
                    "context_sentence": format!("The {word} came from the other device."),
                    "cfi": null,
                    "mastery": "new",
                    "review_count": 0,
                    "next_review_at": null,
                }))
                .unwrap();
            log.append(EventBody::BookImport(book), now).unwrap();
            log.append(EventBody::VocabAdd(vocab), now + 1).unwrap();
            crate::sync::peers::write_own_manifest(
                &data,
                PEER,
                "Lantern e2e peer",
                "linux",
                env!("CARGO_PKG_VERSION"),
                1,
            )
            .unwrap();
            let report = transfer.run_pass().await.unwrap();
            println!("e2e peer: seeded '{word}', uploaded {:?}", report.uploaded);
            assert!(
                report.uploaded.iter().any(|rel| rel == book_rel),
                "{report:?}"
            );
        }
        "expect" => {
            let report = transfer.run_pass().await.unwrap();
            println!("e2e peer: downloaded {:?}", report.downloaded);
            let db = test_db(&data);
            ReplayEngine::new(data.clone(), PEER.to_string(), log)
                .tick(&db)
                .unwrap();
            let words: Vec<String> = {
                let conn = db.conn.lock().unwrap();
                let mut stmt = conn
                    .prepare("SELECT word FROM vocab_words ORDER BY word")
                    .unwrap();
                let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
                rows.map(Result::unwrap).collect()
            };
            println!("e2e peer: words {words:?}");
            for word in env("LANTERN_E2E_WORDS")
                .split(',')
                .filter(|w| !w.is_empty())
            {
                assert!(
                    words.iter().any(|w| w == word),
                    "'{word}' did not arrive: {words:?}"
                );
            }
            if let Ok(expected) = std::env::var("LANTERN_E2E_OTHER_BOOKS") {
                let files: Vec<String> = {
                    let conn = db.conn.lock().unwrap();
                    let mut stmt = conn.prepare("SELECT file_path FROM books").unwrap();
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
                    rows.map(Result::unwrap).collect()
                };
                let listed: Vec<String> = store
                    .list("books")
                    .await
                    .unwrap()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|e| e.name)
                    .collect();
                println!("e2e peer: books on the drive {listed:?}; in the library {files:?}");
                let theirs: Vec<&String> =
                    files.iter().filter(|f| !f.contains("e2e00001")).collect();
                assert!(
                    !theirs.is_empty(),
                    "no book from the other device in the library"
                );
                for file in theirs {
                    let name = file.rsplit('/').next().unwrap();
                    let there = listed.iter().any(|l| l == name);
                    match expected.as_str() {
                        "absent" => assert!(!there, "{name} went up on mobile data"),
                        "present" => assert!(there, "{name} is not on the drive"),
                        other => panic!("LANTERN_E2E_OTHER_BOOKS={other}"),
                    }
                }
            }
        }
        other => panic!("unknown phase {other}"),
    }
}

// ---------------------------------------------------------------------------
// Review of PR #273 (package 10): reproductions.
// ---------------------------------------------------------------------------

/// Review M1: going onto mobile data while a pass is running. The runner only
/// reads `UploadBooks(false)` between passes, so every book the pass planned
/// still goes up over the metered connection (the same happens at start-up,
/// where the transfer starts with `upload_books = true` before the network
/// plugin has answered).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_273_books_stop_going_up_as_soon_as_the_connection_is_metered() {
    let server = DavServer::start().await;
    let mut slow = config(&server);
    // Let the drive's Retry-After hold the pass for a second.
    slow.retry.max_delay = Duration::from_secs(2);
    let a = Device::with_config(slow, A, true);
    for i in 0..5 {
        a.write(
            &format!("books/b{i}_1111111{i}.epub"),
            &vec![i as u8; 64 * 1024],
        );
    }
    let passes = Arc::new(Mutex::new(0usize));
    let counter = passes.clone();
    server.throttle_next(1, Some(1));
    let handle = runner::spawn(
        &tokio::runtime::Handle::current(),
        a.transfer,
        RunnerConfig {
            foreground_poll: Duration::from_secs(3600),
            background_poll: None,
            local_debounce: Duration::from_millis(50),
            failure_backoff: Duration::from_millis(100),
            failure_backoff_max: Duration::from_millis(400),
        },
        Some(Arc::new(move |report: Option<&_>| {
            if report.is_some() {
                *counter.lock().unwrap() += 1;
            }
        })),
    );
    // The pass is under way (its first request was asked to wait).
    for _ in 0..200 {
        if server.requests().iter().any(|r| r.status == 429) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        server.requests().iter().any(|r| r.status == 429),
        "the pass did not start"
    );
    // The phone leaves Wi-Fi: `apply_network` → `set_upload_books(false)`.
    handle.set_upload_books(false);
    for _ in 0..500 {
        if *passes.lock().unwrap() >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(*passes.lock().unwrap() >= 1, "the pass did not finish");
    let books_up = server
        .paths()
        .iter()
        .filter(|p| p.starts_with("Lantern/books/") && p.ends_with(".epub"))
        .count();
    assert!(
        books_up <= 1,
        "{books_up} books went up after the connection became metered"
    );
}

/// Review L2: a book deleted while its on-demand fetch is under way. The
/// fetch lands the file after `delete_book` removed it, the queued deletion
/// then removes it from the drive and drops the record, and the next pass
/// finds an unrecorded local file and uploads it again: an orphan book file
/// on the drive, which every desktop then downloads.
#[tokio::test]
async fn review_273_a_book_deleted_during_its_fetch_does_not_come_back() {
    let server = DavServer::start().await;
    let mut b = Device::new(&server, B, false);
    let rel = "books/x_11111111.epub";
    server.put_file(&remote(rel), b"book");
    b.transfer.run_pass().await.unwrap();
    // Opened on the phone: the fetch is queued in the runner...
    // ...and the book is deleted meanwhile: `delete_book` removes the (not
    // yet present) local file and queues the deletion behind the fetch.
    assert!(b.transfer.fetch(rel).await.unwrap());
    b.transfer.queue_remote_delete(rel).unwrap();
    b.transfer.run_pass().await.unwrap();
    assert!(
        server.file(&remote(rel)).is_none(),
        "the deletion went through"
    );
    b.transfer.run_pass().await.unwrap();
    assert!(
        server.file(&remote(rel)).is_none(),
        "the deleted book's file went up again"
    );
}

// ---- Review of PR #269 (imports on a cloud-drive device) -------------------

/// The ownership oracle `commands::remote_sync::start` wires in.
fn owned_by_records(local_dir: &std::path::Path) -> AlsoOwned {
    crate::sync::transfer::imports_owned_by(local_dir)
}

fn write_import_record(local_dir: &std::path::Path, peer: &str) {
    fs::create_dir_all(local_dir).unwrap();
    fs::write(
        local_dir.join("transfer-imports.json"),
        format!(
            r#"[{{"peer":"{peer}","source":"dddddddd-0000-4000-8000-00000000000d","source_name":"Mac","snapshot_id":"01J00000000000000000000000","imported_at":0}}]"#
        ),
    )
    .unwrap();
}

/// PR #269 review, M1: the records are read fail-open. While they cannot be
/// read (a Windows sharing violation during `write_imports`' rename, a scanner
/// holding the file, a corrupt file), this device's own import snapshot is
/// classified as another device's, and `decide_peer` downloads the drive's
/// older copy over the newer import that has not gone up yet. The newer
/// import then never reaches the group, and re-importing the same file is
/// refused as not newer.
#[tokio::test]
async fn review269_unreadable_import_records_do_not_overwrite_the_newest_import() {
    const IMPORTED: &str = "cccccccc-0000-4000-8000-00000000000c";
    let server = DavServer::start().await;
    let app = TempDir::new().unwrap();
    write_import_record(app.path(), IMPORTED);
    let mut a = Device::with_options(config(&server), A, true, Some(owned_by_records(app.path())));
    let rel = format!("logs/{IMPORTED}.snapshot.json");

    a.write(&rel, b"{\"id\":\"old import\"}");
    a.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        b"{\"id\":\"old import\"}"
    );

    // A newer export from the same source is imported here; at the moment
    // the next pass classifies, the records cannot be read.
    a.write(&rel, b"{\"id\":\"new import\"}");
    fs::write(app.path().join("transfer-imports.json"), b"[{\"peer\":").unwrap();
    let _ = a.transfer.run_pass().await;

    assert_eq!(
        a.read(&rel).unwrap(),
        b"{\"id\":\"new import\"}",
        "the drive's older import was downloaded over the newer one"
    );
}

/// PR #269 review, M2: signing out deletes the import snapshots from the
/// drive best effort and forgets the records either way. When that delete did
/// not go through (offline at sign-out), the next sign-in starts with no
/// transfer record; a newer import from the same source has the same derived
/// id, meets the stale copy on the drive as "own file changed elsewhere", and
/// `own_conflict` then holds back every own upload, the device's log
/// included. Nobody but this device can ever write that file.
#[tokio::test]
async fn review269_a_stale_import_left_on_the_drive_does_not_block_the_own_log() {
    const IMPORTED: &str = "cccccccc-0000-4000-8000-00000000000c";
    let server = DavServer::start().await;
    let rel = format!("logs/{IMPORTED}.snapshot.json");
    // Left on the drive by an earlier session whose sign-out could not
    // delete it.
    server.put_file(&remote(&rel), b"{\"id\":\"import before sign-out\"}");

    // Signed in again (fresh transfer record), imported a newer export from
    // the same source, and wrote to its own log.
    let claimed = Uuid::parse_str(IMPORTED).unwrap();
    let owns = AlsoOwned::new(move |id: &Uuid| *id == claimed);
    let mut a = Device::with_options(config(&server), A, true, Some(owns));
    a.write(&rel, b"{\"id\":\"import after sign-in\"}");
    a.write(&a.log_rel(), b"{\"event\":1}\n");
    let report = a.transfer.run_pass().await.unwrap();

    assert!(
        server.file(&remote(&a.log_rel())).is_some(),
        "own log held back by {:?}",
        report.own_conflict
    );
}

// ---- Re-review of PR #271 ---------------------------------------------------

/// PR #271 re-review, R1: the last-list fallback only helps after one good
/// read in this run. When the record is already unreadable as the transfer
/// starts (a damaged file, or a scanner holding it at launch), the claim
/// starts empty, and an import that had not gone up before the app quit is
/// overwritten by the drive's older copy, as in M1.
#[tokio::test]
async fn review271_a_record_unreadable_at_launch_does_not_overwrite_the_newest_import() {
    const IMPORTED: &str = "cccccccc-0000-4000-8000-00000000000c";
    let server = DavServer::start().await;
    let app = TempDir::new().unwrap();
    let data = app.path().join("sync");
    fs::create_dir_all(data.join("logs")).unwrap();
    let rel = format!("logs/{IMPORTED}.snapshot.json");
    let state_path = app.path().join("remote-sync-state.json");
    let new_transfer = || {
        let config = config(&server);
        let account = config.account_key();
        Transfer::new(
            WebDavStore::new(config).unwrap(),
            TransferConfig {
                device_uuid: Uuid::parse_str(A).unwrap(),
                data_dir: data.clone(),
                state_path: state_path.clone(),
                account,
                download_books: true,
                upload_books: true,
                also_owned: Some(crate::sync::transfer::imports_owned_by(app.path())),
                relay: None,
            },
        )
    };

    write_import_record(app.path(), IMPORTED);
    fs::write(data.join(&rel), b"{\"id\":\"old import\"}").unwrap();
    let mut first = new_transfer();
    first.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        b"{\"id\":\"old import\"}"
    );
    drop(first);

    // A newer import, then the app quits before it goes up; at the next
    // launch the record cannot be read.
    fs::write(data.join(&rel), b"{\"id\":\"new import\"}").unwrap();
    fs::write(app.path().join("transfer-imports.json"), b"[{\"peer\":").unwrap();
    let mut second = new_transfer();
    let _ = second.run_pass().await;

    assert_eq!(
        fs::read(data.join(&rel)).unwrap(),
        b"{\"id\":\"new import\"}",
        "the drive's older import was downloaded over the newer one"
    );
}

/// An export imported as a peer has no manifest, only a derived id: the
/// relay carries it the way the device that imported it syncs, named in its
/// header (review of #269).
fn import_snapshot(importer: Option<&str>, id: &str) -> String {
    let by = importer
        .map(|i| format!(r#","imported_by":"{i}""#))
        .unwrap_or_default();
    format!(r#"{{"v":1,"device":"{IMPORTED}","id":"{id}","generated_at":5{by},"state":{{}}}}"#)
}

const IMPORTED: &str = "eeeeeeee-0000-4000-8000-00000000000e";

#[tokio::test]
async fn an_import_made_on_an_icloud_device_goes_up() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{IMPORTED}.snapshot.json");
    mac.write(
        &format!("devices/{PHONE}.json"),
        manifest_json("ios", "icloud", 5).as_bytes(),
    );
    mac.write(&rel, import_snapshot(Some(PHONE), "01A").as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        import_snapshot(Some(PHONE), "01A").as_bytes(),
        "{report:?}"
    );

    // A newer import from the same source replaces it; the drive's copy
    // never comes down over the importer's.
    mac.write(&rel, import_snapshot(Some(PHONE), "01B").as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        import_snapshot(Some(PHONE), "01B").as_bytes()
    );
    server.put_file(
        &remote(&rel),
        import_snapshot(Some(PHONE), "01C").as_bytes(),
    );
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        mac.read(&rel).unwrap(),
        import_snapshot(Some(PHONE), "01B").as_bytes()
    );
}

#[tokio::test]
async fn an_import_made_on_a_drive_device_comes_down() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let rel = format!("logs/{IMPORTED}.snapshot.json");
    server.put_file(
        &remote(&format!("devices/{PHONE}.json")),
        manifest_json("windows", "webdav", 5).as_bytes(),
    );
    server.put_file(
        &remote(&rel),
        import_snapshot(Some(PHONE), "01A").as_bytes(),
    );
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        mac.read(&rel).unwrap(),
        import_snapshot(Some(PHONE), "01A").as_bytes(),
        "{report:?}"
    );

    server.put_file(
        &remote(&rel),
        import_snapshot(Some(PHONE), "01B").as_bytes(),
    );
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        mac.read(&rel).unwrap(),
        import_snapshot(Some(PHONE), "01B").as_bytes()
    );
    // Never up from the iCloud folder.
    mac.write(&rel, import_snapshot(Some(PHONE), "01C").as_bytes());
    mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        import_snapshot(Some(PHONE), "01B").as_bytes()
    );
}

#[tokio::test]
async fn an_import_made_on_a_standby_relay_goes_up() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let now = chrono::Utc::now().timestamp_millis();
    relay::write_heartbeat(
        &mac.data,
        &relay::RelayCandidate {
            device_uuid: PHONE.into(),
            name: "iPhone".into(),
            platform: "ios".into(),
            last_seen: now,
            active: false,
        },
    )
    .unwrap();
    let rel = format!("logs/{IMPORTED}.snapshot.json");
    mac.write(&rel, import_snapshot(Some(PHONE), "01A").as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert_eq!(
        server.file(&remote(&rel)).unwrap(),
        import_snapshot(Some(PHONE), "01A").as_bytes(),
        "{report:?}"
    );
}

/// No header (an older build), or an importer nobody can place: left alone
/// on both sides.
#[tokio::test]
async fn an_import_whose_importer_is_unknown_is_left_alone() {
    let server = DavServer::start().await;
    let mut mac = Device::relay(&server, MAC, "macos");
    let here = format!("logs/{IMPORTED}.snapshot.json");
    mac.write(&here, import_snapshot(None, "01A").as_bytes());
    let other = "ffffffff-0000-4000-8000-00000000000f";
    let there = format!("logs/{other}.snapshot.json");
    server.put_file(&remote(&there), import_snapshot(Some(B), "01A").as_bytes());
    let report = mac.transfer.run_pass().await.unwrap();
    assert!(server.file(&remote(&here)).is_none(), "{report:?}");
    assert!(mac.read(&there).is_none(), "{report:?}");
}
