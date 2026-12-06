//! G1 end-to-end: an older reader meets units written for a newer one.
//!
//! Each scenario compares the older device, after it upgrades, with a device
//! that read everything in order at the current version: every synced row must
//! be equal (`state_of`). The wire is written by hand so a test can declare
//! what a future writer would (`v`, `min_reader`, `sections`) and play the
//! older build with `ReplayEngine::reading_at`.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::{json, Map, Value};
use tempfile::TempDir;

use crate::db::Db;
use crate::sync::compat::ReaderVersions;
use crate::sync::events::*;
use crate::sync::log::EventLog;
use crate::sync::replay::ReplayEngine;
use crate::sync::snapshot::{Snapshot, SnapshotState};

const PEER: &str = "dev-A";

struct Device {
    db: Db,
    shared: std::path::PathBuf,
    name: String,
}

impl Device {
    fn new(shared: &Path, root: &Path, name: &str) -> Self {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        crate::db::register_unicode_lower(&conn).unwrap();
        let conn = Arc::new(crate::db::ConnMutex::new(conn));
        let db = Db {
            read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(root.to_path_buf())),
            local_dir: Arc::new(Mutex::new(root.to_path_buf())),
        };
        Self {
            db,
            shared: shared.to_path_buf(),
            name: name.to_string(),
        }
    }

    /// One tick, reading at `reader`.
    fn tick(&self, reader: ReaderVersions) {
        let log_path = self
            .shared
            .join("logs")
            .join(format!("{}.jsonl", self.name));
        let log = Arc::new(EventLog::open(&log_path, &self.name, false).unwrap());
        ReplayEngine::new(self.shared.clone(), self.name.clone(), log)
            .reading_at(reader)
            .tick(&self.db)
            .unwrap();
    }

    /// Every synced row on this device.
    fn state(&self) -> SnapshotState {
        let conn = self.db.conn.lock().unwrap();
        Snapshot::from_legacy_db(&conn, "probe").unwrap().state
    }

    fn replay_state(&self, peer: &str) -> (Option<String>, Option<i64>, Option<i64>) {
        let conn = self.db.conn.lock().unwrap();
        conn.query_row(
            "SELECT last_event_id, skipped_event_reader, skipped_snapshot_reader
             FROM _replay_state WHERE peer_device = ?1",
            [peer],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap_or((None, None, None))
    }

    fn count(&self, table: &str) -> i64 {
        self.db
            .conn
            .lock()
            .unwrap()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    }

    fn definition(&self, id: &str) -> Option<String> {
        self.db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT definition FROM vocab_words WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .ok()
    }
}

/// An older build: event and snapshot readers one below this build's.
const OLD: ReaderVersions = ReaderVersions {
    event: crate::sync::compat::READER_EVENT_VERSION - 1,
    snapshot: crate::sync::compat::READER_SNAPSHOT_VERSION - 1,
};
const NOW: ReaderVersions = ReaderVersions::CURRENT;

fn setup() -> (TempDir, std::path::PathBuf) {
    let dir = TempDir::new().unwrap();
    let shared = dir.path().join("shared");
    fs::create_dir_all(shared.join("logs")).unwrap();
    (dir, shared)
}

fn ev(ts: i64, body: EventBody) -> Event {
    Event {
        id: ulid::Ulid::from_parts(ts as u64, 1).to_string(),
        ts,
        device: PEER.to_string(),
        v: EVENT_SCHEMA_VERSION,
        body,
        extra: Map::new(),
    }
}

/// One line as a writer declaring `v` / `min_reader` would put it on disk.
fn line(event: &Event, v: u32, min_reader: Option<u32>) -> Value {
    let mut value = serde_json::to_value(event).unwrap();
    value["v"] = json!(v);
    if let Some(min) = min_reader {
        value["min_reader"] = json!(min);
    }
    value
}

/// A line the older reader understands: what the future writer would stamp on
/// a unit that did not change.
fn plain(event: &Event) -> Value {
    line(event, OLD.event, None)
}

fn write_log(shared: &Path, lines: &[Value]) {
    let mut bytes = Vec::new();
    for l in lines {
        bytes.extend_from_slice(&serde_json::to_vec(l).unwrap());
        bytes.push(b'\n');
    }
    fs::write(shared.join("logs").join(format!("{PEER}.jsonl")), bytes).unwrap();
}

