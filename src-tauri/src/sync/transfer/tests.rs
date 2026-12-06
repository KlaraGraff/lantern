//! Export / import through real `.lantern` files, between devices with sync
//! off, devices in one sync folder, and two sync folders.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};
use serde_json::Map;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use ulid::Ulid;

use super::*;
use crate::sync::events::*;
use crate::sync::log::EventLog;
use crate::sync::merge;
use crate::sync::replay::ReplayEngine;

const A: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const A2: &str = "aaaaaaaa-0000-4000-8000-000000000002";
const W: &str = "bbbbbbbb-0000-4000-8000-000000000001";
const W2: &str = "bbbbbbbb-0000-4000-8000-000000000002";

/// Makes the import's commit fail on this thread, after the shared file is
/// written: the one failure a bad file cannot reach, since a bad file fails
/// the size check on the scratch copy first.
pub(super) mod fail_point {
    use std::cell::Cell;

    use crate::error::{AppError, AppResult};

    thread_local! {
        static BEFORE_COMMIT: Cell<bool> = const { Cell::new(false) };
        static MERGED_CAP: Cell<Option<u64>> = const { Cell::new(None) };
    }

    /// A small stand-in for the 64 MB cap, so a test library can pass it.
    pub(in crate::sync::transfer) fn merged_cap() -> Option<u64> {
        MERGED_CAP.with(Cell::get)
    }

    pub(super) fn set_merged_cap(cap: Option<u64>) {
        MERGED_CAP.with(|c| c.set(cap));
    }

    pub(in crate::sync::transfer) fn before_commit() -> AppResult<()> {
        if BEFORE_COMMIT.with(|armed| armed.replace(false)) {
            return Err(AppError::Other("injected: commit failed".into()));
        }
        Ok(())
    }

    pub(super) fn fail_next_commit() {
        BEFORE_COMMIT.with(|armed| armed.set(true));
    }
}

struct Dev {
    id: &'static str,
    db: Db,
    local: PathBuf,
    shared: Option<PathBuf>,
    engine: Option<ReplayEngine>,
}

