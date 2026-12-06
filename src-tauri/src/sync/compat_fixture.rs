//! Recorded sync files, one directory per released version
//! (`tests/fixtures/sync-compat/v<version>/`), and the generator that writes
//! them.
//!
//! Each sample is what one device of that version leaves in the shared
//! folder after compacting: `logs/<device>.snapshot.json` holding the first
//! part of a fixed history and `logs/<device>.jsonl` holding the rest. The
//! history touches every event type, so every snapshot section and every
//! tombstone kind is populated. `manifest.json` records the version and how
//! many rows each section held on the writing build.
//!
//! The generator is deterministic — a fixed device id, timestamps and ULIDs —
//! so regenerating a version's sample on the same code gives the same bytes.
//! It runs as an ignored test, driven by `scripts/write-sync-compat-fixture.mjs`:
//!
//! ```text
//! node scripts/write-sync-compat-fixture.mjs 4.0.0 src-tauri/tests/fixtures/sync-compat/v4.0.0
//! ```
//!
//! `compat_tests::every_recorded_version_still_reads` replays each sample at
//! this build's readers. A recorded version must never stop being readable:
//! the files a released build wrote are still sitting in people's shared
//! folders.

use std::fs;
use std::path::Path;

use serde_json::{json, Value};
use ulid::Ulid;

use crate::sync::events::*;
use crate::sync::log::{encode_event_line, stamped_event};
use crate::sync::snapshot::{Snapshot, SnapshotState};

/// The device that writes every sample.
pub(super) const FIXTURE_DEVICE: &str = "5a3c0000-0000-4000-8000-00000000f1f1";

/// 2026-01-01T00:00:00Z; event `i` is stamped one second after event `i - 1`.
const FIXTURE_EPOCH_MS: i64 = 1_767_225_600_000;

/// Events before this index go into the snapshot, the rest stay in the log.
const SNAPSHOT_COVERS: usize = 30;

fn ts(i: usize) -> i64 {
    FIXTURE_EPOCH_MS + (i as i64) * 1_000
}

fn ulid(i: usize) -> String {
    Ulid::from_parts(ts(i) as u64, i as u128 + 1).to_string()
}

fn book(id: &str, title: &str) -> EventBody {
    EventBody::BookImport(BookImportPayload {
        id: id.into(),
        title: title.into(),
        author: "Anonymous".into(),
        description: Some("A sample".into()),
        cover_path: None,
        file_path: format!("books/{id}.epub"),
        format: "epub".into(),
        source_format: None,
        render_format: None,
        source_file_path: None,
        source_sha256: None,
        conversion_version: 0,
        genre: None,
        pages: Some(120),
    })
}

fn asset(id: &str, at: i64) -> EventBody {
    EventBody::BookAssetPublish(BookAssetPayload {
        id: id.into(),
        book_id: "b1".into(),
        role: "ocr_pdf".into(),
        format: "pdf".into(),
        relative_path: format!("books/b1.ocr.{id}.pdf"),
        content_sha256: "ab".repeat(32),
        byte_size: 42,
        source_sha256: "cd".repeat(32),
        pipeline: "ocrmypdf".into(),
        pipeline_version: Some("17.8.1".into()),
        language_profile: "chi_sim+eng".into(),
        quality_profile: "fast".into(),
        page_count: 3,
        supersedes_asset_id: None,
        created_at: at,
        updated_at: at,
        updated_by_device: FIXTURE_DEVICE.into(),
    })
}

fn highlight(id: &str) -> EventBody {
    EventBody::HighlightAdd(HighlightPayload {
        id: id.into(),
        book_id: "b1".into(),
        cfi_range: "epubcfi(/6/4!/2,/1:10,/1:20)".into(),
        color: "yellow".into(),
        text_content: Some("It was a bright cold day".into()),
    })
}

fn bookmark(id: &str) -> EventBody {
    EventBody::BookmarkAdd(BookmarkPayload {
        id: id.into(),
        book_id: "b1".into(),
        cfi: "epubcfi(/6/4!)".into(),
        label: Some("Chapter 1".into()),
    })
}