/// A snapshot of `events` as written by `PEER`, with `sections` declared on the
/// header the way a future writer would.
fn write_snapshot(shared: &Path, events: &[Event], header_v: u32, sections: Value) {
    let snap = Snapshot::from_events(PEER, events).unwrap();
    let mut value = serde_json::to_value(&snap).unwrap();
    value["v"] = json!(header_v);
    value["sections"] = sections;
    fs::write(
        shared.join("logs").join(format!("{PEER}.snapshot.json")),
        serde_json::to_vec(&value).unwrap(),
    )
    .unwrap();
}

fn import(id: &str) -> EventBody {
    EventBody::BookImport(BookImportPayload {
        id: id.into(),
        title: "T".into(),
        author: "A".into(),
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

fn highlight(id: &str) -> EventBody {
    EventBody::HighlightAdd(HighlightPayload {
        id: id.into(),
        book_id: "b1".into(),
        cfi_range: format!("epubcfi(/6/4!/4/{id})"),
        color: "yellow".into(),
        text_content: Some("a passage".into()),
    })
}

fn pregloss(lemma: &str) -> EventBody {
    EventBody::PreglossFeedbackSet(PreglossFeedbackPayload {
        lemma: lemma.into(),
        sense: String::new(),
        known: true,
        source: "know_button".into(),
        difficulty: 3.5,
    })
}

fn add_vocab(id: &str, definition: &str) -> EventBody {
    EventBody::VocabAdd(VocabPayload {
        id: id.into(),
        book_id: Some("b1".into()),
        word: "thither".into(),
        definition: definition.into(),
        context_sentence: Some("She went thither at once.".into()),
        context_explanation: None,
        cfi: None,
        mastery: "new".into(),
        review_count: 0,
        next_review_at: None,
        review_interval_days: 0,
        last_reviewed_at: None,
        last_review_rating: None,
        fsrs_stability: None,
        fsrs_difficulty: None,
        fsrs_version: 1,
        created_at: None,
        mastery_source: "manual".into(),
        mastery_reason: None,
        list_status: "confirmed".into(),
        card_snapshot: None,
        source: "book".into(),
        source_label: None,
    })
}

fn definition_set(id: &str, definition: &str) -> EventBody {
    EventBody::VocabDefinitionSet {
        id: id.into(),
        definition: definition.into(),
    }
}

fn mastery(id: &str, reviewed_at: i64) -> EventBody {
    EventBody::VocabMasterySet {
        id: id.into(),
        mastery: "learning".into(),
        next_review_at: Some(reviewed_at + 86_400_000),
        review_count: 1,
        review_interval_days: 1,
        last_reviewed_at: Some(reviewed_at),
        last_review_rating: Some("good".into()),
        fsrs_stability: None,
        fsrs_difficulty: None,
        fsrs_version: 1,
        mastery_source: "manual".into(),
        mastery_reason: None,
    }
}

fn setting(key: &str, value: &str) -> EventBody {
    EventBody::SettingSet(SettingPayload {
        book: None,
        key: key.into(),
        value: Some(value.into()),
    })
}

/// The device that read everything in order, at this build's version.
fn in_order(shared: &Path, root: &Path) -> SnapshotState {
    let device = Device::new(shared, &root.join("in-order"), "dev-N");
    device.tick(NOW);
    device.state()
}

// ---------------------------------------------------------------------------
// Skippable: a new entity type, and a settings key with its own clock.
// ---------------------------------------------------------------------------

/// An older reader leaves out a new entity type and a newly synced settings
/// key, keeps applying everything else from that peer, and after upgrading
/// reads the peer again and ends equal to a device that read it in order.
#[test]
fn skipped_new_entity_and_settings_key_arrive_after_upgrade() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_150, setting("font_family", "Literata")),
        ev(1_200, highlight("h1")),
    ];
    write_log(
        &shared,
        &[
            plain(&events[0]),
            line(&events[1], NOW.event, Some(OLD.event)),
            line(&events[2], NOW.event, Some(OLD.event)),
            plain(&events[3]),
        ],
    );

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0, "skipped, not applied");
    assert_eq!(
        old.count("highlights"),
        1,
        "later events from the peer still apply"
    );
    let (watermark, skipped_event, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[3].id.as_str()));
    assert_eq!(skipped_event, Some(i64::from(OLD.event)));

    // Reading again at the same version changes nothing.
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0);

    old.tick(NOW);
    assert_eq!(old.count("pregloss_feedback"), 1);
    assert_eq!(
        old.replay_state(PEER).1,
        None,
        "mark cleared after the re-read"
    );
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// A line whose type this build cannot even parse is skipped or stopped at by
/// what its envelope declares.
#[test]
fn an_unknown_type_is_skipped_or_stopped_at_as_declared() {
    let (dir, shared) = setup();
    let events = [ev(1_000, import("b1")), ev(1_200, highlight("h1"))];
    let future = |min_reader: Option<u32>| {
        let mut value = json!({
            "id": ulid::Ulid::from_parts(1_100, 1).to_string(),
            "ts": 1_100,
            "device": PEER,
            "v": NOW.event + 1,
            "type": "future.thing.set",
            "payload": {"id": "x"},
        });
        if let Some(min) = min_reader {
            value["min_reader"] = json!(min);
        }
        value
    };

    write_log(
        &shared,
        &[
            plain(&events[0]),
            future(Some(NOW.event)),
            plain(&events[1]),
        ],
    );
    let skipping = Device::new(&shared, &dir.path().join("a"), "dev-O");
    skipping.tick(NOW);
    assert_eq!(skipping.count("highlights"), 1);
    assert_eq!(skipping.replay_state(PEER).1, Some(i64::from(NOW.event)));

    write_log(
        &shared,
        &[plain(&events[0]), future(None), plain(&events[1])],
    );
    let stopping = Device::new(&shared, &dir.path().join("b"), "dev-P");
    stopping.tick(NOW);
    assert_eq!(stopping.count("books"), 1, "lines before the stop apply");
    assert_eq!(stopping.count("highlights"), 0, "nothing after it does");
    let (watermark, skipped, _) = stopping.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[0].id.as_str()));
    assert_eq!(skipped, None);
}