/// A library in a file in `local`, as on a device: the merge estimate copies
/// its synced tables from the file. `root` is where its book files live.
fn new_db(root: &Path, local: &Path) -> Db {
    let conn = Connection::open(local.join("lantern-test.db")).unwrap();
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

fn synced(id: &'static str, shared: &Path, local: PathBuf) -> Dev {
    fs::create_dir_all(shared.join("logs")).unwrap();
    let log_path = shared.join("logs").join(format!("{id}.jsonl"));
    let log = Arc::new(EventLog::open(&log_path, id, false).unwrap());
    let engine = ReplayEngine::new(shared.to_path_buf(), id.to_string(), log);
    // What a tick does first on a real device: announce itself.
    peers::write_own_manifest(shared, id, id, "macos", "test", 1).unwrap();
    Dev {
        id,
        db: new_db(shared, &local),
        local,
        shared: Some(shared.to_path_buf()),
        engine: Some(engine),
    }
}

fn standalone(id: &'static str, local: PathBuf) -> Dev {
    Dev {
        id,
        db: new_db(&local, &local),
        local,
        shared: None,
        engine: None,
    }
}

impl Dev {
    fn data_dir(&self) -> PathBuf {
        self.shared.clone().unwrap_or_else(|| self.local.clone())
    }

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

    fn target(&self) -> Target<'_> {
        Target {
            db: &self.db,
            data_dir: self.shared.as_deref().unwrap_or(&self.local),
            local_dir: &self.local,
            device: self.id,
            shared_dir: self.shared.as_deref(),
        }
    }

    fn export_to(&self, dir: &Path, include_books: bool) -> PathBuf {
        let dest = dir.join(format!("{}-{}.lantern", self.id, Ulid::new()));
        export(
            &self.db,
            &self.data_dir(),
            &Source {
                device: self.id,
                device_name: "Test PC",
                platform: "windows",
                app_version: "9.9.9",
            },
            &dest,
            ExportOptions { include_books },
        )
        .unwrap();
        dest
    }

    fn import(&self, file: &Path) -> AppResult<ImportReport> {
        let report = import(&self.target(), file);
        self.tick();
        report
    }

    fn state(&self) -> String {
        let conn = self.db.reader();
        serde_json::to_string_pretty(&snapshot::dump_state(&conn).unwrap()).unwrap()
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

    fn scalar<T: rusqlite::types::FromSql>(&self, sql: &str, id: &str) -> T {
        let conn = self.db.reader();
        conn.query_row(sql, params![id], |r| r.get(0)).unwrap()
    }
}

struct World {
    _dir: TempDir,
    root: PathBuf,
}

fn world() -> World {
    let dir = TempDir::new().unwrap();
    World {
        root: dir.path().to_path_buf(),
        _dir: dir,
    }
}

impl World {
    fn dir(&self, name: &str) -> PathBuf {
        let p = self.root.join(name);
        fs::create_dir_all(&p).unwrap();
        p
    }
}

fn book(id: &str, sha: Option<&str>) -> EventBody {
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
        source_sha256: sha.map(str::to_string),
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

/// A book with its file on disk and a cover in `cover_data`, the way an
/// import leaves it.
fn book_with_files(dev: &Dev, ts: i64, id: &str) {
    dev.write(ts, book(id, Some(&format!("sha-{id}"))));
    let path = dev.data_dir().join(format!("books/{id}.epub"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, format!("epub bytes of {id}")).unwrap();
    let cover = format!("cover of {id}").into_bytes();
    let cover_path = covers::relative_path(id, &cover);
    dev.db
        .conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books SET cover_data = ?1, cover_path = ?2 WHERE id = ?3",
            params![cover, cover_path, id],
        )
        .unwrap();
}

fn font(dev: &Dev, ts: i64) -> String {
    let bytes = b"font bytes".to_vec();
    let file_name = format!("{:x}.ttf", Sha256::digest(&bytes));
    let path = dev.data_dir().join("imported-fonts").join(&file_name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, &bytes).unwrap();
    dev.write(
        ts,
        EventBody::CustomFontUpsert(CustomFontPayload {
            id: "font-1".into(),
            family_name: "Test Serif".into(),
            file_name: file_name.clone(),
            format: "truetype".into(),
            file_size: bytes.len() as i64,
            created_at: ts,
        }),
    );
    file_name
}

fn zip_names(file: &Path) -> Vec<String> {
    let zip = zip::ZipArchive::new(fs::File::open(file).unwrap()).unwrap();
    let mut names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    names.sort();
    names
}

/// A hand-built export, for files a real Lantern would never write.
fn craft(dest: &Path, manifest: &TransferManifest, snapshot: &[u8], extra: &[(&str, &[u8])]) {
    let file = fs::File::create(dest).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(true);
    zip.start_file(MANIFEST, options).unwrap();
    zip.write_all(&serde_json::to_vec(manifest).unwrap())
        .unwrap();
    zip.start_file(SNAPSHOT, options).unwrap();
    zip.write_all(snapshot).unwrap();
    for (name, bytes) in extra {
        zip.start_file(*name, options).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap();
}

fn read_back(file: &Path) -> (TransferManifest, Vec<u8>) {
    let mut zip = zip::ZipArchive::new(fs::File::open(file).unwrap()).unwrap();
    let mut manifest = String::new();
    std::io::Read::read_to_string(&mut zip.by_name(MANIFEST).unwrap(), &mut manifest).unwrap();
    let mut snapshot = Vec::new();
    std::io::Read::read_to_end(&mut zip.by_name(SNAPSHOT).unwrap(), &mut snapshot).unwrap();
    (serde_json::from_str(&manifest).unwrap(), snapshot)
}

fn blocked(result: AppResult<ImportReport>) -> String {
    match result {
        Err(AppError::Other(message)) => message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------

#[test]
fn export_file_carries_manifest_snapshot_books_covers_and_fonts() {
    let w = world();
    let win = standalone(W, w.dir("w"));
    book_with_files(&win, 1_000, "w1");
    let font_file = font(&win, 1_001);
    win.write(1_002, highlight("hw", "w1"));

    let file = win.export_to(&w.dir("out"), true);
    let cover = win.scalar::<String>("SELECT cover_path FROM books WHERE id = ?1", "w1");
    assert_eq!(
        zip_names(&file),
        vec![
            "books/w1.epub".to_string(),
            cover,
            format!("imported-fonts/{font_file}"),
            MANIFEST.to_string(),
            SNAPSHOT.to_string(),
        ]
    );
    let (manifest, _) = read_back(&file);
    assert_eq!(manifest.format, FORMAT);
    assert_eq!(manifest.device, W);
    assert_eq!(manifest.v, compat::SNAPSHOT_BASELINE);
    assert_eq!(manifest.min_reader, compat::SNAPSHOT_BASELINE);
    assert_eq!(manifest.writer_v, compat::READER_SNAPSHOT_VERSION);
    assert_eq!(manifest.counts.books, 1);
    assert_eq!(manifest.counts.highlights, 1);
    assert_eq!(manifest.counts.book_files, 1);
    assert!(manifest.includes_books);
}

#[test]
fn unticking_books_leaves_the_files_out_but_keeps_the_rows() {
    let w = world();
    let win = standalone(W, w.dir("w"));
    book_with_files(&win, 1_000, "w1");
    let file = win.export_to(&w.dir("out"), false);
    assert!(!zip_names(&file).contains(&"books/w1.epub".to_string()));
    let (manifest, _) = read_back(&file);
    assert!(!manifest.includes_books);
    assert_eq!(manifest.counts.books, 1);
    assert_eq!(manifest.counts.book_files, 0);

    let a = standalone(A, w.dir("a"));
    a.import(&file).unwrap();
    assert!(a.has("books", "w1"));
    assert!(!a.local.join("books/w1.epub").exists());
}

#[test]
fn standalone_to_group_merges_and_reaches_every_member_with_files() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let a2 = synced(A2, &icloud, w.dir("a2"));
    let win = standalone(W, w.dir("w"));
    a.write(1_000, book("a1", None));
    a.tick();
    a2.tick();
    book_with_files(&win, 1_100, "w1");
    win.write(1_101, highlight("hw", "w1"));

    let file = win.export_to(&w.dir("out"), true);
    let preview = inspect(&a.target(), &file).unwrap();
    assert_eq!(preview.block, None);
    assert_eq!(preview.new_books, 1);
    let report = a.import(&file).unwrap();
    assert!(report.shared);
    assert_eq!(report.files_copied, 2); // the book and its cover
    a2.tick();

    for dev in [&a, &a2] {
        assert!(
            dev.has("books", "a1") && dev.has("books", "w1"),
            "{}",
            dev.id
        );
        assert!(dev.has("highlights", "hw"));
        let cover: Vec<u8> = dev.scalar("SELECT cover_data FROM books WHERE id = ?1", "w1");
        assert_eq!(cover, b"cover of w1".to_vec(), "{}", dev.id);
    }
    assert_eq!(
        fs::read(icloud.join("books/w1.epub")).unwrap(),
        b"epub bytes of w1"
    );
    assert_eq!(a.state(), a2.state());
    // Rows keep their real writer; only the snapshot header names the
    // derived peer.
    let writer: String = a.scalar(
        "SELECT updated_by_device FROM highlights WHERE id = ?1",
        "hw",
    );
    assert_eq!(writer, W);
    let on_disk =
        Snapshot::read_from(&import_snapshot_path(&icloud, &import_peer_id(A, W))).unwrap();
    assert_eq!(on_disk.device, import_peer_id(A, W));
    // ... and the device that imported it, for a relay to the drive.
    let header: serde_json::Value = serde_json::from_slice(
        &fs::read(import_snapshot_path(&icloud, &import_peer_id(A, W))).unwrap(),
    )
    .unwrap();
    assert_eq!(header["imported_by"], A);
}

#[test]
fn group_to_group_both_ways_converges() {
    let w = world();
    let icloud = w.dir("icloud");
    let dav = w.dir("dav");
    let a = synced(A, &icloud, w.dir("a"));
    let a2 = synced(A2, &icloud, w.dir("a2"));
    let x = synced(W, &dav, w.dir("x"));
    let x2 = synced(W2, &dav, w.dir("x2"));
    a.write(1_000, book("apple", None));
    a.write(1_001, highlight("h", "apple"));
    a.tick();
    a2.tick();
    x.write(1_100, book("android", None));
    x.tick();
    x2.tick();

    x2.import(&a.export_to(&w.dir("out"), true)).unwrap();
    x.tick();
    // Both sides edit the same highlight while apart; the later one wins.
    x.write(
        2_000,
        EventBody::HighlightColorSet {
            id: "h".into(),
            color: "red".into(),
        },
    );
    x.tick();
    a2.write(
        3_000,
        EventBody::HighlightColorSet {
            id: "h".into(),
            color: "blue".into(),
        },
    );
    a2.tick();
    a.tick();

    a.import(&x.export_to(&w.dir("out"), true)).unwrap();
    a2.tick();
    x.import(&a2.export_to(&w.dir("out"), true)).unwrap();
    x2.tick();

    let reference = a.state();
    for dev in [&a2, &x, &x2] {
        assert_eq!(dev.state(), reference, "{}", dev.id);
    }
    let color: String = x2.scalar("SELECT color FROM highlights WHERE id = ?1", "h");
    assert_eq!(color, "blue");
}

#[test]
fn an_older_or_repeated_file_is_refused() {
    let w = world();
    let a = synced(A, &w.dir("icloud"), w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let first = win.export_to(&w.dir("out"), true);
    win.write(2_000, book("w2", None));
    let second = win.export_to(&w.dir("out"), true);

    a.import(&second).unwrap();
    assert_eq!(
        inspect(&a.target(), &first).unwrap().block,
        Some(ImportBlock::NotNewer)
    );
    assert_eq!(
        blocked(a.import(&first)),
        "TRANSFER_IMPORT_BLOCKED:NOT_NEWER"
    );
    assert_eq!(
        blocked(a.import(&second)),
        "TRANSFER_IMPORT_BLOCKED:NOT_NEWER"
    );

    // Same with sync off, where only the local record and watermark know.
    let b = standalone(A2, w.dir("b"));
    b.import(&second).unwrap();
    assert_eq!(
        blocked(b.import(&first)),
        "TRANSFER_IMPORT_BLOCKED:NOT_NEWER"
    );
}

#[test]
fn own_export_and_same_sync_group_are_refused() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let a2 = synced(A2, &icloud, w.dir("a2"));
    a.write(1_000, book("a1", None));
    let own = a.export_to(&w.dir("out"), true);
    assert_eq!(
        inspect(&a.target(), &own).unwrap().block,
        Some(ImportBlock::OwnExport)
    );
    assert_eq!(
        blocked(a.import(&own)),
        "TRANSFER_IMPORT_BLOCKED:OWN_EXPORT"
    );
    // a2 shares the folder with a: a's manifest is in `devices/`.
    assert_eq!(
        inspect(&a2.target(), &own).unwrap().block,
        Some(ImportBlock::SameSyncGroup)
    );
    assert_eq!(
        blocked(a2.import(&own)),
        "TRANSFER_IMPORT_BLOCKED:SAME_SYNC_GROUP"
    );
}

#[test]
fn a_file_from_a_newer_lantern_is_refused_before_its_snapshot_is_read() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (mut manifest, _) = read_back(&win.export_to(&w.dir("out"), false));
    manifest.v = compat::READER_SNAPSHOT_VERSION + 1;
    manifest.min_reader = compat::READER_SNAPSHOT_VERSION + 1;
    let file = w.dir("out").join("newer.lantern");
    // The snapshot is not even JSON: the manifest alone decides.
    craft(&file, &manifest, b"not json", &[]);
    let preview = inspect(&a.target(), &file).unwrap();
    assert_eq!(preview.block, Some(ImportBlock::NewerVersion));
    assert_eq!(
        blocked(a.import(&file)),
        "TRANSFER_IMPORT_BLOCKED:NEWER_VERSION"
    );
    assert!(!a.has("books", "w1"));

    // Content sync could skip (min_reader at or below this build) is refused
    // too: an import has to be understood completely.
    manifest.min_reader = compat::READER_SNAPSHOT_VERSION;
    let (_, snapshot) = read_back(&win.export_to(&w.dir("out"), false));
    let snap: Snapshot = serde_json::from_slice(&snapshot).unwrap();
    manifest.snapshot_id = snap.id.clone();
    let skippable = w.dir("out").join("skippable.lantern");
    craft(&skippable, &manifest, &snapshot, &[]);
    let preview = inspect(&a.target(), &skippable).unwrap();
    assert_eq!(preview.block, Some(ImportBlock::NewerVersion));
    assert_eq!(preview.counts, None);
    assert!(a.import(&skippable).is_err());
}

#[test]
fn snapshot_header_and_manifest_carry_the_same_requirement() {
    let w = world();
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (manifest, snapshot) = read_back(&win.export_to(&w.dir("out"), false));
    let snap: Snapshot = serde_json::from_slice(&snapshot).unwrap();
    assert_eq!(snap.v, manifest.v);
    assert_eq!(
        compat::snapshot_requirement(&snap.state),
        compat::Requirement::from_wire(manifest.v, Some(manifest.min_reader))
    );
}

#[test]
fn counts_come_from_the_snapshot_not_the_manifest() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    win.write(1_001, highlight("hw", "w1"));
    let (mut manifest, snapshot) = read_back(&win.export_to(&w.dir("out"), false));
    manifest.counts.books = 999;
    manifest.counts.highlights = 999;
    let file = w.dir("out").join("lying.lantern");
    craft(&file, &manifest, &snapshot, &[]);
    let counts = inspect(&a.target(), &file).unwrap().counts.unwrap();
    assert_eq!((counts.books, counts.highlights), (1, 1));
}

#[test]
fn books_deleted_here_are_not_counted_as_new() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("gone", None));
    win.write(1_001, book("fresh", None));
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    a.write(2_000, EventBody::BookDelete { id: "gone".into() });
    win.write(3_000, highlight("h", "fresh"));
    let preview = inspect(&a.target(), &win.export_to(&w.dir("out"), false)).unwrap();
    assert_eq!(preview.new_books, 0);
    assert_eq!(preview.deleted_here, 1);
}

