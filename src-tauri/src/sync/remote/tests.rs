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
use super::runner::{self, RunnerConfig};
use super::store::{Expect, RemoteError, RemoteStore, UploadBody};
use super::testing::{DavServer, PASSWORD, USER};
use super::transfer::{AlsoOwned, Transfer, TransferConfig};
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
        let dir = TempDir::new().unwrap();
        let data = dir.path().join("sync");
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
            },
        );
        Device { _dir: dir, uuid: Uuid::parse_str(uuid).unwrap(), data, transfer }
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
    a_log.append(import("book-a", book_rel), 1_700_000_000_000).unwrap();
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();

    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.uploaded.len(), 4, "{report:?}");
    assert_eq!(server.file(&remote(book_rel)).unwrap(), b"epub bytes from A");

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
    b_log.append(import("book-b", "books/b.epub"), 1_700_000_000_100).unwrap();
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

    // The tick wrote A's device manifest; one round carries it over.
    a.transfer.run_pass().await.unwrap();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.downloaded, vec![format!("devices/{A}.json")]);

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
    let owns = AlsoOwned(Arc::new(move |id: &Uuid| *id == claimed));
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
    assert_eq!(server.file(&remote(&rel)).unwrap(), b"{\"v\":\"elsewhere\"}");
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
    let gets: Vec<String> = server.requests().into_iter().filter(|r| r.method == "GET").map(|r| r.path).collect();
    assert!(gets[0].ends_with(".snapshot.json") && gets[1].ends_with(".jsonl"), "{gets:?}");
}

#[tokio::test]
async fn a_log_is_sent_in_whole_lines_only() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    a.write(&a.log_rel(), b"{\"line\":1}\n{\"line\":2, \"half");
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"{\"line\":1}\n");
    a.write(&a.log_rel(), b"{\"line\":1}\n{\"line\":2}\n");
    a.transfer.run_pass().await.unwrap();
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"{\"line\":1}\n{\"line\":2}\n");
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
    assert!(started.elapsed() >= Duration::from_millis(950), "{:?}", started.elapsed());
}

#[tokio::test]
async fn an_upload_cut_off_part_way_leaves_the_remote_copy_whole() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let first: Vec<u8> = (0..2000).map(|i| format!("{{\"n\":{i}}}\n")).collect::<String>().into_bytes();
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
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), second, "readers still see the old log whole");
    assert!(
        server.paths().iter().all(|p| !p.rsplit('/').next().unwrap().starts_with('.')),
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
    let error = b.transfer.run_pass().await.unwrap_err();
    assert!(matches!(error, RemoteError::Interrupted(_)), "{error:?}");
    assert!(b.read("books/big_00000000.pdf").is_none(), "nothing visible until complete");

    server.clear_requests();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.resumed, vec!["books/big_00000000.pdf"]);
    assert_eq!(report.bytes_down, 400_000);
    assert_eq!(b.read("books/big_00000000.pdf").unwrap(), book);
    let get = server.requests().into_iter().find(|r| r.method == "GET").unwrap();
    assert_eq!(get.range.as_deref(), Some("bytes=600000-"));
    assert_eq!(get.status, 206);

    // A part kept for a version that has since changed is thrown away.
    let newer: Vec<u8> = book.iter().rev().copied().collect();
    server.put_file("Lantern/books/big_00000000.pdf", &newer);
    b.transfer.list_everything_next_pass();
    server.cut_next_get_after(500_000);
    b.transfer.run_pass().await.unwrap_err();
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
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"someone else\n", "not overwritten");
    assert!(report.uploaded.contains(&"covers/x.1.img".to_string()), "shared files still move");

    // Still paused on the next pass, for every own file.
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();
    let report = a.transfer.run_pass().await.unwrap();
    assert!(report.own_conflict.is_some());
    assert!(report.uploaded.is_empty(), "{report:?}");

    // The user keeps this device's copy.
    a.transfer.take_over_own_files().unwrap();
    let report = a.transfer.run_pass().await.unwrap();
    assert_eq!(report.own_conflict, None);
    assert_eq!(server.file(&remote(&a.log_rel())).unwrap(), b"mine 1\nmine 2\n");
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
    assert_eq!(report.refused, vec![(format!("logs/{A}.jsonl"), MAX_LOG_FILE_BYTES + 1)]);
    assert!(b.read(&format!("logs/{A}.jsonl")).is_none());
    assert!(server.requests().iter().all(|r| r.method != "GET"), "refused from the listing alone");

    // A server that understates a size is caught while reading.
    server.put_file(&format!("Lantern/devices/{A}.json"), &vec![b'{'; MAX_MANIFEST_BYTES as usize + 10]);
    server.understate(&format!("Lantern/devices/{A}.json"), 100);
    let report = b.transfer.run_pass().await.unwrap();
    assert!(report.refused.iter().any(|(p, _)| p == &format!("devices/{A}.json")), "{report:?}");
    assert!(b.read(&format!("devices/{A}.json")).is_none());
    server.clear_requests();
    b.transfer.run_pass().await.unwrap();
    assert!(server.requests().iter().all(|r| r.method != "GET"), "not fetched again");
}

