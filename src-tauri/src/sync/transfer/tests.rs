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

struct Dev {
    id: &'static str,
    db: Db,
    local: PathBuf,
    shared: Option<PathBuf>,
    engine: Option<ReplayEngine>,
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

fn synced(id: &'static str, shared: &Path, local: PathBuf) -> Dev {
    fs::create_dir_all(shared.join("logs")).unwrap();
    let log_path = shared.join("logs").join(format!("{id}.jsonl"));
    let log = Arc::new(EventLog::open(&log_path, id, false).unwrap());
    let engine = ReplayEngine::new(shared.to_path_buf(), id.to_string(), log);
    // What a tick does first on a real device: announce itself.
    peers::write_own_manifest(shared, id, id, "macos", "test", 1).unwrap();
    Dev {
        id,
        db: new_db(shared),
        local,
        shared: Some(shared.to_path_buf()),
        engine: Some(engine),
    }
}

fn standalone(id: &'static str, local: PathBuf) -> Dev {
    Dev {
        id,
        db: new_db(&local),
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
    let merged = merged_snapshot_bytes(&a.target(), &snap).unwrap();
    assert!(merged > size_of(&a) && merged > size_of(&win), "{merged}");
    // The same data again adds nothing.
    a.import(&win.export_to(&w.dir("out"), false)).unwrap();
    let again = merged_snapshot_bytes(&a.target(), &snap).unwrap();
    assert!(
        again.abs_diff(size_of(&a)) < 512,
        "{again} vs {}",
        size_of(&a)
    );
}

#[test]
fn a_failed_merge_leaves_no_file_and_no_record() {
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