#[test]
fn merged_size_counts_both_sides_once() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    for i in 0..20 {
        a.write(1_000 + i, book(&format!("a{i}"), None));
        win.write(2_000 + i, book(&format!("w{i}"), None));
    }
    let size_of = |dev: &Dev| {
        let conn = dev.db.reader();
        serde_json::to_vec(&snapshot::dump_state(&conn).unwrap())
            .unwrap()
            .len() as u64
    };
    let (_, bytes) = read_back(&win.export_to(&w.dir("out"), false));
    let snap: Snapshot = serde_json::from_slice(&bytes).unwrap();
    let merged = merged_snapshot_bytes(&a.target(), snap.clone()).unwrap();
    assert!(merged > size_of(&a) && merged > size_of(&win), "{merged}");
    // The same data again adds nothing.
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    let again = merged_snapshot_bytes(&a.target(), snap).unwrap();
    assert!(
        again.abs_diff(size_of(&a)) < 512,
        "{again} vs {}",
        size_of(&a)
    );
}

#[test]
fn the_estimate_copies_the_whole_snapshot_and_no_cover_images() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    book_with_files(&a, 1_000, "a1");
    a.write(1_100, highlight("h1", "a1"));
    font(&a, 1_200);
    {
        let conn = a.db.conn.lock().unwrap();
        // A cover image in the row: not part of a snapshot, so not copied.
        conn.execute_batch("UPDATE books SET cover_data = zeroblob(2000000);")
            .unwrap();
    }
    let scratch = TempDir::new().unwrap();
    let mut copy = Connection::open(scratch.path().join("c.db")).unwrap();
    crate::db::register_unicode_lower(&copy).unwrap();
    Db::run_migrations_on_scratch(&copy).unwrap();
    let source = a.local.join("lantern-test.db");
    copy_synced_tables(&mut copy, source.to_str().unwrap()).unwrap();

    let dump =
        |conn: &Connection| serde_json::to_string(&snapshot::dump_state(conn).unwrap()).unwrap();
    assert_eq!(dump(&copy), dump(&a.db.reader()));
    let covers: i64 = copy
        .query_row(
            "SELECT count(*) FROM books WHERE cover_data IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(covers, 0);
    // The triggers are back for the merge.
    let triggers = |conn: &Connection| -> i64 {
        conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'trigger'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    let fresh = Connection::open_in_memory().unwrap();
    crate::db::register_unicode_lower(&fresh).unwrap();
    Db::run_migrations_on_scratch(&fresh).unwrap();
    assert_eq!(triggers(&copy), triggers(&fresh));
}

#[test]
fn estimates_left_by_a_forced_quit_are_swept_at_start() {
    let w = world();
    let local = w.dir("local");
    let left = local.join(".transfer-estimate-abc123");
    fs::create_dir_all(&left).unwrap();
    fs::write(left.join("estimate.db"), b"x").unwrap();
    fs::write(local.join("lantern.db"), b"keep").unwrap();
    fs::create_dir_all(local.join("books")).unwrap();
    sweep_leftover_estimates(&local);
    assert!(!left.exists());
    assert!(local.join("lantern.db").exists());
    assert!(local.join("books").exists());
    // And an estimate that finishes leaves nothing either.
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (_, bytes) = read_back(&win.export_to(&w.dir("out"), false));
    merged_snapshot_bytes(&a.target(), serde_json::from_slice(&bytes).unwrap()).unwrap();
    let names: Vec<String> = fs::read_dir(&a.local)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !names.iter().any(|n| n.starts_with(".transfer-estimate-")),
        "{names:?}"
    );
}