#[tokio::test]
async fn deletions_travel_both_ways() {
    let server = DavServer::start().await;
    let mut a = Device::new(&server, A, true);
    let mut b = Device::new(&server, B, true);
    a.write(&a.log_rel(), b"1\n");
    a.write(&format!("logs/{A}.snapshot.json"), b"{}");
    crate::sync::peers::write_own_manifest(&a.data, A, "A", "windows", "4.1.0", 1).unwrap();
    a.write("covers/x.1.img", b"c");
    a.transfer.run_pass().await.unwrap();
    b.transfer.run_pass().await.unwrap();
    assert!(b.read(&format!("devices/{A}.json")).is_some());

    // B removes device A in settings: the files go from the drive as well.
    crate::sync::peers::delete_peer(&b.data, A, B).unwrap();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.deleted_remote.len(), 3, "{report:?}");
    assert!(server.file(&remote(&a.log_rel())).is_none());
    let deletes: Vec<String> = server.requests().into_iter().filter(|r| r.method == "DELETE").map(|r| r.path).collect();
    assert!(deletes[0].ends_with(".jsonl") && deletes[2].ends_with(".json"), "log first, manifest last: {deletes:?}");

    // A cover removed on the drive goes from B too.
    server.remove("Lantern/covers/x.1.img");
    b.transfer.list_everything_next_pass();
    let report = b.transfer.run_pass().await.unwrap();
    assert_eq!(report.deleted_local, vec!["covers/x.1.img"]);
    assert!(b.read("covers/x.1.img").is_none());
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
        let entries = fs::read_dir(b.data.join(dir)).map(|d| d.count()).unwrap_or(0);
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
    assert!(!b.transfer.fetch("books/missing_11111111.epub").await.unwrap());
    assert!(b.transfer.fetch(&format!("logs/{B}.jsonl")).await.is_err(), "own files are never fetched");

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
    assert!(report.deleted_local.is_empty(), "{report:?}");
    assert_eq!(report.uploaded.len(), 3, "{report:?}");
    assert_eq!(a.read("covers/x.1.img").unwrap(), b"c");
    assert_eq!(a.read("books/x_11111111.epub").unwrap(), b"book");
    assert_eq!(server.file("Lantern/covers/x.1.img").unwrap(), b"c");
    assert_eq!(server.file("Lantern/books/x_11111111.epub").unwrap(), b"book");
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
    let first = store.put("logs/f.json", UploadBody::Bytes(b"1".to_vec()), Expect::Absent).await.unwrap();
    assert!(matches!(
        store.put("logs/f.json", UploadBody::Bytes(b"2".to_vec()), Expect::Absent).await,
        Err(RemoteError::Precondition(_))
    ));
    let second = store
        .put("logs/f.json", UploadBody::Bytes(b"2".to_vec()), Expect::Fingerprint(first.fingerprint()))
        .await
        .unwrap();
    assert!(matches!(
        store.put("logs/f.json", UploadBody::Bytes(b"3".to_vec()), Expect::Fingerprint(first.fingerprint())).await,
        Err(RemoteError::Precondition(_))
    ));
    assert!(matches!(
        store.delete("logs/f.json", Expect::Fingerprint(first.fingerprint())).await,
        Err(RemoteError::Precondition(_))
    ));
    store.delete("logs/f.json", Expect::Fingerprint(second.fingerprint())).await.unwrap();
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
            local_debounce: Duration::from_millis(50),
            failure_backoff: Duration::from_millis(100),
            failure_backoff_max: Duration::from_millis(400),
        },
        Some(Arc::new(move |_| *counter.lock().unwrap() += 1)),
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
    let folder = format!("lantern-conformance-{:08x}", rand::random::<u32>());
    let mut config = WebDavConfig::new(&url, &user, &password);
    config.allow_plain_http = url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
    config.root_dir = folder.clone();
    let store = WebDavStore::new(config.clone()).unwrap();

    store.ensure_dir("").await.unwrap();
    store.ensure_dir("books").await.unwrap();
    store.ensure_dir("books").await.unwrap();
    let name = "books/傲慢 & 偏见 #1.epub";
    let first = store.put(name, UploadBody::Bytes(vec![7u8; 300_000]), Expect::Absent).await.unwrap();
    assert_eq!(first.size, 300_000);
    let listed = store.list("books").await.unwrap().unwrap();
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0].name, "傲慢 & 偏见 #1.epub");
    assert_eq!(listed[0].fingerprint(), first.fingerprint());
    let second = store
        .put(name, UploadBody::Bytes(vec![8u8; 300_001]), Expect::Fingerprint(first.fingerprint()))
        .await
        .unwrap();
    eprintln!("etags in listings: {}", first.etag.is_some());
    assert_ne!(first.fingerprint(), second.fingerprint(), "a rewrite changes the fingerprint");
    assert!(matches!(
        store.put(name, UploadBody::Bytes(vec![9]), Expect::Fingerprint(first.fingerprint())).await,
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
        .get(name, 100_000, Some(&second.fingerprint()), 1 << 20, &mut sink)
        .await
        .unwrap();
    eprintln!("range resume honoured: {}", outcome.resumed);
    assert_eq!(sink.0, vec![8u8; 300_001]);

    store.delete(name, Expect::Fingerprint(second.fingerprint())).await.unwrap();
    assert_eq!(store.stat(name).await.unwrap(), None);
    // Clean up the test folder.
    let mut root_config = config;
    root_config.root_dir = String::new();
    let root = WebDavStore::new(root_config).unwrap();
    root.delete(&format!("{folder}/books"), Expect::Any).await.unwrap();
    root.delete(&folder, Expect::Any).await.unwrap();
}
