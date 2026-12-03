//! Package 12, step 1: does "an imported export is just one more device"
//! hold up against the existing replay engine, unchanged?
//!
//! These tests drive the real `ReplayEngine` and `Snapshot::apply_peer` with
//! a prototype export (`dump_state` under a fresh ULID) and a prototype
//! import (rename the snapshot's device to a derived peer id, then either
//! drop it into `<shared>/logs/` or apply it in one transaction). Nothing in
//! the engine is modified. Findings are written up in
//! `包0-导入.md` in the project folder.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};
use serde_json::Map;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use ulid::Ulid;

use super::apply::dump_state;
use super::{ApplyOutcome, Snapshot, SNAPSHOT_SCHEMA_VERSION};
use crate::db::Db;
use crate::sync::events::*;
use crate::sync::log::EventLog;
use crate::sync::merge;
use crate::sync::peers;
use crate::sync::replay::ReplayEngine;

const A: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const A2: &str = "aaaaaaaa-0000-4000-8000-000000000002";
const A3: &str = "aaaaaaaa-0000-4000-8000-000000000003";
const W: &str = "bbbbbbbb-0000-4000-8000-000000000001";
const W2: &str = "bbbbbbbb-0000-4000-8000-000000000002";

/// One install: its own database, and — when sync is on — an engine over a
/// shared folder.
struct Dev {
    id: &'static str,
    db: Db,
    shared: Option<PathBuf>,
    engine: Option<ReplayEngine>,
    log: Option<Arc<EventLog>>,
}

fn new_db(root: &Path) -> Db {
    let conn = Connection::open_in_memory().unwrap();
    Db::run_migrations_on(&conn).unwrap();
    crate::db::register_unicode_lower(&conn).unwrap();
    let conn = Arc::new(crate::db::ConnMutex::new(conn));
    Db {
        read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
        conn,
        data_dir: Arc::new(Mutex::new(root.to_path_buf())),
        local_dir: Arc::new(Mutex::new(root.to_path_buf())),
    }
}

fn engine_on(shared: &Path, id: &str) -> (ReplayEngine, Arc<EventLog>) {
    fs::create_dir_all(shared.join("logs")).unwrap();
    let log_path = shared.join("logs").join(format!("{id}.jsonl"));
    let log = Arc::new(EventLog::open(&log_path, id, false).unwrap());
    (
        ReplayEngine::new(shared.to_path_buf(), id.to_string(), log.clone()),
        log,
    )
}

fn synced(id: &'static str, shared: &Path, root: &Path) -> Dev {
    let (engine, log) = engine_on(shared, id);
    Dev {
        id,
        db: new_db(root),
        shared: Some(shared.to_path_buf()),
        engine: Some(engine),
        log: Some(log),
    }
}

fn standalone(id: &'static str, root: &Path) -> Dev {
    Dev {
        id,
        db: new_db(root),
        shared: None,
        engine: None,
        log: None,
    }
}

