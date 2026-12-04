//! Reader compatibility: what a device does with a sync unit written by a
//! newer build (G1 of the 2026-12 roadmap).
//!
//! A *unit* is one event line, or one section of a snapshot (`books`,
//! `vocab_words`, …). Every unit carries two numbers:
//!
//! - `v` — the lowest reader version that understands the unit completely.
//!   This is **not** the version of the build that wrote it (that is
//!   `writer_v`). A writer fills `v` from the static tables below, never
//!   from the data: a reader that applies a unit it only partly understood
//!   records the unit's clock and can never take the rest later.
//! - `min_reader` — below this a reader must stop at the unit rather than
//!   skip it. Absent on the wire means `min_reader = v`, which is how every
//!   file written before G1 is read.
//!
//! [`decide`] turns the pair and the local reader version into one of three
//! answers. Everything that reads a sync file (the replay engine, the
//! WebDAV transport, export/import) asks here instead of comparing versions
//! itself.
//!
//! ## Which new content may be skipped
//!
//! Skipping reorders: the skipped unit is applied after an upgrade, behind
//! everything applied meanwhile. That is only harmless when the unit shares
//! no clock with anything an older reader does apply. So a unit is
//! skippable (`min_reader` below `v`) only when it is
//!
//! - a brand-new entity type (its events, snapshot section and tombstone
//!   name are all unknown to older readers), or
//! - append-only (`INSERT OR IGNORE`), or
//! - governed by a clock private to it (one settings key; one book field
//!   with its own field clock).
//!
//! Everything else stops older readers (`min_reader = v`): a new field on an
//! existing entity or snapshot section, a partial update under a shared row
//! clock, a change to a merge rule.
//!
//! Every unit that exists today has `min_reader = v = baseline`: every reader
//! that runs this module supports event schema 16 and snapshot schema 12, so
//! no reader that could act on a finer split exists for them.

// The interface lands first so the WebDAV transport and export/import can
// build against it; the replay engine and the writers adopt it next.
#![allow(dead_code)]

use super::events::{EventBody, EVENT_SCHEMA_VERSION};
use super::snapshot::{SnapshotState, SNAPSHOT_SCHEMA_VERSION};

/// Event reader version of this build.
pub const READER_EVENT_VERSION: u32 = EVENT_SCHEMA_VERSION;
/// Snapshot reader version of this build.
pub const READER_SNAPSHOT_VERSION: u32 = SNAPSHOT_SCHEMA_VERSION;

/// Envelope key of `min_reader`, on event lines and snapshot headers.
pub const MIN_READER_KEY: &str = "min_reader";
/// Envelope key of the writing build's schema version.
pub const WRITER_V_KEY: &str = "writer_v";

/// Event version every unit that predates G1 is stamped with. Fixed: it does
/// not follow `EVENT_SCHEMA_VERSION` when that is raised later.
pub const EVENT_BASELINE: u32 = 16;
/// Snapshot version every section that predates G1 is stamped with.
pub const SNAPSHOT_BASELINE: u32 = 12;

// A build can never read below the baselines it stamps existing units with.
const _: () = assert!(READER_EVENT_VERSION >= EVENT_BASELINE);
const _: () = assert!(READER_SNAPSHOT_VERSION >= SNAPSHOT_BASELINE);

/// The versions one reader reads at. Production always uses [`ReaderVersions::CURRENT`];
/// tests lower it to stand in for an older build.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReaderVersions {
    pub event: u32,
    pub snapshot: u32,
}

impl ReaderVersions {
    pub const CURRENT: Self = Self {
        event: READER_EVENT_VERSION,
        snapshot: READER_SNAPSHOT_VERSION,
    };
}

/// What a reader needs to handle one unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Requirement {
    /// Lowest reader version that understands the unit completely.
    pub v: u32,
    /// Below this a reader stops at the unit instead of skipping it.
    pub min_reader: u32,
}