#[test]
fn a_file_that_fails_its_checks_leaves_no_file_and_no_record() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (manifest, bytes) = read_back(&win.export_to(&w.dir("out"), false));
    // Parses, but `apply_peer` rejects it: a book path outside `books/`.
    let mut snap: Snapshot = serde_json::from_slice(&bytes).unwrap();
    snap.state.books.get_mut("w1").unwrap().file_path = "elsewhere/w1.epub".into();
    let file = w.dir("out").join("bad.lantern");
    craft(&file, &manifest, &serde_json::to_vec(&snap).unwrap(), &[]);
    assert!(a.import(&file).is_err());
    assert!(!import_snapshot_path(&icloud, &import_peer_id(A, W)).exists());
    assert!(owned_import_peers(&a.local).is_empty());
    assert!(!a.has("books", "w1"));
    // Nothing recorded, so the good file still goes in afterwards.
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    assert!(a.has("books", "w1"));
}

#[test]
fn a_failure_before_the_file_is_out_puts_the_previous_record_back() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    let peer = import_peer_id(A, W);
    win.write(1_000, book("w1", None));
    let first = win.export_to(&w.dir("out"), false);
    a.import(&first).unwrap();
    let recorded = read_imports(&a.local);
    assert_eq!(recorded.len(), 1);

    // The second import cannot write its file: a folder sits where it goes.
    win.write(2_000, book("w2", None));
    let second = win.export_to(&w.dir("out"), false);
    let path = import_snapshot_path(&icloud, &peer);
    let first_bytes = fs::read(&path).unwrap();
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(import(&a.target(), &second).is_err());
    assert!(!a.has("books", "w2"), "the merge rolled back");
    assert_eq!(
        read_imports(&a.local)[0].snapshot_id,
        recorded[0].snapshot_id,
        "the record is the first import's again"
    );

    // Same with nothing imported before: no record at all.
    let b = synced(A2, &w.dir("icloud-b"), w.dir("b"));
    let path_b = import_snapshot_path(b.shared.as_deref().unwrap(), &import_peer_id(A2, W));
    fs::create_dir(&path_b).unwrap();
    assert!(import(&b.target(), &second).is_err());
    assert!(owned_import_peers(&b.local).is_empty());

    // Once the way is clear the same file goes in.
    fs::remove_dir(&path).unwrap();
    fs::write(&path, first_bytes).unwrap();
    a.import(&second).unwrap();
    assert!(a.has("books", "w2"));
}