impl Dev {
    /// What a command does: change the row and queue its event.
    fn write(&self, ts: i64, body: EventBody) {
        let conn = self.db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        let event = Event {
            id: Ulid::new().to_string(),
            ts,
            device: self.id.to_string(),
            v: EVENT_SCHEMA_VERSION,
            body: body.clone(),
            extra: Map::new(),
        };
        merge::apply_event(&tx, &event).unwrap();
        tx.execute(
            "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, 0)",
            params![
                uuid::Uuid::new_v4().to_string(),
                ts,
                serde_json::to_string(&body).unwrap()
            ],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    fn tick(&self) {
        if let Some(engine) = &self.engine {
            engine.tick(&self.db).unwrap();
        }
    }

    fn state(&self) -> String {
        let conn = self.db.reader();
        let state = dump_state(&conn).unwrap();
        serde_json::to_string_pretty(&state).unwrap()
    }

    fn count(&self, table: &str) -> i64 {
        let conn = self.db.reader();
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    }

    fn has(&self, table: &str, id: &str) -> bool {
        let conn = self.db.reader();
        conn.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE id = ?1"),
            params![id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
            > 0
    }

    fn color(&self, id: &str) -> String {
        let conn = self.db.reader();
        conn.query_row(
            "SELECT color FROM highlights WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// Prototype export: the whole synced state, as a snapshot under a fresh
    /// ULID, `truncated_before = None` (same shape `from_legacy_db` writes).
    fn export(&self) -> Snapshot {
        let state = {
            let conn = self.db.reader();
            dump_state(&conn).unwrap()
        };
        Snapshot {
            v: SNAPSHOT_SCHEMA_VERSION,
            device: self.id.to_string(),
            id: Ulid::new().to_string(),
            generated_at: chrono::Utc::now().timestamp_millis(),
            truncated_before: None,
            state,
        }
    }

    /// Prototype import. The peer id is derived from (this device, source
    /// device), so the file has exactly one writer — this device — and can
    /// never collide with a real device's log, snapshot or watermark.
    fn import(&self, export: &Snapshot) -> ImportResult {
        let peer = import_peer_id(self.id, &export.device);
        let mut snap = export.clone();
        snap.device = peer.clone();
        match &self.shared {
            Some(shared) => {
                let path = shared
                    .join("logs")
                    .join(format!("{peer}.snapshot.json"));
                if path.exists() {
                    let existing = Snapshot::read_from(&path).unwrap();
                    if existing.id.as_str() >= snap.id.as_str() {
                        return ImportResult::NotNewer;
                    }
                }
                snap.write_atomic(&path).unwrap();
                self.tick();
                ImportResult::Written
            }
            None => {
                let mut conn = self.db.conn.lock().unwrap();
                let tx = conn.transaction().unwrap();
                let outcome = snap.apply_peer(&tx, &peer).unwrap();
                tx.commit().unwrap();
                match outcome {
                    ApplyOutcome::Applied => ImportResult::Written,
                    _ => ImportResult::NotNewer,
                }
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum ImportResult {
    Written,
    NotNewer,
}

fn import_peer_id(importer: &str, source: &str) -> String {
    let digest = Sha256::digest(format!("lantern-import\0{importer}\0{source}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string()
}

fn book(id: &str) -> EventBody {
    EventBody::BookImport(BookImportPayload {
        id: id.into(),
        title: format!("Book {id}"),
        author: "Author".into(),
        description: None,
        cover_path: None,
        file_path: format!("books/{id}.epub"),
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

fn highlight(id: &str, book: &str) -> EventBody {
    EventBody::HighlightAdd(HighlightPayload {
        id: id.into(),
        book_id: book.into(),
        cfi_range: format!("epubcfi(/6/{id})"),
        color: "yellow".into(),
        text_content: Some(format!("passage {id}")),
    })
}

fn color(id: &str, c: &str) -> EventBody {
    EventBody::HighlightColorSet {
        id: id.into(),
        color: c.into(),
    }
}

struct World {
    _dir: TempDir,
    root: PathBuf,
    icloud: PathBuf,
}

fn world() -> World {
    let dir = TempDir::new().unwrap();
    let root = dir.path().to_path_buf();
    let icloud = root.join("icloud");
    fs::create_dir_all(icloud.join("logs")).unwrap();
    World {
        _dir: dir,
        root,
        icloud,
    }
}

impl World {
    fn local(&self, name: &str) -> PathBuf {
        let p = self.root.join(name);
        fs::create_dir_all(&p).unwrap();
        p
    }
}

/// 1. Merge, not replace; the rest of the group gets it with no extra code.
#[test]
fn import_reaches_the_whole_group_and_keeps_local_rows() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));

    a.write(1_000, book("a1"));
    a.write(1_001, highlight("ha", "a1"));
    a.tick();
    a2.tick();
    win.write(1_100, book("w1"));
    win.write(1_101, highlight("hw", "w1"));

    assert_eq!(a.import(&win.export()), ImportResult::Written);
    a2.tick();

    for dev in [&a, &a2] {
        assert!(dev.has("books", "a1") && dev.has("books", "w1"));
        assert!(dev.has("highlights", "ha") && dev.has("highlights", "hw"));
    }
    assert_eq!(a.state(), a2.state());
}

/// 2. A newer export from the same source replaces the file and moves the
///    whole group; an older one is refused before anything is written.
#[test]
fn newer_export_updates_the_group_older_one_is_refused() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));

    win.write(1_000, book("w1"));
    win.write(1_001, highlight("hw", "w1"));
    let first = win.export();
    a.import(&first);
    a2.tick();

    win.write(2_000, color("hw", "red"));
    win.write(2_001, book("w2"));
    let second = win.export();
    assert_eq!(a.import(&second), ImportResult::Written);
    a2.tick();
    for dev in [&a, &a2] {
        assert_eq!(dev.color("hw"), "red");
        assert!(dev.has("books", "w2"));
    }

    // The older file again: refused by the pre-write check, so the file in
    // the shared folder stays at `second`.
    assert_eq!(a.import(&first), ImportResult::NotNewer);
    let peer = import_peer_id(A, W);
    let on_disk = Snapshot::read_from(
        &w.icloud.join("logs").join(format!("{peer}.snapshot.json")),
    )
    .unwrap();
    assert_eq!(on_disk.id, second.id);

    // Even without that check, the engine would not regress: an older id is
    // below the peer's watermark and lands as HeaderOnly (rows skipped).
    let mut snap = first.clone();
    snap.device = peer.clone();
    let mut conn = a2.db.conn.lock().unwrap();
    let tx = conn.transaction().unwrap();
    assert_eq!(snap.apply_peer(&tx, &peer).unwrap(), ApplyOutcome::HeaderOnly);
    drop(tx);
    drop(conn);
    assert_eq!(a2.color("hw"), "red");
}

/// 3. Both directions once (Apple group <-> a Windows/Android device that is
///    not in it): every device ends with the same rows, and a field edited on
///    both sides resolves the same way everywhere (later clock wins).
#[test]
fn both_directions_converge_with_last_writer_wins() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));

    a.write(1_000, book("shared"));
    a.write(1_001, highlight("h", "shared"));
    a.tick();
    a2.tick();
    // Windows gets the Apple side first.
    assert_eq!(win.import(&a.export()), ImportResult::Written);
    assert_eq!(win.color("h"), "yellow");

    // Both edit the same highlight while apart; Apple's edit is later.
    win.write(2_000, color("h", "red"));
    win.write(2_001, book("w1"));
    a2.write(3_000, color("h", "blue"));
    a2.write(3_001, book("a2only"));
    a2.tick();
    a.tick();

    // Exchange both ways.
    assert_eq!(a.import(&win.export()), ImportResult::Written);
    a2.tick();
    assert_eq!(win.import(&a.export()), ImportResult::Written);

    for dev in [&a, &a2, &win] {
        assert_eq!(dev.color("h"), "blue", "{}", dev.id);
        assert!(dev.has("books", "w1") && dev.has("books", "a2only"));
    }
    assert_eq!(a.state(), a2.state());
    assert_eq!(a.state(), win.state());
}

/// 4. Group <-> group, both sides synced (iCloud group and a WebDAV group).
///    Each side imports the other's export once; all four devices converge.
#[test]
fn icloud_group_and_webdav_group_converge() {
    let w = world();
    let dav = w.root.join("webdav");
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let x = synced(W, &dav, &w.local("x"));
    let x2 = synced(W2, &dav, &w.local("x2"));

    a.write(1_000, book("apple"));
    a.tick();
    a2.tick();
    x.write(1_100, book("android"));
    x.write(1_101, highlight("hx", "android"));
    x.tick();
    x2.tick();
    x2.write(1_200, color("hx", "green"));
    x2.tick();
    x.tick();

    a2.import(&x.export());
    a.tick();
    x2.import(&a.export());
    x.tick();

    let reference = a.state();
    for dev in [&a2, &x, &x2] {
        assert_eq!(dev.state(), reference, "{}", dev.id);
    }
    assert_eq!(x.color("hx"), "green");
    assert_eq!(a.color("hx"), "green");
}

/// 5. A device that joins the group later bootstraps the imported data from
///    the import file like any peer — and, once the importer has compacted,
///    from the importer's own snapshot too, because compaction seeds from the
///    full local state.
#[test]
fn a_device_joining_later_gets_imported_data() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let win = standalone(W, &w.local("w"));
    a.write(1_000, book("a1"));
    a.tick();
    win.write(1_100, book("w1"));
    a.import(&win.export());

    let a3 = synced(A3, &w.icloud, &w.local("a3"));
    a3.tick();
    assert!(a3.has("books", "w1"));
    assert_eq!(a3.state(), a.state());

    // Compaction folds the importer's whole local state into its snapshot.
    let report = crate::sync::snapshot::compact_own_log(
        &w.icloud,
        a.log.as_ref().unwrap(),
        &a.db,
    )
    .unwrap();
    assert!(report.snapshot_written);
    let own = Snapshot::read_from(&w.icloud.join("logs").join(format!("{A}.snapshot.json")))
        .unwrap();
    assert!(own.state.books.contains_key("w1"));
}

/// 5b. ...but deleting the import file is NOT safe for devices that already
///     follow the importer's log and never read the import file: the
///     importer's compacted snapshot carries the rows, yet its id is at or
///     below their watermark, so they take it HeaderOnly and skip the rows.
///     The import file has to stay in the folder (replaced by newer imports).
#[test]
fn deleting_the_import_file_strands_a_peer_that_had_not_read_it() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));
    a.write(1_000, book("a1"));
    a.tick();
    a2.tick();
    win.write(1_100, book("w1"));
    a.import(&win.export());
    // a2 does NOT tick here. The importer compacts, then the file goes away.
    crate::sync::snapshot::compact_own_log(&w.icloud, a.log.as_ref().unwrap(), &a.db).unwrap();
    let peer = import_peer_id(A, W);
    fs::remove_file(w.icloud.join("logs").join(format!("{peer}.snapshot.json"))).unwrap();
    a2.tick();
    assert!(!a2.has("books", "w1"), "documents the hazard: the row never arrives");
}

/// 6. Two members of one group import from the same source: two files, one
///    writer each, same result; the import "device" has no manifest, so it is
///    not listed under Other devices.
#[test]
fn two_importers_in_one_group_do_not_share_a_file() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));
    win.write(1_000, book("w1"));
    let e = win.export();
    a.import(&e);
    a2.import(&e);
    a.tick();
    assert_ne!(import_peer_id(A, W), import_peer_id(A2, W));
    assert_eq!(a.state(), a2.state());

    let listed: Vec<String> = peers::list_peers(&w.icloud, A)
        .unwrap()
        .into_iter()
        .map(|p| p.device_uuid)
        .collect();
    assert!(!listed.contains(&import_peer_id(A, W)));
}