// ---------------------------------------------------------------------------
// Must stop: counterexample 2 (a partial update under a shared row clock, or
// a field added to an existing entity — the same shape).
// ---------------------------------------------------------------------------

fn shared_clock_log() -> [Event; 4] {
    [
        ev(1_000, import("b1")),
        ev(1_050, add_vocab("v1", "old gloss")),
        ev(1_100, definition_set("v1", "new gloss")),
        ev(1_300, mastery("v1", 1_300)),
    ]
}

/// Declared as it must be (`min_reader = v`): the older reader stops before
/// the definition change, takes nothing after it, and after upgrading carries
/// on from there. It ends equal to the in-order device.
#[test]
fn a_shared_clock_update_stops_older_readers_and_converges_after_upgrade() {
    let (dir, shared) = setup();
    let events = shared_clock_log();
    write_log(
        &shared,
        &[
            plain(&events[0]),
            plain(&events[1]),
            line(&events[2], NOW.event, None),
            plain(&events[3]),
        ],
    );
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    let (watermark, skipped, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[1].id.as_str()));
    assert_eq!(
        skipped, None,
        "stopping skips nothing, so nothing to re-read"
    );

    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// Why it must stop: declared skippable, the older reader applies the later
/// review, which takes the row clock, and the re-read definition change then
/// loses to it. The two devices never agree.
#[test]
fn a_shared_clock_update_declared_skippable_would_diverge() {
    let (dir, shared) = setup();
    let events = shared_clock_log();
    write_log(
        &shared,
        &[
            plain(&events[0]),
            plain(&events[1]),
            line(&events[2], NOW.event, Some(OLD.event)),
            plain(&events[3]),
        ],
    );
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_ne!(old.state(), in_order(&shared, dir.path()));
}

// ---------------------------------------------------------------------------
// Snapshots: counterexample 1 (a field added to an existing section) and a
// skippable new section.
// ---------------------------------------------------------------------------