#[test]
fn a_commit_that_fails_after_the_file_is_out_keeps_its_record_and_heals() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let a2 = synced(A2, &icloud, w.dir("a2"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let file = win.export_to(&w.dir("out"), false);
    let peer = import_peer_id(A, W);

    fail_point::fail_next_commit();
    assert!(import(&a.target(), &file).is_err());
    assert!(!a.has("books", "w1"), "the merge rolled back");
    let path = import_snapshot_path(&icloud, &peer);
    assert!(path.exists(), "the file was already out");
    assert_eq!(
        owned_import_peers(&a.local),
        vec![peer.clone()],
        "so it stays on the record: leaving sync removes it"
    );
    assert!(owned_sync_files(&a.local, &icloud, A).contains(&path));

    // The next sync pass on this device merges it, and the rest of the
    // group gets it either way.
    a.tick();
    a2.tick();
    assert!(a.has("books", "w1"));
    assert!(a2.has("books", "w1"));
    // Retrying is refused as already imported, not taken twice.
    assert_eq!(
        blocked(import(&a.target(), &file)),
        "TRANSFER_IMPORT_BLOCKED:NOT_NEWER"
    );
}

#[test]
fn a_merge_over_the_cap_is_refused_and_leaves_nothing_behind() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    for i in 0..3 {
        book_with_files(&win, 1_000 + i, &format!("w{i}"));
    }
    let file = win.export_to(&w.dir("out"), true);
    let before = a.state();
    let size = {
        let conn = a.db.reader();
        merged_bytes(&conn, A).unwrap()
    };
    fail_point::set_merged_cap(Some(size + 64));
    assert_eq!(
        inspect(&a.target(), &file).unwrap().block,
        Some(ImportBlock::MergedTooLarge)
    );
    // Past the dialog too (the device could have grown since): the real
    // merge is measured again and rolled back, files and all.
    let refused = blocked(import(&a.target(), &file));
    fail_point::set_merged_cap(None);
    assert_eq!(refused, "TRANSFER_IMPORT_BLOCKED:MERGED_TOO_LARGE");
    assert_eq!(a.state(), before);
    assert!(owned_import_peers(&a.local).is_empty());
    assert!(!import_snapshot_path(&icloud, &import_peer_id(A, W)).exists());
    assert!(
        !icloud.join("books/w0.epub").exists(),
        "copied files are taken back"
    );
    a.import(&file).unwrap();
    assert!(icloud.join("books/w0.epub").exists());
}

#[test]
fn an_old_library_that_would_fail_a_peers_checks_still_imports() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    a.write(1_000, book("a1", None));
    // A row from before today's checks: a book path no peer would accept.
    // This device's own rows are not on trial when it imports.
    {
        let conn = a.db.conn.lock().unwrap();
        conn.execute(
            "UPDATE books SET file_path = 'legacy/a1.epub' WHERE id = 'a1'",
            [],
        )
        .unwrap();
    }
    let win = standalone(W, w.dir("w"));
    win.write(2_000, book("w1", None));
    let file = win.export_to(&w.dir("out"), false);
    let preview = inspect(&a.target(), &file).unwrap();
    assert_eq!(preview.block, None);
    a.import(&file).unwrap();
    assert!(a.has("books", "w1"));
    assert!(a.has("books", "a1"));
}