/// 7. Deletions travel: a tombstone in the export removes the row on import
///    (same rule as live sync — a delete beats an earlier insert).
#[test]
fn a_delete_in_the_export_removes_the_row_everywhere() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let a2 = synced(A2, &w.icloud, &w.local("a2"));
    let win = standalone(W, &w.local("w"));
    a.write(1_000, book("a1"));
    a.write(1_001, highlight("ha", "a1"));
    a.tick();
    a2.tick();
    win.import(&a.export());
    win.write(2_000, EventBody::HighlightDelete { id: "ha".into() });
    a.import(&win.export());
    a2.tick();
    for dev in [&a, &a2] {
        assert!(!dev.has("highlights", "ha"), "{}", dev.id);
        assert!(dev.has("books", "a1"));
    }
}

/// 8. Re-importing the same file, or a file this device exported itself,
///    changes nothing.
#[test]
fn same_file_twice_and_own_export_are_no_ops() {
    let w = world();
    let a = synced(A, &w.icloud, &w.local("a"));
    let win = standalone(W, &w.local("w"));
    win.write(1_000, book("w1"));
    let e = win.export();
    assert_eq!(a.import(&e), ImportResult::Written);
    let before = a.state();
    assert_eq!(a.import(&e), ImportResult::NotNewer);
    assert_eq!(win.import(&win.export()), ImportResult::Written);
    assert_eq!(a.state(), before);
    assert_eq!(win.count("books"), 1);
}

/// 9. Standalone import, then sync turned on: the import watermark lives
///    under the derived id, so it cannot hide a real peer's log.
#[test]
fn standalone_import_watermark_does_not_touch_real_peers() {
    let w = world();
    let win = standalone(W, &w.local("w"));
    let a = synced(A, &w.icloud, &w.local("a"));
    a.write(1_000, book("a1"));
    a.tick();
    win.import(&a.export());
    let conn = win.db.reader();
    let peers: Vec<String> = conn
        .prepare("SELECT peer_device FROM _replay_state")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(peers, vec![import_peer_id(W, A)]);
}