/// The older reader already holds the word at an older clock. The peer then
/// changed it and compacted, and reviewed it afterwards (the log tail).
fn compacted_after(
    shared: &Path,
    old: &Device,
    header_min_reader: Option<u32>,
    sections: Value,
) -> [Event; 4] {
    let events = shared_clock_log();
    write_log(shared, &[plain(&events[0]), plain(&events[1])]);
    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));

    write_snapshot(shared, &events[..3], NOW.snapshot, sections);
    let mut snapshot: Value = serde_json::from_slice(
        &fs::read(shared.join("logs").join(format!("{PEER}.snapshot.json"))).unwrap(),
    )
    .unwrap();
    snapshot["id"] = json!(events[2].id);
    if let Some(min) = header_min_reader {
        snapshot["min_reader"] = json!(min);
    }
    snapshot["truncated_before"] = json!(events[2].id);
    fs::write(
        shared.join("logs").join(format!("{PEER}.snapshot.json")),
        serde_json::to_vec(&snapshot).unwrap(),
    )
    .unwrap();
    write_log(shared, &[plain(&events[3])]);
    events
}

/// Declared as it must be: the whole snapshot stops the older reader, and so
/// does the log behind it (applying the tail would carry the watermark past
/// the snapshot). After upgrading it applies both and converges.
#[test]
fn a_field_added_to_an_existing_section_stops_the_whole_peer() {
    let (dir, shared) = setup();
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    let events = compacted_after(
        &shared,
        &old,
        None,
        json!({"vocab_words": {"v": NOW.snapshot}}),
    );

    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_eq!(
        old.replay_state(PEER).0.as_deref(),
        Some(events[1].id.as_str()),
        "the log tail is held back behind the snapshot"
    );

    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// Why: declared skippable, the older reader leaves the section out, applies
/// the review on top of its older copy, and the re-read section then loses to
/// that review's clock.
#[test]
fn a_field_added_to_an_existing_section_declared_skippable_would_diverge() {
    let (dir, shared) = setup();
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    compacted_after(
        &shared,
        &old,
        Some(OLD.snapshot),
        json!({"vocab_words": {"v": NOW.snapshot, "min_reader": OLD.snapshot}}),
    );
    old.tick(OLD);
    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_ne!(old.state(), in_order(&shared, dir.path()));
}

/// A new section is left out by an older reader, the rest of the snapshot
/// applies, and the section arrives after upgrading.
#[test]
fn a_skipped_new_section_arrives_after_upgrade() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_200, highlight("h1")),
    ];
    write_snapshot(
        &shared,
        &events,
        NOW.snapshot,
        json!({"pregloss_feedback": {"v": NOW.snapshot, "min_reader": OLD.snapshot}}),
    );
    // The header asks for this build's version but lets the older one skip.
    let path = shared.join("logs").join(format!("{PEER}.snapshot.json"));
    let mut snapshot: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    snapshot["min_reader"] = json!(OLD.snapshot);
    fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0);
    assert_eq!(old.count("highlights"), 1);
    assert_eq!(old.replay_state(PEER).2, Some(i64::from(OLD.snapshot)));

    old.tick(NOW);
    assert_eq!(old.count("pregloss_feedback"), 1);
    assert_eq!(old.replay_state(PEER).2, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

// ---------------------------------------------------------------------------
// A third device.
// ---------------------------------------------------------------------------

/// The older reader skips a new entity and compacts: its own snapshot (its
/// whole local view) lacks the entity. A new device that reads that snapshot
/// and the original peer still ends equal to the in-order device.
#[test]
fn a_third_device_reading_the_older_readers_snapshot_converges() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_200, highlight("h1")),
    ];
    write_log(
        &shared,
        &[
            plain(&events[0]),
            line(&events[1], NOW.event, Some(OLD.event)),
            plain(&events[2]),
        ],
    );
    let expected = in_order(&shared, dir.path());
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    {
        let conn = old.db.conn.lock().unwrap();
        Snapshot::from_legacy_db(&conn, "dev-O")
            .unwrap()
            .write_atomic(&shared.join("logs").join("dev-O.snapshot.json"))
            .unwrap();
    }

    let third = Device::new(&shared, &dir.path().join("third"), "dev-T");
    third.tick(NOW);
    assert_eq!(third.state(), expected);
}

// ---------------------------------------------------------------------------
// What this build writes.
// ---------------------------------------------------------------------------