fn vocab(id: &str, word: &str) -> EventBody {
    EventBody::VocabAdd(VocabPayload {
        id: id.into(),
        book_id: Some("b1".into()),
        word: word.into(),
        definition: "a fortunate accident".into(),
        context_sentence: Some(format!("What {word}!")),
        cfi: None,
        mastery: "new".into(),
        review_count: 0,
        next_review_at: Some(FIXTURE_EPOCH_MS + 86_400_000),
        review_interval_days: 0,
        last_reviewed_at: None,
        last_review_rating: None,
        fsrs_stability: None,
        fsrs_difficulty: None,
        fsrs_version: 1,
        created_at: Some(FIXTURE_EPOCH_MS),
        context_explanation: None,
        mastery_source: "manual".into(),
        mastery_reason: None,
        list_status: "confirmed".into(),
        card_snapshot: None,
        source: "book".into(),
        source_label: None,
    })
}

fn review(id: &str, rating: &str) -> EventBody {
    EventBody::VocabReviewAppend(VocabReviewLogPayload {
        id: id.into(),
        vocab_word_id: "v1".into(),
        reviewed_at: FIXTURE_EPOCH_MS,
        rating: rating.into(),
        state_before: Some("review".into()),
        stability_before: Some(4.5),
        difficulty_before: Some(6.25),
        elapsed_days: Some(3),
        scheduled_days: Some(9),
        fsrs_version: Some(1),
    })
}

fn note(id: &str) -> EventBody {
    EventBody::NoteUpsert(NotePayload {
        id: id.into(),
        book_id: Some("b1".into()),
        anchor_kind: "word".into(),
        normalized_word: Some("serendipity".into()),
        scope: "global".into(),
        location: Some("epubcfi(/6/4!)".into()),
        selected_text: Some("serendipity".into()),
        content: "Remember the positive connotation.".into(),
        content_format: "plain_text".into(),
        created_at: FIXTURE_EPOCH_MS,
    })
}

fn word_mark(word: &str) -> (String, EventBody) {
    let normalized = normalize_learning_term(word);
    let id = word_mark_rule_id("b1", &normalized, "exact");
    let body = EventBody::WordMarkUpsert(WordMarkPayload {
        id: id.clone(),
        book_id: "b1".into(),
        normalized_word: normalized,
        display_word: word.into(),
        match_mode: "exact".into(),
        color: "lookup".into(),
        enabled: true,
        created_at: FIXTURE_EPOCH_MS,
    });
    (id, body)
}

fn chat_message(id: &str, content: &str, role: &str) -> ChatMessagePayload {
    ChatMessagePayload {
        id: id.into(),
        chat_id: "ch1".into(),
        role: role.into(),
        content: content.into(),
        context: None,
        metadata: None,
    }
}

fn font(id: &str) -> EventBody {
    EventBody::CustomFontUpsert(CustomFontPayload {
        id: id.into(),
        family_name: format!("Sample {id}"),
        // Fonts travel under their content hash.
        file_name: format!(
            "{}.ttf",
            if id == "font-1" { "a1" } else { "b2" }.repeat(32)
        ),
        format: "truetype".into(),
        file_size: 1_024,
        created_at: FIXTURE_EPOCH_MS,
    })
}

fn setting(book: Option<&str>, key: &str, value: &str) -> EventBody {
    EventBody::SettingSet(SettingPayload {
        book: book.map(Into::into),
        key: key.into(),
        value: Some(value.into()),
    })
}