#[test]
fn icloud_placeholders_count_as_present() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    book_with_files(&win, 1_000, "w1");
    // The book was imported before and iCloud has since evicted it.
    fs::create_dir_all(icloud.join("books")).unwrap();
    fs::write(icloud.join("books/.w1.epub.icloud"), b"placeholder").unwrap();
    a.import(&win.export_to(&w.dir("out"), true)).unwrap();
    assert!(!icloud.join("books/w1.epub").exists());

    // A device whose manifest is evicted is still in this sync.
    let x: &str = "cccccccc-0000-4000-8000-000000000001";
    let manifest = peers::manifest_path(&icloud, x);
    let placeholder = crate::icloud::icloud_placeholder_path(&manifest).unwrap();
    fs::write(&placeholder, b"placeholder").unwrap();
    let (mut m, bytes) = read_back(&win.export_to(&w.dir("out"), false));
    let mut snap: Snapshot = serde_json::from_slice(&bytes).unwrap();
    m.device = x.to_string();
    snap.device = x.to_string();
    let file = w.dir("out").join("evicted-peer.lantern");
    craft(&file, &m, &serde_json::to_vec(&snap).unwrap(), &[]);
    assert_eq!(
        inspect(&a.target(), &file).unwrap().block,
        Some(ImportBlock::SameSyncGroup)
    );
}

#[test]
fn hostile_entry_names_are_refused() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (manifest, snapshot) = read_back(&win.export_to(&w.dir("out"), false));
    for name in [
        "../escape.epub",
        "/etc/passwd",
        "books/../../escape.epub",
        "books\\..\\escape.epub",
        "notes.txt",
        "logs/aaaaaaaa-0000-4000-8000-000000000001.snapshot.json",
        "secrets.db",
        "imported-fonts/not-a-hash.ttf",
    ] {
        let file = w.dir("out").join("hostile.lantern");
        craft(&file, &manifest, &snapshot, &[(name, b"x")]);
        let error = inspect(&a.target(), &file).unwrap_err().to_string();
        assert!(error.contains("TRANSFER_FILE_INVALID"), "{name}: {error}");
        assert!(a.import(&file).is_err(), "{name}");
    }
    assert!(!a.has("books", "w1"));
    assert!(!w.root.join("escape.epub").exists());
}

#[test]
fn files_that_fail_their_content_check_are_not_installed() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    book_with_files(&win, 1_000, "w1");
    let font_file = font(&win, 1_001);
    let export = win.export_to(&w.dir("out"), true);
    let (manifest, snapshot) = read_back(&export);
    let cover: String = win.scalar("SELECT cover_path FROM books WHERE id = ?1", "w1");
    let font_entry = format!("imported-fonts/{font_file}");
    let file = w.dir("out").join("tampered.lantern");
    craft(
        &file,
        &manifest,
        &snapshot,
        &[
            ("books/w1.epub", b"epub"),
            (cover.as_str(), b"swapped cover"),
            (font_entry.as_str(), b"swapped font"),
            // Allowed shape, but no row points at it: ignored.
            ("books/stray.epub", b"stray"),
        ],
    );
    let report = a.import(&file).unwrap();
    assert_eq!(report.files_copied, 1);
    assert!(a.local.join("books/w1.epub").exists());
    assert!(!a.local.join(&cover).exists());
    assert!(!a.local.join(&font_entry).exists());
    assert!(!a.local.join("books/stray.epub").exists());
}

#[test]
fn an_existing_local_file_is_never_overwritten() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    book_with_files(&win, 1_000, "w1");
    fs::create_dir_all(a.local.join("books")).unwrap();
    fs::write(a.local.join("books/w1.epub"), b"mine").unwrap();
    a.import(&win.export_to(&w.dir("out"), true)).unwrap();
    assert_eq!(fs::read(a.local.join("books/w1.epub")).unwrap(), b"mine");
}

#[test]
fn an_oversized_snapshot_is_refused() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let (manifest, _) = read_back(&win.export_to(&w.dir("out"), false));
    let file = w.dir("out").join("huge.lantern");
    let huge = vec![b' '; MAX_SNAPSHOT_BYTES as usize + 1];
    craft(&file, &manifest, &huge, &[]);
    let error = inspect(&a.target(), &file).unwrap_err().to_string();
    assert!(error.contains("TRANSFER_IMPORT_TOO_LARGE"), "{error}");
}

#[test]
fn duplicate_books_are_counted_by_source_hash() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    a.write(1_000, book("mine", Some("same-file")));
    win.write(1_100, book("theirs", Some("same-file")));
    win.write(1_101, book("other", Some("other-file")));
    win.write(1_102, book("mine", Some("same-file")));
    let preview = inspect(&a.target(), &win.export_to(&w.dir("out"), false)).unwrap();
    assert_eq!(preview.new_books, 2);
    assert_eq!(preview.duplicate_books, 1);
    assert_eq!(preview.deleted_here, 0);
}