/// Lines carry the unit's requirement as `v`, this build's version as
/// `writer_v`, and no `min_reader` while the two agree. A reader before G1
/// keeps `writer_v` in `extra` and reads `v` as it always did.
#[test]
fn written_lines_carry_the_units_requirement_and_the_writers_version() {
    let dir = TempDir::new().unwrap();
    let log = EventLog::open(&dir.path().join("w.jsonl"), PEER, false).unwrap();
    let event = log.append(pregloss("thither"), 1_000).unwrap();
    let req = crate::sync::compat::event_requirement(&event.body);
    assert_eq!(event.v, req.v);
    assert_eq!(event.writer_v(), Some(EVENT_SCHEMA_VERSION));
    assert_eq!(event.min_reader(), None);
    let raw: Value = serde_json::from_slice(
        fs::read(dir.path().join("w.jsonl"))
            .unwrap()
            .split(|b| *b == b'\n')
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(raw["writer_v"], json!(EVENT_SCHEMA_VERSION));
    assert!(raw.get("min_reader").is_none());
}

/// Snapshots likewise: `v` from the sections present, `writer_v` this build's.
#[test]
fn written_snapshots_carry_the_requirement_and_the_writers_version() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("s.snapshot.json");
    Snapshot::from_events(PEER, &[ev(1_000, import("b1"))])
        .unwrap()
        .write_atomic(&path)
        .unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["v"], json!(crate::sync::compat::SNAPSHOT_BASELINE));
    assert_eq!(
        raw["writer_v"],
        json!(crate::sync::snapshot::SNAPSHOT_SCHEMA_VERSION)
    );
    assert!(raw.get("min_reader").is_none());
    assert!(raw.get("sections").is_none());
}

// ---------------------------------------------------------------------------
// Guard: the wire shapes and the requirement tables move together.
// ---------------------------------------------------------------------------

const FINGERPRINT_PATH: &str = "src/sync/compat_fingerprint.txt";

/// Every line that decides what goes on the wire: the bodies of the event
/// payloads, the event enum and the snapshot rows (fields, serde attributes,
/// variant names), and the settings whitelist. Comments and blank lines are
/// left out so rewording a doc comment does not count as a change.
fn wire_shape() -> String {
    let sources = [
        ("events.rs", include_str!("events.rs")),
        ("snapshot/rows.rs", include_str!("snapshot/rows.rs")),
    ];
    let mut out = String::new();
    for (file, text) in sources {
        // A Windows checkout may have CRLF line endings; the shape is the same.
        let text = text.replace("\r\n", "\n");
        let text = text
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .unwrap_or(&text);
        let mut inside: Option<String> = None;
        for raw in text.lines() {
            let trimmed = raw.trim();
            if let Some(name) = inside.as_ref() {
                if raw.starts_with('}') || raw.starts_with("];") {
                    inside = None;
                    continue;
                }
                if trimmed.is_empty() || trimmed.starts_with("//") {
                    continue;
                }
                out.push_str(&format!("{file} {name}: {trimmed}\n"));
                continue;
            }
            let opens = |prefix: &str| {
                raw.strip_prefix(prefix)
                    .and_then(|rest| rest.strip_suffix(" {"))
                    .map(|name| name.split('<').next().unwrap_or(name).to_string())
            };
            if let Some(name) = opens("pub struct ")
                .or_else(|| opens("pub enum "))
                .or_else(|| {
                    opens("pub fn is_syncable_setting(per_book: bool, key: &str) -> bool")
                        .map(|_| "is_syncable_setting".to_string())
                })
                .or_else(|| {
                    raw.starts_with("const ")
                        .then(|| raw.trim_end_matches(';').to_string())
                        .filter(|line| line.ends_with('['))
                })
            {
                inside = Some(name);
            } else if raw.starts_with("const ") && raw.ends_with(';') {
                out.push_str(&format!("{file} {trimmed}\n"));
            }
        }
    }
    out
}

/// Digest of the requirement tables (`compat.rs` outside its tests).
fn tables_digest() -> String {
    use sha2::{Digest, Sha256};
    let text = include_str!("compat.rs").replace("\r\n", "\n");
    let tables = text
        .split("\n#[cfg(test)]\nmod tests")
        .next()
        .unwrap_or(&text);
    format!("{:x}", Sha256::digest(tables.as_bytes()))
}