/// The fixed history: everything up to `SNAPSHOT_COVERS` builds the live
/// state, the rest edits it and deletes a second copy of each entity so the
/// tombstones are populated too.
fn fixture_bodies() -> Vec<EventBody> {
    let (rule, rule_upsert) = word_mark("Serendipity");
    let (doomed_rule, doomed_rule_upsert) = word_mark("Ephemeral");
    let mut bodies = vec![
        // Snapshot part.
        book("b1", "First sample"),
        book("b2", "Second sample"),
        asset("asset-1", FIXTURE_EPOCH_MS),
        EventBody::BookProgressSet {
            book: "b1".into(),
            progress: 12,
            cfi: Some("epubcfi(/6/4!/2[c01])".into()),
        },
        EventBody::BookStatusSet {
            book: "b1".into(),
            status: "reading".into(),
        },
        EventBody::BookMetadataSet {
            book: "b1".into(),
            field: "author".into(),
            value: json!("A. Writer"),
        },
        highlight("h1"),
        EventBody::HighlightColorSet {
            id: "h1".into(),
            color: "pink".into(),
        },
        bookmark("bm1"),
        vocab("v1", "serendipity"),
        EventBody::VocabListStatusSet {
            id: "v1".into(),
            list_status: "confirmed".into(),
            card_snapshot: None,
        },
        EventBody::VocabMasterySet {
            id: "v1".into(),
            mastery: "learning".into(),
            next_review_at: Some(FIXTURE_EPOCH_MS + 7 * 86_400_000),
            review_count: 3,
            review_interval_days: 7,
            last_reviewed_at: Some(FIXTURE_EPOCH_MS),
            last_review_rating: Some("good".into()),
            fsrs_stability: Some(4.5),
            fsrs_difficulty: Some(6.25),
            fsrs_version: 1,
            mastery_source: "manual".into(),
            mastery_reason: None,
        },
        EventBody::VocabDefinitionSet {
            id: "v1".into(),
            definition: "an unexpectedly happy turn".into(),
        },
        EventBody::VocabCardSet {
            id: "v1".into(),
            definition: "an unexpectedly happy turn".into(),
            context_explanation: Some("Here it lands on the narrator.".into()),
            card_snapshot: Some(r#"{"modules":{"word_info":{"summary":"luck"}}}"#.into()),
        },
        review("rev-1", "good"),
        note("note-1"),
        rule_upsert,
        EventBody::WordMarkExceptionSet(WordMarkExceptionPayload {
            id: word_mark_exception_id(&rule, "epubcfi(/6/4!)"),
            rule_id: rule.clone(),
            book_id: "b1".into(),
            normalized_word: "serendipity".into(),
            location: "epubcfi(/6/4!)".into(),
            excluded: true,
            created_at: FIXTURE_EPOCH_MS,
        }),
        EventBody::LookupOccurrenceMarkSet(LookupOccurrenceMarkPayload {
            id: lookup_occurrence_mark_id("b1", "epubcfi(/6/6!/4/2:3)"),
            book_id: "b1".into(),
            normalized_word: "gaunt".into(),
            display_word: "gaunt".into(),
            location: "epubcfi(/6/6!/4/2:3)".into(),
            enabled: true,
            created_at: FIXTURE_EPOCH_MS,
        }),
        EventBody::AutoHighlightDismissalSet(AutoHighlightDismissalPayload {
            id: auto_highlight_dismissal_id("b1", "lookup:record-1"),
            book_id: "b1".into(),
            anchor: "lookup:record-1".into(),
            dismissed: true,
            created_at: FIXTURE_EPOCH_MS,
        }),
        EventBody::PreglossFeedbackSet(PreglossFeedbackPayload {
            lemma: "gaunt".into(),
            sense: String::new(),
            known: true,
            source: "know_button".into(),
            difficulty: 9.5,
        }),
        EventBody::BookSummaryUpsert(BookSummaryPayload {
            id: "summary-1".into(),
            book_id: "b1".into(),
            scope: "book".into(),
            section_index: None,
            section_title: None,
            content: "A concise overview.".into(),
            language: "en".into(),
            model: None,
            source_sha256: "ef".repeat(32),
            created_at: FIXTURE_EPOCH_MS,
            updated_at: FIXTURE_EPOCH_MS,
            user_edited: false,
            updated_by_device: FIXTURE_DEVICE.into(),
        }),
        EventBody::CollectionCreate {
            id: "c1".into(),
            name: "Favourites".into(),
            sort_order: 0,
        },
        EventBody::CollectionBookAdd {
            collection: "c1".into(),
            book: "b1".into(),
        },
        EventBody::ChatCreate {
            id: "ch1".into(),
            book: "b1".into(),
            title: "New chat".into(),
            model: None,
        },
        EventBody::ChatMessageAdd(chat_message("m1", "Hello.", "user")),
        EventBody::ChatMessageAdd(chat_message("m2", "Hi.", "assistant")),
        font("font-1"),
        setting(None, "font_family", "serif"),
        setting(Some("b1"), "font", "Georgia"),
        // Log part.
        highlight("h2"),
        EventBody::HighlightNoteSet {
            id: "h1".into(),
            note: None,
        },
        EventBody::HighlightDelete { id: "h2".into() },
        bookmark("bm2"),
        EventBody::BookmarkDelete { id: "bm2".into() },
        vocab("v2", "ephemeral"),
        EventBody::VocabDelete { id: "v2".into() },
        note("note-2"),
        EventBody::NoteDelete {
            id: "note-2".into(),
        },
        doomed_rule_upsert,
        EventBody::WordMarkDelete { id: doomed_rule },
        EventBody::TranslationAdd(TranslationPayload {
            id: "t1".into(),
            book_id: "b1".into(),
            source_text: "hello".into(),
            translated_text: "你好".into(),
            target_language: "zh".into(),
            cfi: None,
        }),
        EventBody::TranslationDelete { id: "t1".into() },
        EventBody::CollectionRename {
            id: "c1".into(),
            name: "Top reads".into(),
        },
        EventBody::CollectionReorder {
            id: "c1".into(),
            sort_order: 2,
        },
        EventBody::CollectionCreate {
            id: "c2".into(),
            name: "Short-lived".into(),
            sort_order: 1,
        },
        EventBody::CollectionBookAdd {
            collection: "c2".into(),
            book: "b1".into(),
        },
        EventBody::CollectionBookRemove {
            collection: "c2".into(),
            book: "b1".into(),
        },
        EventBody::CollectionDelete { id: "c2".into() },
        EventBody::ChatRename {
            id: "ch1".into(),
            title: "About the opening".into(),
        },
        EventBody::ChatMessageReplace(chat_message("m2", "Hi there.", "assistant")),
        EventBody::ChatCreate {
            id: "ch2".into(),
            book: "b1".into(),
            title: "Short-lived".into(),
            model: None,
        },
        EventBody::ChatDelete { id: "ch2".into() },
        font("font-2"),
        EventBody::CustomFontDelete {
            id: "font-2".into(),
        },
        asset("asset-2", FIXTURE_EPOCH_MS + 1),
        EventBody::BookAssetDelete {
            id: "asset-2".into(),
        },
        EventBody::BookProgressSet {
            book: "b1".into(),
            progress: 34,
            cfi: Some("epubcfi(/6/8!/2)".into()),
        },
        setting(
            None,
            "book_sources",
            r#"[{"id":"s1","name":"Sample","url":"https://example.org/?q={query}","kind":"search"}]"#,
        ),
        review("rev-2", "again"),
        EventBody::BookDelete { id: "b2".into() },
    ];
    // Keep `SNAPSHOT_COVERS` honest when the history grows.
    assert!(matches!(
        bodies[SNAPSHOT_COVERS - 1],
        EventBody::SettingSet(SettingPayload { book: Some(_), .. })
    ));
    bodies.shrink_to_fit();
    bodies
}

/// The fixed history as this build stamps it.
pub(super) fn fixture_events() -> Vec<Event> {
    fixture_bodies()
        .into_iter()
        .enumerate()
        .map(|(i, body)| stamped_event(ulid(i), ts(i), FIXTURE_DEVICE, body))
        .collect()
}

/// Rows per snapshot section (tombstones per entity), for the manifest.
pub(super) fn section_counts(state: &SnapshotState) -> Value {
    let mut value = serde_json::to_value(state).expect("snapshot state serialises");
    let map = value.as_object_mut().expect("snapshot state is an object");
    let mut counts = serde_json::Map::new();
    for (name, section) in map.iter() {
        if name == "tombstones" {
            if let Some(entities) = section.as_object() {
                for (entity, ids) in entities {
                    counts.insert(format!("tombstones.{entity}"), json!(len_of(ids)));
                }
            }
        } else {
            counts.insert(name.clone(), json!(len_of(section)));
        }
    }
    Value::Object(counts)
}

fn len_of(section: &Value) -> usize {
    match section {
        Value::Object(map) => map.len(),
        Value::Array(items) => items.len(),
        _ => 0,
    }
}

/// Write the sample for `version` into `out`.
pub(super) fn write_fixture(version: &str, out: &Path) -> crate::error::AppResult<()> {
    let events = fixture_events();
    let logs = out.join("logs");
    fs::create_dir_all(&logs)?;

    let mut snapshot = Snapshot::from_events(FIXTURE_DEVICE, &events[..SNAPSHOT_COVERS])?;
    snapshot.generated_at = ts(SNAPSHOT_COVERS);
    snapshot.write_atomic(&logs.join(format!("{FIXTURE_DEVICE}.snapshot.json")))?;

    let mut buf = Vec::new();
    for event in &events[SNAPSHOT_COVERS..] {
        encode_event_line(event, &mut buf)?;
    }
    fs::write(logs.join(format!("{FIXTURE_DEVICE}.jsonl")), buf)?;

    let all = Snapshot::from_events(FIXTURE_DEVICE, &events)?;
    let manifest = json!({
        "version": version,
        "device": FIXTURE_DEVICE,
        "event_schema": EVENT_SCHEMA_VERSION,
        "snapshot_schema": crate::sync::snapshot::SNAPSHOT_SCHEMA_VERSION,
        "events": events.len(),
        "snapshot_covers": SNAPSHOT_COVERS,
        "rows": section_counts(&all.state),
    });
    let mut text = serde_json::to_string_pretty(&manifest)
        .map_err(|e| crate::error::AppError::Other(e.to_string()))?;
    text.push('\n');
    fs::write(out.join("manifest.json"), text)?;
    Ok(())
}

/// The generator. Ignored so the normal suite does not write to the tree;
/// `scripts/write-sync-compat-fixture.mjs` runs it with
/// `SYNC_COMPAT_FIXTURE_VERSION` and `SYNC_COMPAT_FIXTURE_OUT` set.
#[test]
#[ignore = "writes a sync-compat sample; run through scripts/write-sync-compat-fixture.mjs"]
fn write_sync_compat_fixture() {
    let version = std::env::var("SYNC_COMPAT_FIXTURE_VERSION")
        .expect("SYNC_COMPAT_FIXTURE_VERSION is the app version the sample records");
    let out = std::env::var("SYNC_COMPAT_FIXTURE_OUT")
        .expect("SYNC_COMPAT_FIXTURE_OUT is the directory to write the sample into");
    write_fixture(&version, Path::new(&out)).unwrap();
}

/// Generating twice gives the same bytes, and the history covers every event
/// type and every snapshot section.
#[test]
fn the_sample_is_deterministic_and_covers_everything() {
    let a = tempfile::TempDir::new().unwrap();
    let b = tempfile::TempDir::new().unwrap();
    write_fixture("0.0.0", a.path()).unwrap();
    write_fixture("0.0.0", b.path()).unwrap();
    for file in [
        "manifest.json".to_string(),
        format!("logs/{FIXTURE_DEVICE}.jsonl"),
        format!("logs/{FIXTURE_DEVICE}.snapshot.json"),
    ] {
        assert_eq!(
            fs::read(a.path().join(&file)).unwrap(),
            fs::read(b.path().join(&file)).unwrap(),
            "{file} differs between two runs"
        );
    }

    for event in fixture_events() {
        crate::sync::validation::validate_event(&event, FIXTURE_DEVICE)
            .unwrap_or_else(|e| panic!("{} is not a valid event: {e:?}", event.id));
    }
    let types: std::collections::BTreeSet<String> = fixture_events()
        .iter()
        .map(|e| {
            serde_json::to_value(e).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    let source = include_str!("events.rs");
    let enum_src = source
        .split("pub enum EventBody {")
        .nth(1)
        .and_then(|rest| rest.split("\n}\n").next())
        .unwrap();
    let declared: std::collections::BTreeSet<String> = enum_src
        .lines()
        .filter_map(|l| l.trim().strip_prefix("#[serde(rename = \""))
        .filter_map(|l| l.split('"').next())
        .map(str::to_string)
        .collect();
    assert!(declared.len() > 40, "parsed {declared:?}");
    let missing: Vec<_> = declared.difference(&types).collect();
    assert!(missing.is_empty(), "the sample history misses {missing:?}");

    let manifest: Value =
        serde_json::from_slice(&fs::read(a.path().join("manifest.json")).unwrap()).unwrap();
    let empty: Vec<_> = manifest["rows"]
        .as_object()
        .unwrap()
        .iter()
        // `bookmarks` is a retired table: bookmark events replay into notes.
        .filter(|(name, n)| n.as_u64() == Some(0) && name.as_str() != "bookmarks")
        .map(|(name, _)| name.clone())
        .collect();
    assert!(
        empty.is_empty(),
        "sections the sample leaves empty: {empty:?}"
    );
}