impl Requirement {
    /// A unit older readers must stop at (`min_reader = v`).
    pub const fn stop_below(v: u32) -> Self {
        Self { v, min_reader: v }
    }

    /// A unit a G1-aware older reader may skip and re-read after upgrading.
    /// `since` is the first reader version that knows how to skip.
    pub const fn skippable(v: u32, since: u32) -> Self {
        Self {
            v,
            min_reader: since,
        }
    }

    /// The pair as read from a file: `min_reader` absent means `v`.
    pub fn from_wire(v: u32, min_reader: Option<u32>) -> Self {
        Self {
            v,
            min_reader: min_reader.unwrap_or(v),
        }
    }
}

/// What a reader does with one unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Understood completely: apply it.
    Apply,
    /// Not understood, and safe to leave out: do not apply it, move the
    /// peer's watermark past it, and record that this peer has content this
    /// build skipped (re-read after an upgrade).
    Skip,
    /// Not understood, and leaving it out would break convergence: do not
    /// apply it and do not move the peer's watermark past it. For a snapshot,
    /// the whole snapshot is not applied.
    Stop,
}

/// The one place a reader compares versions.
pub fn decide(req: Requirement, local: u32) -> Decision {
    if req.v <= local {
        Decision::Apply
    } else if req.min_reader <= local {
        Decision::Skip
    } else {
        Decision::Stop
    }
}

/// [`decide`] against this build's event reader version.
pub fn decide_event(req: Requirement) -> Decision {
    decide(req, READER_EVENT_VERSION)
}

/// [`decide`] against this build's snapshot reader version.
pub fn decide_snapshot(req: Requirement) -> Decision {
    decide(req, READER_SNAPSHOT_VERSION)
}

/// What an event of this type requires. The match is exhaustive on purpose:
/// a new variant does not compile until it has an entry here.
pub fn event_requirement(body: &EventBody) -> Requirement {
    use EventBody as E;
    match body {
        E::BookImport(_)
        | E::BookDelete { .. }
        | E::BookAssetPublish(_)
        | E::BookAssetDelete { .. }
        | E::BookProgressSet { .. }
        | E::BookStatusSet { .. }
        | E::BookMetadataSet { .. }
        | E::HighlightAdd(_)
        | E::HighlightDelete { .. }
        | E::HighlightColorSet { .. }
        | E::HighlightNoteSet { .. }
        | E::BookmarkAdd(_)
        | E::BookmarkDelete { .. }
        | E::VocabAdd(_)
        | E::VocabMasterySet { .. }
        | E::VocabDelete { .. }
        | E::VocabListStatusSet { .. }
        | E::VocabDefinitionSet { .. }
        | E::VocabCardSet { .. }
        | E::VocabReviewAppend(_)
        | E::NoteUpsert(_)
        | E::NoteDelete { .. }
        | E::WordMarkUpsert(_)
        | E::WordMarkDelete { .. }
        | E::WordMarkExceptionSet(_)
        | E::LookupOccurrenceMarkSet(_)
        | E::AutoHighlightDismissalSet(_)
        | E::PreglossFeedbackSet(_)
        | E::BookSummaryUpsert(_)
        | E::TranslationAdd(_)
        | E::TranslationDelete { .. }
        | E::CollectionCreate { .. }
        | E::CollectionRename { .. }
        | E::CollectionReorder { .. }
        | E::CollectionDelete { .. }
        | E::CollectionBookAdd { .. }
        | E::CollectionBookRemove { .. }
        | E::ChatCreate { .. }
        | E::ChatRename { .. }
        | E::ChatDelete { .. }
        | E::ChatMessageAdd(_)
        | E::ChatMessageReplace(_)
        | E::CustomFontUpsert(_)
        | E::CustomFontDelete { .. } => Requirement::stop_below(EVENT_BASELINE),
        E::SettingSet(payload) => setting_requirement(payload.book.is_some(), &payload.key),
    }
}