#[test]
fn owned_files_list_the_import_and_leaving_sync_removes_only_those() {
    let w = world();
    let icloud = w.dir("icloud");
    let a = synced(A, &icloud, w.dir("a"));
    let a2 = synced(A2, &icloud, w.dir("a2"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    let file = win.export_to(&w.dir("out"), false);
    a.import(&file).unwrap();
    a2.import(&file).unwrap();

    let mine = import_snapshot_path(&icloud, &import_peer_id(A, W));
    let theirs = import_snapshot_path(&icloud, &import_peer_id(A2, W));
    let owned = owned_sync_files(&a.local, &icloud, A);
    assert!(owned.contains(&mine));
    assert!(!owned.contains(&theirs));
    assert!(owned.contains(&icloud.join("logs").join(format!("{A}.jsonl"))));

    // Not listed among the other devices.
    let listed: Vec<String> = peers::list_peers(&icloud, A)
        .unwrap()
        .into_iter()
        .map(|p| p.device_uuid)
        .collect();
    assert_eq!(listed, vec![A2.to_string()]);

    assert_eq!(remove_owned_imports(&a.local, Some(&icloud)).unwrap(), 1);
    assert!(!mine.exists());
    assert!(theirs.exists());
    assert!(owned_import_peers(&a.local).is_empty());
    // The data itself stays.
    assert!(a.has("books", "w1"));
}

#[test]
fn a_delete_on_the_exporting_device_travels() {
    let w = world();
    let a = standalone(A, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    a.write(1_000, book("a1", None));
    a.write(1_001, highlight("ha", "a1"));
    win.import(&a.export_to(&w.dir("out"), false)).unwrap();
    win.write(2_000, EventBody::HighlightDelete { id: "ha".into() });
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    assert!(!a.has("highlights", "ha"));
    assert!(a.has("books", "a1"));
}

// ---------------------------------------------------------------------------
// Measurement: memory and time of the merged-size check near the 64 MB cap.

/// Heap in use by this test binary, counted at every allocation, so a peak
/// is exact and the same on every platform (resident memory lags behind
/// frees the allocator keeps for reuse). Two relaxed atomics per call.
mod heap {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicU64, Ordering};

    pub struct Counting;

    static IN_USE: AtomicU64 = AtomicU64::new(0);
    static PEAK: AtomicU64 = AtomicU64::new(0);

    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // SAFETY: forwarded unchanged to the system allocator.
            let ptr = unsafe { System.alloc(layout) };
            if !ptr.is_null() {
                let now = IN_USE.fetch_add(layout.size() as u64, Ordering::Relaxed)
                    + layout.size() as u64;
                PEAK.fetch_max(now, Ordering::Relaxed);
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            // SAFETY: forwarded unchanged to the system allocator.
            unsafe { System.dealloc(ptr, layout) };
            IN_USE.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            // SAFETY: forwarded unchanged to the system allocator.
            let out = unsafe { System.realloc(ptr, layout, new_size) };
            if !out.is_null() {
                if new_size >= layout.size() {
                    let grow = (new_size - layout.size()) as u64;
                    let now = IN_USE.fetch_add(grow, Ordering::Relaxed) + grow;
                    PEAK.fetch_max(now, Ordering::Relaxed);
                } else {
                    IN_USE.fetch_sub((layout.size() - new_size) as u64, Ordering::Relaxed);
                }
            }
            out
        }
    }

    /// Heap in use now, and the peak since then reset to it.
    pub fn start() -> u64 {
        let now = IN_USE.load(Ordering::Relaxed);
        PEAK.store(now, Ordering::Relaxed);
        now
    }

    pub fn peak() -> u64 {
        PEAK.load(Ordering::Relaxed)
    }
}

#[global_allocator]
static HEAP: heap::Counting = heap::Counting;

/// Peak heap above the starting point while `work` runs, and how long it
/// took. SQLite allocates with its own malloc, not through Rust, so its
/// page cache (2 MB per connection by default) is not in the count.
fn peak_above_start<T>(work: impl FnOnce() -> T) -> (T, u64, std::time::Duration) {
    let start = heap::start();
    let began = std::time::Instant::now();
    let out = work();
    let took = began.elapsed();
    (out, heap::peak().saturating_sub(start), took)
}

/// Saved words with a full card each (about 2.5 KB of snapshot JSON apiece,
/// the heaviest common row), straight into the tables.
fn fill_words(dev: &Dev, prefix: &str, count: usize) {
    let card = serde_json::json!({
        "word": "meticulous",
        "senses": [{"pos": "adj.", "zh": "一丝不苟的；极其仔细的；小心谨慎的", "en": "showing great attention to detail; very careful and precise"}],
        "examples": [{"en": "She was meticulous about keeping records of every expense.", "zh": "她对记录每一笔开支一丝不苟。"}],
        "in_context": "在这句话里，作者用 meticulous 形容主人公整理书信的方式，强调他对细节的执着，也暗示了他性格中的控制欲。".repeat(3),
        "etymology": "From Latin meticulosus 'fearful, timid', from metus 'fear'. 词义从「胆怯的」演变为「小心翼翼的」。",
        "usage": "多用于褒义，形容做事认真细致；口语中有时带一点「过分」的意味。常与 about / in 连用。".repeat(2)
    })
    .to_string();
    dev.write(1_000, book(&format!("{prefix}book"), None));
    let mut conn = dev.db.conn.lock().unwrap();
    let tx = conn.transaction().unwrap();
    for i in 0..count {
        tx.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, context_sentence, context_explanation, cfi, created_at, updated_at, updated_by_device, card_snapshot, confirmed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1000, 1000, ?8, ?9, 1000)",
            params![
                format!("{prefix}{i:06}"),
                format!("{prefix}book"),
                format!("{prefix}word{i}"),
                "adj. 一丝不苟的；极其仔细的 — showing great attention to detail",
                "He arranged the letters with meticulous care, one stack for every year of the war.",
                "这里形容他整理信件时的细致，暗示人物性格。",
                format!("epubcfi(/6/14!/4/2/{i},/1:10,/1:20)"),
                dev.id,
                card,
            ],
        )
        .unwrap();
    }
    tx.commit().unwrap();
}