/// Fails when an event payload, the event enum, a snapshot row or the
/// settings whitelist changed and the requirement tables in `sync::compat`
/// did not. A change to what goes on the wire must decide, in those tables,
/// what an older reader does with it (AGENTS.md, "Sync format versions").
/// After updating the tables, regenerate with
/// `UPDATE_COMPAT_FINGERPRINT=1 cargo test --lib compat_fingerprint`.
#[test]
fn compat_fingerprint_matches_the_wire_shape() {
    let shape = wire_shape();
    let tables = tables_digest();
    let current = format!("tables {tables}\n{shape}");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FINGERPRINT_PATH);
    let recorded = fs::read_to_string(&path)
        .unwrap_or_default()
        .replace("\r\n", "\n");
    if recorded == current {
        return;
    }
    let recorded_tables = recorded
        .lines()
        .next()
        .and_then(|l| l.strip_prefix("tables "))
        .unwrap_or("");
    let recorded_shape = recorded
        .split_once('\n')
        .map(|(_, rest)| rest)
        .unwrap_or("");
    let shape_changed = recorded_shape != shape;
    if std::env::var_os("UPDATE_COMPAT_FINGERPRINT").is_some() {
        assert!(
            !shape_changed || recorded_tables != tables || recorded.is_empty(),
            "the sync wire shape changed but sync::compat's tables did not: decide there what an \
             older reader does with the change (AGENTS.md, \"Sync format versions\"), then regenerate"
        );
        fs::write(&path, current).unwrap();
        return;
    }
    panic!(
        "{}\nRegenerate with UPDATE_COMPAT_FINGERPRINT=1 cargo test --lib compat_fingerprint \
         once sync::compat's tables say what an older reader does with the change \
         (AGENTS.md, \"Sync format versions\").",
        if shape_changed {
            "the sync wire shape (event payloads, snapshot rows or the settings whitelist) changed"
        } else {
            "sync::compat's tables changed"
        }
    );
}

/// Replay one recorded sample (`compat_fixture`) at this build's readers and
/// check it landed whole: every row the writing build had, nothing skipped,
/// nothing held back.
fn replay_sample(sample: &Path) {
    use crate::sync::compat_fixture::{section_counts, FIXTURE_DEVICE};

    let label = sample.display().to_string();
    let manifest: Value =
        serde_json::from_slice(&fs::read(sample.join("manifest.json")).unwrap()).unwrap();
    let (dir, shared) = setup();
    for entry in fs::read_dir(sample.join("logs")).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), shared.join("logs").join(entry.file_name())).unwrap();
    }
    let reader = Device::new(&shared, dir.path(), "reader");
    reader.tick(NOW);

    let problem: Option<String> = reader
        .db
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT snapshot_problem FROM _replay_state WHERE peer_device = ?1",
            [FIXTURE_DEVICE],
            |r| r.get(0),
        )
        .unwrap_or(None);
    assert_eq!(problem, None, "{label}: the snapshot was not applied");
    let (last, skipped_events, skipped_snapshot) = reader.replay_state(FIXTURE_DEVICE);
    let log =
        fs::read_to_string(shared.join("logs").join(format!("{FIXTURE_DEVICE}.jsonl"))).unwrap();
    let last_line: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(
        last.as_deref(),
        last_line["id"].as_str(),
        "{label}: the log was not read to the end"
    );
    assert_eq!(
        (skipped_events, skipped_snapshot),
        (None, None),
        "{label}: a recorded version must never be skipped"
    );

    let rows = section_counts(&reader.state());
    for (section, expected) in manifest["rows"].as_object().unwrap() {
        assert_eq!(
            rows.get(section),
            Some(expected),
            "{label}: {section} rows differ from what v{} held",
            manifest["version"].as_str().unwrap()
        );
    }
}

/// Every version recorded under `tests/fixtures/sync-compat/` still reads in
/// full. Files a released build wrote stay in people's shared folders, so a
/// change that stops reading one of these is a break, not a cleanup.
#[test]
fn every_recorded_version_still_reads() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sync-compat");
    let mut samples: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.join("manifest.json").is_file())
        .collect();
    samples.sort();
    assert!(
        !samples.is_empty(),
        "expected at least the v3.3.0 sample under {}",
        root.display()
    );
    for sample in &samples {
        replay_sample(sample);
    }
}

/// What this build writes reads back in full too — the sample the next
/// release will record.
#[test]
fn this_build_reads_its_own_sample() {
    let dir = TempDir::new().unwrap();
    crate::sync::compat_fixture::write_fixture("0.0.0", dir.path()).unwrap();
    replay_sample(dir.path());
}