/// What a `setting.set` for this key requires. A key that becomes syncable
/// later gets its own skippable entry here: its clock is private to the key.
pub fn setting_requirement(_per_book: bool, _key: &str) -> Requirement {
    Requirement::stop_below(EVENT_BASELINE)
}

/// One snapshot section and what it requires.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SectionRequirement {
    /// The section's key in `state` on the wire.
    pub name: &'static str,
    pub req: Requirement,
}

/// The non-empty sections of `state` with what each requires. Destructures
/// `SnapshotState` on purpose: a new section does not compile until it has
/// an entry here. Empty sections are left out — they ask nothing of a reader.
pub fn snapshot_sections(state: &SnapshotState) -> Vec<SectionRequirement> {
    let SnapshotState {
        books,
        book_assets,
        highlights,
        bookmarks,
        vocab_words,
        vocab_review_log,
        notes,
        word_mark_rules,
        word_mark_exceptions,
        lookup_occurrence_marks,
        auto_highlight_dismissals,
        pregloss_feedback,
        book_summaries,
        collections,
        collection_books,
        chats,
        chat_messages,
        custom_fonts,
        settings,
        book_settings,
        tombstones,
    } = state;
    let base = Requirement::stop_below(SNAPSHOT_BASELINE);
    let sections: [(&'static str, bool, Requirement); 21] = [
        ("books", books.is_empty(), base),
        ("book_assets", book_assets.is_empty(), base),
        ("highlights", highlights.is_empty(), base),
        ("bookmarks", bookmarks.is_empty(), base),
        ("vocab_words", vocab_words.is_empty(), base),
        ("vocab_review_log", vocab_review_log.is_empty(), base),
        ("notes", notes.is_empty(), base),
        ("word_mark_rules", word_mark_rules.is_empty(), base),
        (
            "word_mark_exceptions",
            word_mark_exceptions.is_empty(),
            base,
        ),
        (
            "lookup_occurrence_marks",
            lookup_occurrence_marks.is_empty(),
            base,
        ),
        (
            "auto_highlight_dismissals",
            auto_highlight_dismissals.is_empty(),
            base,
        ),
        ("pregloss_feedback", pregloss_feedback.is_empty(), base),
        ("book_summaries", book_summaries.is_empty(), base),
        ("collections", collections.is_empty(), base),
        ("collection_books", collection_books.is_empty(), base),
        ("chats", chats.is_empty(), base),
        ("chat_messages", chat_messages.is_empty(), base),
        ("custom_fonts", custom_fonts.is_empty(), base),
        ("settings", settings.is_empty(), base),
        ("book_settings", book_settings.is_empty(), base),
        ("tombstones", tombstones.is_empty(), base),
    ];
    sections
        .into_iter()
        .filter(|(_, empty, _)| !empty)
        .map(|(name, _, req)| SectionRequirement { name, req })
        .collect()
}

/// The entries a snapshot lists under `sections`: everything non-empty in
/// `state` that asks more than the baseline — whole sections, single settings
/// keys (`settings.<key>`, `book_settings.<key>`) and tombstone entities
/// (`tombstones.<entity>`). A reader that may skip them uses the names to
/// leave the right rows out.
pub fn snapshot_wire_sections(state: &SnapshotState) -> Vec<(String, Requirement)> {
    let base = Requirement::stop_below(SNAPSHOT_BASELINE);
    let mut out: Vec<(String, Requirement)> = snapshot_sections(state)
        .into_iter()
        .filter(|section| section.req != base)
        .map(|section| (section.name.to_string(), section.req))
        .collect();
    for row in state.settings.values() {
        let req = snapshot_setting_requirement(false, &row.key);
        if req != base {
            out.push((format!("settings.{}", row.key), req));
        }
    }
    for row in state.book_settings.values() {
        let req = snapshot_setting_requirement(true, &row.key);
        if req != base {
            out.push((format!("book_settings.{}", row.key), req));
        }
    }
    for (entity, list) in &state.tombstones {
        let req = tombstone_requirement(entity);
        if !list.is_empty() && req != base {
            out.push((format!("tombstones.{entity}"), req));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.dedup_by(|a, b| a.0 == b.0);
    out
}

/// What a settings row for this key asks of a snapshot reader. A key that
/// becomes syncable later gets a skippable entry here and in
/// [`setting_requirement`].
pub fn snapshot_setting_requirement(_per_book: bool, _key: &str) -> Requirement {
    Requirement::stop_below(SNAPSHOT_BASELINE)
}

/// What a tombstone list for this entity asks of a snapshot reader. A new
/// entity type registers its tombstone name here with its section's entry.
pub fn tombstone_requirement(_entity: &str) -> Requirement {
    Requirement::stop_below(SNAPSHOT_BASELINE)
}

/// The snapshot header pair: the highest `v` and the highest `min_reader`
/// over the non-empty sections. A snapshot with nothing in it asks for the
/// baseline.
pub fn snapshot_requirement(state: &SnapshotState) -> Requirement {
    snapshot_wire_sections(state).iter().fold(
        Requirement::stop_below(SNAPSHOT_BASELINE),
        |acc, (_, req)| Requirement {
            v: acc.v.max(req.v),
            min_reader: acc.min_reader.max(req.min_reader),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decide_applies_what_it_understands() {
        assert_eq!(decide(Requirement::stop_below(16), 16), Decision::Apply);
        assert_eq!(decide(Requirement::stop_below(12), 16), Decision::Apply);
    }

    #[test]
    fn decide_skips_a_skippable_unit_it_does_not_understand() {
        let req = Requirement::skippable(17, 16);
        assert_eq!(decide(req, 16), Decision::Skip);
        assert_eq!(decide(req, 17), Decision::Apply);
        assert_eq!(decide(req, 15), Decision::Stop);
    }

    #[test]
    fn decide_stops_at_a_unit_that_must_not_be_skipped() {
        assert_eq!(decide(Requirement::stop_below(17), 16), Decision::Stop);
    }

    #[test]
    fn absent_min_reader_reads_as_v() {
        assert_eq!(
            Requirement::from_wire(17, None),
            Requirement::stop_below(17)
        );
        assert_eq!(
            Requirement::from_wire(17, Some(16)),
            Requirement::skippable(17, 16)
        );
    }

    #[test]
    fn a_min_reader_above_v_never_stops_a_reader_that_understands() {
        assert_eq!(
            decide(Requirement::from_wire(16, Some(20)), 16),
            Decision::Apply
        );
    }

    #[test]
    fn baselines_match_the_versions_g1_shipped_with() {
        // Raising the schema constants later must not move the baselines:
        // the units that exist today stay readable by a 16/12 reader.
        assert_eq!(EVENT_BASELINE, 16);
        assert_eq!(SNAPSHOT_BASELINE, 12);
    }

    #[test]
    fn every_unit_that_exists_today_asks_for_the_baseline_and_stops_older_readers() {
        let body = EventBody::BookDelete { id: "b1".into() };
        assert_eq!(
            event_requirement(&body),
            Requirement::stop_below(EVENT_BASELINE)
        );
        assert_eq!(decide_event(event_requirement(&body)), Decision::Apply);
        assert_eq!(
            setting_requirement(false, "font_family"),
            Requirement::stop_below(EVENT_BASELINE)
        );
        let mut state = SnapshotState::default();
        state.tombstones.insert("book".into(), Vec::new());
        assert_eq!(snapshot_sections(&state).len(), 1);
        assert_eq!(
            decide_snapshot(snapshot_requirement(&state)),
            Decision::Apply
        );
    }

    #[test]
    fn an_empty_snapshot_asks_for_the_baseline() {
        assert!(snapshot_sections(&SnapshotState::default()).is_empty());
        assert_eq!(
            snapshot_requirement(&SnapshotState::default()),
            Requirement::stop_below(SNAPSHOT_BASELINE)
        );
    }
}