/// Run one case per process, so memory freed by one case is not reused by
/// the next: `TRANSFER_MEASURE=60,2 cargo test --release --lib
/// merged_size_check_memory -- --ignored --nocapture` (MB of this device's
/// snapshot, MB of the file's). Prints one MEASURE line: snapshot sizes, peak
/// resident memory above the starting point, and time, for the check behind
/// the confirm dialog and for the import.
#[test]
#[ignore = "measurement"]
fn merged_size_check_memory_near_the_cap() {
    let words = |mb: f64| (mb * 1024.0 * 1024.0 / 1_870.0) as usize;
    let case = std::env::var("TRANSFER_MEASURE").unwrap_or_else(|_| "2,60".into());
    let (local_mb, incoming_mb) = case
        .split_once(',')
        .map(|(l, i)| (l.parse::<f64>().unwrap(), i.parse::<f64>().unwrap()))
        .unwrap();
    {
        let w = world();
        let a = standalone(A, w.dir("a"));
        let win = standalone(W, w.dir("w"));
        fill_words(&a, "a", words(local_mb));
        fill_words(&win, "w", words(incoming_mb));
        let file = win.export_to(&w.dir("out"), false);
        let local_bytes = {
            let conn = a.db.reader();
            serde_json::to_vec(&snapshot::dump_state(&conn).unwrap())
                .unwrap()
                .len()
        };
        let (_, incoming) = read_back(&file);
        let (preview, inspect_peak, inspect_took) =
            peak_above_start(|| inspect(&a.target(), &file).unwrap());
        let (report, import_peak, import_took) = peak_above_start(|| import(&a.target(), &file));
        let merged = {
            let conn = a.db.reader();
            serde_json::to_vec(&snapshot::dump_state(&conn).unwrap())
                .unwrap()
                .len()
        };
        let mb = |b: u64| b as f64 / 1024.0 / 1024.0;
        println!(
            "MEASURE local {:.1} MB + file {:.1} MB -> merged {:.1} MB (block {:?}, import ok {}): \
             check heap peak +{:.0} MB in {:.2}s; import heap peak +{:.0} MB in {:.2}s",
            mb(local_bytes as u64),
            mb(incoming.len() as u64),
            mb(merged as u64),
            preview.block,
            report.is_ok(),
            mb(inspect_peak),
            inspect_took.as_secs_f64(),
            mb(import_peak),
            import_took.as_secs_f64(),
        );
    }
}

/// Review of #263: a device that moved from iCloud to the cloud drive leaves
/// its manifest behind as a `moved_to` note. It no longer syncs with the
/// devices still on iCloud, so its export file is exactly how they catch up
/// in phase 1, and must not be refused as "same sync group".
#[test]
fn review_263_export_from_a_device_that_moved_to_the_drive_is_importable() {
    let w = world();
    let icloud = w.dir("icloud");
    let mac = synced(A, &icloud, w.dir("mac"));
    let iphone = synced(A2, &icloud, w.dir("iphone"));
    iphone.write(1_000, book("p1", None));
    let export = iphone.export_to(&w.dir("out"), true);
    // The iPhone leaves iCloud for the drive (`disable_current(.., Some("webdav"))`).
    peers::write_moved_manifest(&icloud, A2, "iPhone", "ios", "4.1.0", 2_000, "webdav").unwrap();
    assert_eq!(inspect(&mac.target(), &export).unwrap().block, None);
}

/// Switching channels (iCloud to the drive or back) carries the imports this
/// device published into the new folder and keeps their records; the copies
/// in the old folder stay for its devices that have not read them yet, and
/// a newer import already in the new folder is not replaced (review of #269).
#[test]
fn a_channel_switch_carries_the_imports_along() {
    let w = world();
    let icloud = w.dir("icloud");
    let drive = w.dir("cloud-sync");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    let peer = import_peer_id(A, W);
    let published = fs::read(import_snapshot_path(&icloud, &peer)).unwrap();

    assert_eq!(carry_imports(&a.local, &icloud, &drive), 1);
    assert_eq!(
        fs::read(import_snapshot_path(&drive, &peer)).unwrap(),
        published
    );
    assert_eq!(
        fs::read(import_snapshot_path(&icloud, &peer)).unwrap(),
        published
    );
    assert_eq!(owned_import_peers(&a.local), vec![peer.clone()]);
    // Carried again: the copy there is as new, nothing written.
    assert_eq!(carry_imports(&a.local, &icloud, &drive), 0);

    // A newer import made on the drive is not replaced by the older
    // iCloud copy on the way back.
    let mut newer = Snapshot::read_from(&import_snapshot_path(&drive, &peer)).unwrap();
    newer.id = Ulid::new().to_string();
    newer
        .write_import_atomic(&import_snapshot_path(&drive, &peer), A)
        .unwrap();
    let newer = fs::read(import_snapshot_path(&drive, &peer)).unwrap();
    assert_eq!(carry_imports(&a.local, &icloud, &drive), 0);
    assert_eq!(
        fs::read(import_snapshot_path(&drive, &peer)).unwrap(),
        newer
    );
    assert_eq!(carry_imports(&a.local, &drive, &icloud), 1);
    assert_eq!(
        fs::read(import_snapshot_path(&icloud, &peer)).unwrap(),
        newer
    );
}

/// Review of the cross-channel import patch, L1: carrying is best effort per
/// file, so one import that cannot be read (here: not a file) does not stop
/// the imports after it in the record from being carried.
#[test]
fn review_xchan_one_unreadable_import_does_not_stop_the_others_from_being_carried() {
    let w = world();
    let icloud = w.dir("icloud");
    let drive = w.dir("cloud-sync");
    let a = synced(A, &icloud, w.dir("a"));
    let win = standalone(W, w.dir("w"));
    win.write(1_000, book("w1", None));
    a.import(&win.export_to(&w.dir("out1"), false)).unwrap();
    let win2 = standalone(W2, w.dir("w2"));
    win2.write(1_000, book("w2", None));
    a.import(&win2.export_to(&w.dir("out2"), false)).unwrap();

    let first = import_snapshot_path(&icloud, &import_peer_id(A, W));
    fs::remove_file(&first).unwrap();
    fs::create_dir_all(&first).unwrap();

    assert_eq!(carry_imports(&a.local, &icloud, &drive), 1);
    assert!(
        import_snapshot_path(&drive, &import_peer_id(A, W2)).is_file(),
        "the second import was not carried"
    );
}
