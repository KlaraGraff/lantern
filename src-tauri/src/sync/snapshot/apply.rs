use rusqlite::{params, Connection, OptionalExtension, Transaction};
use ulid::Ulid;

use crate::db::CachedSql;
use crate::error::{AppError, AppResult};
use crate::sync::{merge, validation};

use super::rows::*;
use super::{MIN_SUPPORTED_SNAPSHOT_SCHEMA_VERSION, SNAPSHOT_SCHEMA_VERSION};

use crate::sync::events::Event;

fn is_supported_snapshot_schema_version(version: u32) -> bool {
    (MIN_SUPPORTED_SNAPSHOT_SCHEMA_VERSION..=SNAPSHOT_SCHEMA_VERSION).contains(&version)
}

impl Snapshot {
    /// Build a snapshot from an event sequence. Used by compaction (own log
    /// → own snapshot) and by tests. Folds events into an in-memory DB via
    /// `merge::apply_event`, then dumps the materialized rows back out as
    /// the snapshot state.
    ///
    /// `events` should already be in `(ts, device)` order — the same order
    /// `ReplayEngine::tick()` uses. The snapshot's `id` and
    /// `truncated_before` are set to the lexicographically largest event id
    /// seen (callers that want a more conservative truncation point can
    /// override `truncated_before` on the returned struct).
    #[cfg(test)]
    pub fn from_events(device: &str, events: &[Event]) -> AppResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        crate::db::Db::run_migrations_on_scratch(&conn)?;
        {
            let tx = conn.transaction()?;
            for ev in events {
                merge::apply_event(&tx, ev)?;
            }
            tx.commit()?;
        }

        let state = dump_state(&conn)?;
        let max_id = events
            .iter()
            .map(|e| e.id.clone())
            .max()
            .unwrap_or_else(|| Ulid::nil().to_string());

        Ok(Snapshot {
            v: SNAPSHOT_SCHEMA_VERSION,
            device: device.to_string(),
            id: max_id.clone(),
            generated_at: chrono::Utc::now().timestamp_millis(),
            truncated_before: Some(max_id),
            state,
            min_reader: None,
            writer_v: None,
            sections: Default::default(),
        })
    }

    /// Build a snapshot directly from an open lantern.db (legacy file-sync
    /// or freshly-migrated local DB). Skips the merge-engine roundtrip
    /// because the DB already holds the materialized state — we just dump
    /// every synced table.
    ///
    /// `id` is freshly minted (no log exists yet — peers will treat this
    /// as a brand-new snapshot id in their `_replay_state` watermarks).
    /// `truncated_before` is `None` so peers don't try to truncate a tail
    /// that doesn't exist on this device.
    ///
    /// Used by `migration::run_migration` to bootstrap the per-device log
    /// from a legacy DB. Caller is responsible for ensuring `conn` has
    /// already been migrated to the current schema (Db::init does this).
    pub fn from_legacy_db(conn: &Connection, device: &str) -> AppResult<Self> {
        let state = dump_state(conn)?;
        let id = Ulid::new().to_string();
        Ok(Snapshot {
            v: SNAPSHOT_SCHEMA_VERSION,
            device: device.to_string(),
            id,
            generated_at: chrono::Utc::now().timestamp_millis(),
            truncated_before: None,
            state,
            min_reader: None,
            writer_v: None,
            sections: Default::default(),
        })
    }
}

/// What a reader makes of a peer snapshot before applying it
/// (`Snapshot::for_reader`).
// One per peer per tick, moved straight into the apply list.
#[allow(clippy::large_enum_variant)]
#[derive(Debug)]
pub enum ReaderView {
    /// Apply it. `skipped` is true when sections this reader may leave out
    /// were removed from it: the peer must then be marked for a re-read.
    Apply { snapshot: Snapshot, skipped: bool },
    /// Do not apply any of it (`compat::Decision::Stop`); the value is the
    /// reader version it needs.
    Stop(u32),
}

impl Snapshot {
    /// Decide, as a reader at snapshot version `reader`, what to do with this
    /// peer snapshot (`compat::decide`). Sections this reader may skip are
    /// removed — never applied in part — and any section it must stop at keeps
    /// the whole snapshot out, as before G1.
    pub fn for_reader(mut self, reader: u32) -> ReaderView {
        use crate::sync::compat::{decide, Decision, Requirement};
        let header = Requirement::from_wire(self.v, self.min_reader);
        match decide(header, reader) {
            Decision::Apply => {
                return ReaderView::Apply {
                    snapshot: self,
                    skipped: false,
                }
            }
            Decision::Stop => return ReaderView::Stop(header.v),
            Decision::Skip => {}
        }
        let sections = std::mem::take(&mut self.sections);
        let mut left_out = 0usize;
        for (name, wire) in &sections {
            let req = Requirement::from_wire(wire.v, wire.min_reader);
            match decide(req, reader) {
                Decision::Apply => {}
                Decision::Stop => return ReaderView::Stop(req.v),
                Decision::Skip => {
                    self.state.leave_out(name);
                    left_out += 1;
                }
            }
        }
        // The header asks for more than this reader has, yet no listed section
        // does: whatever it does not understand is not named, so it cannot be
        // left out cleanly. Applied anyway, the parts it does not understand
        // would be dropped for good. A writer bug the fingerprint test should
        // catch; stop rather than apply in part.
        if left_out == 0 {
            ::log::warn!(
                "sync: snapshot of {} asks for reader {} but lists nothing to leave out; not applied",
                self.device,
                header.v
            );
            return ReaderView::Stop(header.v);
        }
        // What is left is what this reader understands. Read it as written
        // for this reader, so the envelope checks in `apply_peer` hold.
        self.v = self.v.min(reader);
        self.min_reader = None;
        ReaderView::Apply {
            snapshot: self,
            skipped: true,
        }
    }

    /// Apply this snapshot into local SQLite. Idempotent under repeated
    /// application; tombstones in `state.tombstones` are written first so
    /// the entity rows that follow can short-circuit on the local-tombstone
    /// check. Watermarks are advanced per Step 6 of the spec.
    ///
    /// `peer_device` is the keyed `_replay_state.peer_device` — usually
    /// `self.device`, but the caller passes it explicitly so this works for
    /// the migration apply-back case (where the snapshot's `device` is the
    /// migrating device but `_replay_state` still treats it as a peer).
    pub fn apply_peer(&self, tx: &Transaction, peer_device: &str) -> AppResult<ApplyOutcome> {
        validation::validate_peer_device(peer_device)?;
        if self.device != peer_device
            || !is_supported_snapshot_schema_version(self.v)
            || self.id.parse::<Ulid>().is_err()
        {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_ENVELOPE_INVALID".to_string(),
            ));
        }
        // A lower envelope version must not smuggle state introduced by a
        // newer schema. Otherwise an older client can accept the envelope,
        // ignore the unknown field, and advance its watermark past data it
        // never materialized.
        if self.v < 2 && (!self.state.notes.is_empty() || !self.state.word_mark_rules.is_empty()) {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_ENVELOPE_INVALID".to_string(),
            ));
        }
        if self.v < 3
            && (!self.state.word_mark_exceptions.is_empty()
                || !self.state.lookup_occurrence_marks.is_empty())
        {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_WORD_MARK_EXCEPTION_INVALID".to_string(),
            ));
        }
        if self.v < 4 && !self.state.book_summaries.is_empty() {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_BOOK_SUMMARY_INVALID".to_string(),
            ));
        }
        if self.v < 5
            && self
                .state
                .book_summaries
                .values()
                .any(|row| row.user_edited)
        {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_BOOK_SUMMARY_INVALID".to_string(),
            ));
        }
        if self.v < 7 && !self.state.book_assets.is_empty() {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_BOOK_ASSET_INVALID".to_string(),
            ));
        }
        if self.v < 11 && !self.state.auto_highlight_dismissals.is_empty() {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_AUTO_HIGHLIGHT_DISMISSAL_INVALID".to_string(),
            ));
        }
        if self.v < 12 && !self.state.pregloss_feedback.is_empty() {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_PREGLOSS_FEEDBACK_INVALID".to_string(),
            ));
        }
        if self.v < 8
            && (!self.state.custom_fonts.is_empty()
                || !self.state.settings.is_empty()
                || !self.state.book_settings.is_empty())
        {
            return Err(AppError::Other(
                "SYNC_SNAPSHOT_CUSTOM_FONT_INVALID".to_string(),
            ));
        }
        let snapshot_id = self
            .id
            .parse::<Ulid>()
            .map_err(|_| AppError::Other("SYNC_SNAPSHOT_ENVELOPE_INVALID".to_string()))?;
        validation::ensure_not_from_far_future(
            self.generated_at,
            "SYNC_SNAPSHOT_ENVELOPE_INVALID",
        )?;
        validation::ensure_not_from_far_future(
            i64::try_from(snapshot_id.timestamp_ms())
                .map_err(|_| AppError::Other("SYNC_SNAPSHOT_ENVELOPE_INVALID".to_string()))?,
            "SYNC_SNAPSHOT_ENVELOPE_INVALID",
        )?;
        for (id, book) in &self.state.books {
            crate::sync::book_fields::validate(&book.field_clocks)?;
            validation::validate_entity_id(id)?;
            validation::validate_book_file_path(&book.file_path)?;
            if let Some(path) = book.cover_path.as_deref() {
                validation::validate_cover_path(path)?;
            }
            if let Some(path) = book.source_file_path.as_deref() {
                validation::validate_book_file_path(path)?;
            }
        }
        for (id, asset) in &self.state.book_assets {
            validation::validate_book_asset_payload(&super::super::events::BookAssetPayload {
                id: id.clone(),
                book_id: asset.book_id.clone(),
                role: asset.role.clone(),
                format: asset.format.clone(),
                relative_path: asset.relative_path.clone(),
                content_sha256: asset.content_sha256.clone(),
                byte_size: asset.byte_size,
                source_sha256: asset.source_sha256.clone(),
                pipeline: asset.pipeline.clone(),
                pipeline_version: asset.pipeline_version.clone(),
                language_profile: asset.language_profile.clone(),
                quality_profile: asset.quality_profile.clone(),
                page_count: asset.page_count,
                supersedes_asset_id: asset.supersedes_asset_id.clone(),
                created_at: asset.created_at,
                updated_at: asset.updated_at,
                updated_by_device: asset.updated_by_device.clone(),
            })?;
        }
        for (id, note) in &self.state.notes {
            validation::validate_note_fields(
                id,
                note.book_id.as_deref(),
                &note.anchor_kind,
                note.normalized_word.as_deref(),
                &note.scope,
                note.location.as_deref(),
                note.selected_text.as_deref(),
                &note.content,
                &note.content_format,
            )?;
            validation::ensure_not_from_far_future(note.created_at, "SYNC_SNAPSHOT_NOTE_INVALID")?;
            validation::ensure_not_from_far_future(note.updated_at, "SYNC_SNAPSHOT_NOTE_INVALID")?;
        }
        for (id, rule) in &self.state.word_mark_rules {
            validation::validate_word_mark_fields(
                id,
                &rule.book_id,
                &rule.normalized_word,
                &rule.display_word,
                &rule.match_mode,
                &rule.color,
            )?;
            validation::ensure_not_from_far_future(
                rule.created_at,
                "SYNC_SNAPSHOT_WORD_MARK_INVALID",
            )?;
            validation::ensure_not_from_far_future(
                rule.updated_at,
                "SYNC_SNAPSHOT_WORD_MARK_INVALID",
            )?;
        }
        for (id, exception) in &self.state.word_mark_exceptions {
            validation::validate_word_mark_exception_fields(
                id,
                &exception.rule_id,
                &exception.book_id,
                &exception.normalized_word,
                &exception.location,
            )?;
            validation::ensure_not_from_far_future(
                exception.created_at,
                "SYNC_SNAPSHOT_WORD_MARK_EXCEPTION_INVALID",
            )?;
            validation::ensure_not_from_far_future(
                exception.updated_at,
                "SYNC_SNAPSHOT_WORD_MARK_EXCEPTION_INVALID",
            )?;
        }
        for (id, mark) in &self.state.lookup_occurrence_marks {
            validation::validate_lookup_occurrence_mark_fields(
                id,
                &mark.book_id,
                &mark.normalized_word,
                &mark.display_word,
                &mark.location,
            )?;
            validation::ensure_not_from_far_future(
                mark.created_at,
                "SYNC_SNAPSHOT_LOOKUP_OCCURRENCE_MARK_INVALID",
            )?;
            validation::ensure_not_from_far_future(
                mark.updated_at,
                "SYNC_SNAPSHOT_LOOKUP_OCCURRENCE_MARK_INVALID",
            )?;
        }
        for (id, dismissal) in &self.state.auto_highlight_dismissals {
            validation::validate_entity_id(id)?;
            validation::validate_entity_id(&dismissal.book_id)?;
            if dismissal.anchor.trim().is_empty()
                || dismissal.anchor.len() > 512
                || dismissal.anchor.chars().any(char::is_control)
                || id.as_str()
                    != crate::sync::events::auto_highlight_dismissal_id(
                        &dismissal.book_id,
                        &dismissal.anchor,
                    )
            {
                return Err(AppError::Other(
                    "SYNC_AUTO_HIGHLIGHT_DISMISSAL_INVALID".to_string(),
                ));
            }
            validation::ensure_valid_sync_timestamp(
                dismissal.updated_at,
                "SYNC_AUTO_HIGHLIGHT_DISMISSAL_INVALID",
            )?;
        }
        for (id, row) in &self.state.pregloss_feedback {
            validation::validate_pregloss_feedback_fields(
                &row.lemma,
                &row.sense,
                &row.source,
                row.difficulty,
            )?;
            if id.as_str() != crate::sync::events::pregloss_feedback_id(&row.lemma, &row.sense) {
                return Err(AppError::Other(
                    "SYNC_PREGLOSS_FEEDBACK_INVALID".to_string(),
                ));
            }
            validation::ensure_valid_sync_timestamp(
                row.updated_at,
                "SYNC_PREGLOSS_FEEDBACK_INVALID",
            )?;
        }
        for (entity, tombstones) in &self.state.tombstones {
            validation::validate_tombstone_entity(entity)?;
            for tombstone in tombstones {
                validation::validate_tombstone_id(entity, &tombstone.id)?;
                validation::ensure_valid_sync_timestamp(
                    tombstone.ts,
                    "SYNC_SNAPSHOT_TOMBSTONE_INVALID",
                )?;
            }
        }
        let prior: Option<(Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT last_snapshot_id, last_event_id
                 FROM _replay_state WHERE peer_device = ?1",
                params![peer_device],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map(Some)
            .or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                other => Err(other),
            })?;

        let prior_snap = prior.as_ref().and_then(|(s, _)| s.clone());
        let prior_event = prior.as_ref().and_then(|(_, e)| e.clone());

        if prior_snap.as_deref() == Some(self.id.as_str()) {
            return Ok(ApplyOutcome::AlreadyApplied);
        }

        // Spec step 4b: snapshot summarises events we've already individually
        // applied — skip rows but bump last_snapshot_id so we don't re-parse.
        if prior_event
            .as_deref()
            .is_some_and(|e| e >= self.id.as_str())
        {
            upsert_replay_state(tx, peer_device, Some(&self.id), prior_event.as_deref())?;
            return Ok(ApplyOutcome::HeaderOnly);
        }

        // Spec step 5: tombstones first. Route every entry through
        // `merge::cascade_delete` so a snapshot ingest scrubs the same
        // child rows that the corresponding event-path delete would have
        // — otherwise applying a peer snapshot leaves orphan highlights
        // for a deleted book, stranded `collection_books` joins for a
        // removed pair, etc.
        for (entity, list) in &self.state.tombstones {
            for t in list {
                if entity == merge::entity::WORD_MARK {
                    let newer_rule_exists: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM word_mark_rules
                           WHERE id = ?1 AND updated_at > ?2
                         )",
                        params![t.id, t.ts],
                        |row| row.get(0),
                    )?;
                    if newer_rule_exists {
                        // Unlike permanent entity deletion, the legacy word
                        // marker tombstone can be superseded by a newer full
                        // upsert. Do not let an old peer snapshot disable that
                        // already-materialized newer state.
                        continue;
                    }
                }
                if entity == merge::entity::BOOK_SETTING {
                    let Some((book_id, key)) = t.id.split_once(':') else {
                        continue;
                    };
                    let newer_setting_exists: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM book_settings
                           WHERE book_id = ?1 AND key = ?2 AND updated_at > ?3
                         )",
                        params![book_id, key, t.ts],
                        |row| row.get(0),
                    )?;
                    if newer_setting_exists {
                        continue;
                    }
                }
                if entity == merge::entity::SETTING {
                    // Same clearable-tombstone rule as `book_setting`: a
                    // strictly newer local write of the key outranks the peer's
                    // delete, so neither the row nor the tombstone is touched.
                    let newer_setting_exists: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM settings
                           WHERE key = ?1 AND updated_at > ?2
                         )",
                        params![t.id, t.ts],
                        |row| row.get(0),
                    )?;
                    if newer_setting_exists {
                        continue;
                    }
                }
                if entity == merge::entity::CUSTOM_FONT {
                    // A font id is the hash of its bytes, so a re-import after
                    // this peer's delete brings the same id back with a newer
                    // row. Like the settings above, that row outranks the
                    // older delete: neither the font nor a tombstone beside it.
                    let reimported: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM custom_fonts
                           WHERE id = ?1 AND updated_at > ?2
                         )",
                        params![t.id, t.ts],
                        |row| row.get(0),
                    )?;
                    if reimported {
                        continue;
                    }
                }
                if entity == merge::entity::COLLECTION_BOOK {
                    // Same clearable-tombstone rule as `book_setting`: removing
                    // a book and adding it back is a normal edit, so a newer
                    // local membership row outranks this peer's older removal.
                    let Some((collection_id, book_id)) = t.id.split_once(':') else {
                        continue;
                    };
                    let readded: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM collection_books
                           WHERE collection_id = ?1 AND book_id = ?2 AND updated_at > ?3
                         )",
                        params![collection_id, book_id, t.ts],
                        |row| row.get(0),
                    )?;
                    if readded {
                        continue;
                    }
                }
                merge::cascade_delete(tx, entity, &t.id, t.ts)?;
                merge::insert_tombstone(tx, entity, &t.id, t.ts)?;
            }
        }

        for (id, row) in &self.state.books {
            if merge::is_tombstoned(tx, merge::entity::BOOK, id)? {
                continue;
            }
            upsert_book(tx, id, row)?;
        }
        for (id, row) in &self.state.book_assets {
            if merge::is_tombstoned(tx, merge::entity::BOOK_ASSET, id)?
                || merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)?
            {
                continue;
            }
            insert_book_asset(tx, id, row)?;
        }
        for (id, row) in &self.state.highlights {
            if merge::is_tombstoned(tx, merge::entity::HIGHLIGHT, id)?
                || merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)?
            {
                continue;
            }
            upsert_highlight(tx, id, row)?;
        }
        // Pre-065 snapshots only. The id is the note's id, so its tombstone is
        // filed under `note` — see `merge::insert_tombstone`.
        for (id, row) in &self.state.bookmarks {
            if merge::is_tombstoned(tx, merge::entity::NOTE, id)?
                || merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)?
            {
                continue;
            }
            if validation::validate_entity_id(id).is_err()
                || validation::validate_entity_id(&row.book_id).is_err()
            {
                log::warn!("sync: skipping legacy bookmark row with an unusable id");
                continue;
            }
            insert_legacy_bookmark_as_note(tx, id, row)?;
        }
        for (id, row) in &self.state.vocab_words {
            // The book check only applies to a word that has a book: a
            // 词卷-sourced word (migration 074) cannot be resurrected by a
            // deleted book because it never belonged to one.
            let book_deleted = match row.book_id.as_deref() {
                Some(book_id) => merge::is_tombstoned(tx, merge::entity::BOOK, book_id)?,
                None => false,
            };
            if merge::is_tombstoned(tx, merge::entity::VOCAB, id)? || book_deleted {
                continue;
            }
            upsert_vocab(tx, id, row)?;
        }
        for (id, row) in &self.state.vocab_review_log {
            // Only the word's own tombstone is checked, not its book's. The
            // book check above exists to stop a deleted book's words coming
            // back; a review row cannot resurrect anything, and its word is
            // already gated by the loop above.
            if merge::is_tombstoned(tx, merge::entity::VOCAB, &row.vocab_word_id)? {
                continue;
            }
            insert_vocab_review_log(tx, id, row)?;
        }
        for (id, row) in &self.state.notes {
            if merge::is_tombstoned(tx, merge::entity::NOTE, id)? {
                continue;
            }
            if row.scope == "book" {
                if let Some(book_id) = row.book_id.as_deref() {
                    if merge::is_tombstoned(tx, merge::entity::BOOK, book_id)? {
                        continue;
                    }
                }
            }
            upsert_note(tx, id, row)?;
        }
        for (id, row) in &self.state.word_mark_rules {
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                continue;
            }
            upsert_word_mark(tx, id, row)?;
        }
        for (id, row) in &self.state.word_mark_exceptions {
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                continue;
            }
            upsert_word_mark_exception(tx, id, row)?;
        }
        for (id, row) in &self.state.lookup_occurrence_marks {
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                continue;
            }
            upsert_lookup_occurrence_mark(tx, id, row)?;
        }
        for (id, row) in &self.state.auto_highlight_dismissals {
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                continue;
            }
            upsert_auto_highlight_dismissal(tx, id, row)?;
        }
        for row in self.state.pregloss_feedback.values() {
            upsert_pregloss_feedback(tx, row)?;
        }
        for (id, row) in &self.state.book_summaries {
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                continue;
            }
            upsert_book_summary(tx, id, row)?;
        }
        for (id, row) in &self.state.collections {
            if merge::is_tombstoned(tx, merge::entity::COLLECTION, id)? {
                continue;
            }
            upsert_collection(tx, id, row)?;
        }
        for (key, row) in &self.state.collection_books {
            if merge::is_tombstoned(tx, merge::entity::COLLECTION, &row.collection_id)?
                || merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)?
            {
                continue;
            }
            // Own membership tombstone is clearable, like `book_setting`: a
            // remove followed by a later re-add is a normal edit, so a
            // tombstone at or after this row outranks it and only a strictly
            // older one is superseded.
            if merge::tombstone_timestamp(tx, merge::entity::COLLECTION_BOOK, key)?
                .is_some_and(|timestamp| timestamp >= row.updated_at)
            {
                continue;
            }
            tx.execute_cached(
                "DELETE FROM _tombstones WHERE entity = ?1 AND id = ?2",
                params![merge::entity::COLLECTION_BOOK, key],
            )?;
            upsert_collection_book(tx, row)?;
        }
        for (id, row) in &self.state.chats {
            if merge::is_tombstoned(tx, merge::entity::CHAT, id)? {
                continue;
            }
            if merge::is_tombstoned(tx, merge::entity::BOOK, &row.book_id)? {
                // Mirror apply_chat_create: a suppressed chat needs its own
                // tombstone because chat messages only carry chat_id and
                // cannot consult the deleted parent book. `created_at` is the
                // original chat.create event time represented by the row.
                merge::insert_tombstone(tx, merge::entity::CHAT, id, row.created_at)?;
                continue;
            }
            upsert_chat(tx, id, row)?;
        }
        for (id, row) in &self.state.chat_messages {
            if merge::is_tombstoned(tx, merge::entity::CHAT_MESSAGE, id)?
                || merge::is_tombstoned(tx, merge::entity::CHAT, &row.chat_id)?
            {
                continue;
            }
            insert_chat_message(tx, id, row)?;
        }
        for (id, row) in &self.state.custom_fonts {
            // A row that fails the font check is left out on its own rather
            // than refusing the whole snapshot: refused, the snapshot would
            // hold back every change from that peer over one font it cannot
            // use anyway. This build never writes such a row (`dump_state`).
            if let Err(e) = validation::validate_custom_font(id, &row.file_name) {
                ::log::warn!("sync: leaving out custom font {id} from a peer snapshot: {e}");
                continue;
            }
            if merge::is_tombstoned(tx, merge::entity::CUSTOM_FONT, id)? {
                continue;
            }
            upsert_custom_font(tx, id, row)?;
        }
        // Non-whitelisted keys are skipped rather than rejected: a snapshot from
        // a newer Lantern that syncs one more key must not wedge this peer's
        // watermark, and the value is meaningless to us anyway.
        for row in self.state.settings.values() {
            if !super::super::events::is_syncable_setting(false, &row.key) {
                continue;
            }
            if merge::tombstone_timestamp(tx, merge::entity::SETTING, &row.key)?
                .is_some_and(|timestamp| timestamp >= row.updated_at)
            {
                continue;
            }
            tx.execute_cached(
                "DELETE FROM _tombstones WHERE entity = ?1 AND id = ?2",
                params![merge::entity::SETTING, row.key],
            )?;
            upsert_setting(tx, None, row)?;
        }
        for row in self.state.book_settings.values() {
            let Some(book_id) = row.book_id.as_deref() else {
                continue;
            };
            if !super::super::events::is_syncable_setting(true, &row.key)
                || merge::is_tombstoned(tx, merge::entity::BOOK, book_id)?
            {
                continue;
            }
            let tombstone_id = format!("{book_id}:{}", row.key);
            if merge::tombstone_timestamp(tx, merge::entity::BOOK_SETTING, &tombstone_id)?
                .is_some_and(|timestamp| timestamp >= row.updated_at)
            {
                continue;
            }
            tx.execute_cached(
                "DELETE FROM _tombstones WHERE entity = ?1 AND id = ?2",
                params![merge::entity::BOOK_SETTING, tombstone_id],
            )?;
            upsert_setting(tx, Some(book_id), row)?;
        }

        // Watermarks: last_snapshot_id moves to this snapshot's id;
        // last_event_id is monotonic — never decrease.
        let new_event_id = match prior_event.as_deref() {
            Some(prev) if prev > self.id.as_str() => prior_event.clone(),
            _ => Some(self.id.clone()),
        };
        upsert_replay_state(tx, peer_device, Some(&self.id), new_event_id.as_deref())?;
        Ok(ApplyOutcome::Applied)
    }
}
// ---------------------------------------------------------------------------
// Per-table upserts. INSERT … ON CONFLICT … DO UPDATE WHERE pattern: insert if
// new, otherwise let LWW decide. Append-only tables use INSERT OR IGNORE
// (their rows are immutable post-creation).
// ---------------------------------------------------------------------------

pub(super) fn upsert_book(tx: &Transaction, id: &str, r: &BookRow) -> AppResult<()> {
    use crate::sync::book_fields;
    use crate::sync::events::{EventBody, EVENT_SCHEMA_VERSION};
    book_fields::validate(&r.field_clocks)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)",
        [id],
        |row| row.get(0),
    )?;
    if !exists {
        upsert_book_source(tx, id, r)?;
        for (field, clock) in &r.field_clocks {
            book_fields::stamp(tx, id, field, clock.updated_at, &clock.updated_by_device)?;
        }
        return Ok(());
    }
    for (field, clock) in &r.field_clocks {
        if !book_fields::wins(tx, id, field, clock.updated_at, &clock.updated_by_device)? {
            continue;
        }
        if field == "source" {
            upsert_book_source(tx, id, r)?;
            book_fields::stamp(tx, id, field, clock.updated_at, &clock.updated_by_device)?;
            continue;
        }
        let body = match field.as_str() {
            "progress" => EventBody::BookProgressSet {
                book: id.into(),
                progress: r.progress,
                cfi: r.current_cfi.clone(),
            },
            "status" => EventBody::BookStatusSet {
                book: id.into(),
                status: r.status.clone(),
            },
            _ => {
                let value = match field.as_str() {
                    "title" => serde_json::json!(r.title),
                    "author" => serde_json::json!(r.author),
                    "description" => serde_json::json!(r.description),
                    "cover_path" => serde_json::json!(r.cover_path),
                    "genre" => serde_json::json!(r.genre),
                    "pages" => serde_json::json!(r.pages),
                    _ => unreachable!("validated book field"),
                };
                EventBody::BookMetadataSet {
                    book: id.into(),
                    field: field.clone(),
                    value,
                }
            }
        };
        let event = Event {
            id: String::new(),
            ts: clock.updated_at,
            device: clock.updated_by_device.clone(),
            v: EVENT_SCHEMA_VERSION,
            body,
            extra: Default::default(),
        };
        match &event.body {
            EventBody::BookProgressSet { progress, cfi, .. } => {
                merge::apply_book_progress(tx, &event, id, *progress, cfi.as_deref())?
            }
            EventBody::BookStatusSet { status, .. } => {
                merge::apply_book_status(tx, &event, id, status)?
            }
            EventBody::BookMetadataSet { field, value, .. } => {
                merge::apply_book_metadata(tx, &event, id, field, value)?
            }
            _ => unreachable!(),
        }
    }
    tx.execute_cached(
        "UPDATE books SET created_at = MIN(created_at, ?2) WHERE id = ?1",
        params![id, r.created_at],
    )?;
    Ok(())
}

fn upsert_book_source(tx: &Transaction, id: &str, r: &BookRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO books
         (id, title, author, description, cover_path, file_path, genre, pages,
          format, source_format, render_format, source_file_path, source_sha256, conversion_version, preparation_state, preparation_error, status, progress, current_cfi, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 CASE WHEN COALESCE(?11, ?9) = 'text' THEN 'pending'
                      WHEN COALESCE(?11, ?9) = 'epub' AND ?10 IS NOT NULL AND ?10 <> 'epub'
                      THEN 'pending'
                      ELSE 'ready' END, NULL,
                 ?15, ?16, ?17, ?18, ?19, ?20)
         ON CONFLICT(id) DO UPDATE SET
           file_path=excluded.file_path,
           format=excluded.format,
           source_format=excluded.source_format,
           render_format=excluded.render_format,
           source_file_path=excluded.source_file_path,
           source_sha256=excluded.source_sha256,
           conversion_version=excluded.conversion_version,
           preparation_state=CASE
             WHEN excluded.render_format IS NOT 'text'
              AND NOT (excluded.render_format IS 'epub'
                       AND excluded.source_format IS NOT NULL
                       AND excluded.source_format IS NOT 'epub')
             THEN 'ready'
             WHEN excluded.source_format IS NOT books.source_format
               OR excluded.render_format IS NOT books.render_format
               OR excluded.source_file_path IS NOT books.source_file_path
               OR excluded.source_sha256 IS NOT books.source_sha256
               OR excluded.conversion_version IS NOT books.conversion_version
             THEN 'pending'
             ELSE books.preparation_state
           END,
           preparation_error=CASE
             WHEN excluded.render_format IS NOT 'text'
              AND NOT (excluded.render_format IS 'epub'
                       AND excluded.source_format IS NOT NULL
                       AND excluded.source_format IS NOT 'epub')
             THEN NULL
             WHEN excluded.source_format IS NOT books.source_format
               OR excluded.render_format IS NOT books.render_format
               OR excluded.source_file_path IS NOT books.source_file_path
               OR excluded.source_sha256 IS NOT books.source_sha256
               OR excluded.conversion_version IS NOT books.conversion_version
             THEN NULL
             ELSE books.preparation_error
           END,
           created_at=MIN(books.created_at, excluded.created_at)",
        params![
            id, r.title, r.author, r.description, r.cover_path, r.file_path,
            r.genre, r.pages, r.format, r.source_format, r.render_format,
            r.source_file_path, r.source_sha256, r.conversion_version,
            r.status, r.progress, r.current_cfi, r.created_at, r.updated_at, r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_custom_font(tx: &Transaction, id: &str, r: &CustomFontRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO custom_fonts
           (id, family_name, file_name, format, file_size, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET family_name=excluded.family_name,
           file_name=excluded.file_name, format=excluded.format,
           file_size=excluded.file_size,
           created_at=MIN(custom_fonts.created_at, excluded.created_at),
           updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
         WHERE (custom_fonts.updated_at, custom_fonts.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.family_name,
            r.file_name,
            r.format,
            r.file_size,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_setting(tx: &Transaction, book_id: Option<&str>, r: &SettingRow) -> AppResult<()> {
    match book_id {
        None => tx.execute_cached(
            "INSERT INTO settings (key, value, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,
               updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
             WHERE (settings.updated_at, settings.updated_by_device)
                 < (excluded.updated_at, excluded.updated_by_device)",
            params![r.key, r.value, r.updated_at, r.updated_by_device],
        )?,
        Some(book_id) => tx.execute_cached(
            "INSERT INTO book_settings (book_id, key, value, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(book_id, key) DO UPDATE SET value=excluded.value,
               updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
             WHERE (book_settings.updated_at, book_settings.updated_by_device)
                 < (excluded.updated_at, excluded.updated_by_device)",
            params![book_id, r.key, r.value, r.updated_at, r.updated_by_device],
        )?,
    };
    Ok(())
}

fn insert_book_asset(tx: &Transaction, id: &str, row: &BookAssetRow) -> AppResult<()> {
    let inserted = tx.execute_cached(
        "INSERT OR IGNORE INTO book_assets (
             id, book_id, role, format, relative_path, content_sha256,
             byte_size, source_sha256, pipeline, pipeline_version,
             language_profile, quality_profile, page_count,
             supersedes_asset_id, created_at, updated_at, updated_by_device
         ) VALUES (
             ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
             ?11, ?12, ?13, ?14, ?15, ?16, ?17
         )",
        params![
            id,
            row.book_id,
            row.role,
            row.format,
            row.relative_path,
            row.content_sha256,
            row.byte_size,
            row.source_sha256,
            row.pipeline,
            row.pipeline_version,
            row.language_profile,
            row.quality_profile,
            row.page_count,
            row.supersedes_asset_id,
            row.created_at,
            row.updated_at,
            row.updated_by_device,
        ],
    )?;
    if inserted > 0 {
        tx.execute_cached(
            "INSERT INTO book_asset_local_state (
                 asset_id, availability, verified_at, error_code, updated_at
             ) VALUES (?1, 'remote_only', NULL, NULL, ?2)",
            params![id, row.updated_at],
        )?;
    }
    Ok(())
}

fn upsert_highlight(tx: &Transaction, id: &str, r: &HighlightRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO highlights
         (id, book_id, cfi_range, color, text_content,
          created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           color=excluded.color,
           text_content=excluded.text_content,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (highlights.updated_at, highlights.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.cfi_range,
            r.color,
            r.text_content,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

/// Materialize a pre-065 bookmark from an old peer's snapshot as the position
/// note migration 065 would have made of it — same id, same timestamps, same
/// `'migration'` device tag, so the two derivations agree row for row.
///
/// `INSERT OR IGNORE` rather than the LWW upsert `upsert_note` uses: the
/// source snapshot predates the merge, so whatever is already under that id
/// locally is newer by construction.
fn insert_legacy_bookmark_as_note(tx: &Transaction, id: &str, r: &BookmarkRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT OR IGNORE INTO notes
         (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
          content, content_format, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, 'position', NULL, 'book', ?3, NULL, ?4, 'plain_text', ?5, ?6, 'migration')",
        params![
            id,
            r.book_id,
            r.cfi,
            r.label.as_deref().unwrap_or(""),
            r.created_at,
            r.updated_at,
        ],
    )?;
    Ok(())
}

/// `INSERT OR IGNORE`, with no `ON CONFLICT DO UPDATE` clause at all — the
/// only writer in this file shaped that way. Every neighbour here has to
/// decide which of two versions of a row wins; this one cannot, because the
/// row is immutable by construction (migration 061). If the id is already
/// present the local copy is the same review, so there is nothing to update
/// and nothing lost by skipping it.
fn insert_vocab_review_log(tx: &Transaction, id: &str, r: &VocabReviewLogRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT OR IGNORE INTO vocab_review_log
         (id, vocab_word_id, reviewed_at, rating, state_before, stability_before,
          difficulty_before, elapsed_days, scheduled_days, fsrs_version,
          created_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            id,
            r.vocab_word_id,
            r.reviewed_at,
            r.rating,
            r.state_before,
            r.stability_before,
            r.difficulty_before,
            r.elapsed_days,
            r.scheduled_days,
            r.fsrs_version,
            r.created_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

/// `definition` joins the updatable columns because `vocab.definition.set`
/// exists: a device whose log was compacted away, or one bootstrapping from a
/// snapshot, would otherwise keep a definition every live device has already
/// replaced, and its repair job would spend the reader's quota fixing it
/// again.
///
/// `context_explanation` comes along, but only into an empty column. The
/// event path never transmits it — each device displaces its own old
/// definition — and the same restraint applies here: a snapshot must not
/// overwrite the reader's own kept analysis with the sender's. Filling an
/// empty one is the case that matters, and it is the only way a device that
/// adopts a peer's repaired `definition` wholesale still ends up with the
/// long text that definition displaced.
fn upsert_vocab(tx: &Transaction, id: &str, r: &VocabRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO vocab_words
         (id, book_id, word, definition, context_sentence, context_explanation, cfi,
          mastery, mastery_source, mastery_reason, review_count, next_review_at,
          review_interval_days, last_reviewed_at, last_review_rating,
          fsrs_stability, fsrs_difficulty, fsrs_version, list_status, card_snapshot, source,
          source_label, created_at, updated_at, updated_by_device, confirmed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)
         ON CONFLICT(id) DO UPDATE SET
           definition=excluded.definition,
           context_explanation=CASE
             WHEN vocab_words.context_explanation IS NULL
               OR trim(vocab_words.context_explanation) = ''
             THEN excluded.context_explanation
             ELSE vocab_words.context_explanation
           END,
           mastery=excluded.mastery,
           mastery_source=excluded.mastery_source,
           mastery_reason=excluded.mastery_reason,
           review_count=excluded.review_count,
           next_review_at=excluded.next_review_at,
           review_interval_days=excluded.review_interval_days,
           last_reviewed_at=excluded.last_reviewed_at,
           last_review_rating=excluded.last_review_rating,
           fsrs_stability=excluded.fsrs_stability,
           fsrs_difficulty=excluded.fsrs_difficulty,
           fsrs_version=excluded.fsrs_version,
           list_status=excluded.list_status,
           card_snapshot=COALESCE(excluded.card_snapshot, vocab_words.card_snapshot),
           source=excluded.source,
           source_label=excluded.source_label,
           confirmed_at=COALESCE(excluded.confirmed_at, vocab_words.confirmed_at),
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (vocab_words.updated_at, vocab_words.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.word,
            r.definition,
            r.context_sentence,
            r.context_explanation,
            r.cfi,
            r.mastery,
            r.mastery_source,
            r.mastery_reason,
            r.review_count,
            r.next_review_at,
            r.review_interval_days,
            r.last_reviewed_at,
            r.last_review_rating,
            r.fsrs_stability,
            r.fsrs_difficulty,
            r.fsrs_version,
            r.list_status,
            r.card_snapshot,
            r.source,
            r.source_label,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
            r.confirmed_at,
        ],
    )?;
    Ok(())
}

fn upsert_note(tx: &Transaction, id: &str, r: &NoteRow) -> AppResult<()> {
    let book_id = match r.book_id.as_deref() {
        Some(book_id) if merge::is_tombstoned(tx, merge::entity::BOOK, book_id)? => None,
        value => value,
    };
    if book_id.is_none() && r.book_id.is_some() {
        // Detachment is an invariant imposed by the parent tombstone, not a
        // competing note edit. Enforce it even when the local note has a newer
        // LWW tuple (for example after replaying data from an older client).
        tx.execute_cached("UPDATE notes SET book_id = NULL WHERE id = ?1", params![id])?;
    }
    tx.execute_cached(
        "INSERT INTO notes
         (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
          content, content_format, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(id) DO UPDATE SET
           book_id=excluded.book_id,
           anchor_kind=excluded.anchor_kind,
           normalized_word=excluded.normalized_word,
           scope=excluded.scope,
           location=excluded.location,
           selected_text=excluded.selected_text,
           content=excluded.content,
           content_format=excluded.content_format,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (notes.updated_at, notes.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            book_id,
            r.anchor_kind,
            r.normalized_word,
            r.scope,
            r.location,
            r.selected_text,
            r.content,
            r.content_format,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_word_mark(tx: &Transaction, id: &str, r: &WordMarkRow) -> AppResult<()> {
    if merge::tombstone_timestamp(tx, merge::entity::WORD_MARK, id)?
        .is_some_and(|deleted_at| deleted_at >= r.updated_at)
    {
        return Ok(());
    }
    tx.execute_cached(
        "DELETE FROM _tombstones WHERE entity = ?1 AND id = ?2",
        params![merge::entity::WORD_MARK, id],
    )?;
    let prior_rule_id: Option<String> = tx
        .query_row(
            "SELECT id FROM word_mark_rules
             WHERE book_id = ?1 AND normalized_word = ?2 AND match_mode = ?3",
            params![r.book_id, r.normalized_word, r.match_mode],
            |row| row.get(0),
        )
        .optional()?;
    let changed = tx.execute_cached(
        "INSERT INTO word_mark_rules
         (id, book_id, normalized_word, display_word, match_mode, color, enabled,
          created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(book_id, normalized_word, match_mode) DO UPDATE SET
           id=excluded.id,
           display_word=excluded.display_word,
           color=excluded.color,
           enabled=excluded.enabled,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (word_mark_rules.updated_at, word_mark_rules.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.normalized_word,
            r.display_word,
            r.match_mode,
            r.color,
            r.enabled as i64,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    let repaired_legacy_id = prior_rule_id
        .as_deref()
        .is_some_and(|prior_id| prior_id != id);
    if repaired_legacy_id {
        tx.execute_cached(
            "UPDATE word_mark_rules SET id = ?1
             WHERE book_id = ?2 AND normalized_word = ?3 AND match_mode = ?4",
            params![id, r.book_id, r.normalized_word, r.match_mode],
        )?;
        let (effective_ts, effective_device): (i64, String) = tx.query_row(
            "SELECT updated_at, updated_by_device FROM word_mark_rules WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        merge::reconcile_legacy_word_mark_exceptions(
            tx,
            prior_rule_id.as_deref().expect("legacy id checked above"),
            id,
            &r.book_id,
            &r.normalized_word,
            effective_ts,
            &effective_device,
            false,
        )?;
    } else if changed > 0 {
        tx.execute_cached(
            "UPDATE word_mark_exceptions
             SET excluded = 0, updated_at = ?2, updated_by_device = ?3
             WHERE rule_id = ?1
               AND (updated_at < ?2 OR (updated_at = ?2 AND updated_by_device < ?3))",
            params![id, r.updated_at, r.updated_by_device],
        )?;
    }
    Ok(())
}

fn upsert_word_mark_exception(
    tx: &Transaction,
    id: &str,
    r: &WordMarkExceptionRow,
) -> AppResult<()> {
    let parent_tuple = tx
        .query_row(
            "SELECT updated_at, updated_by_device FROM word_mark_rules WHERE id = ?1",
            params![r.rule_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let (excluded, updated_at, updated_by_device) = match parent_tuple {
        Some((ts, device))
            if (ts, device.as_str()) > (r.updated_at, r.updated_by_device.as_str()) =>
        {
            (false, ts, device)
        }
        _ => (r.excluded, r.updated_at, r.updated_by_device.clone()),
    };
    tx.execute_cached(
        "INSERT INTO word_mark_exceptions
         (id, rule_id, book_id, normalized_word, location, excluded,
          created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(rule_id, location) DO UPDATE SET
           id=excluded.id, book_id=excluded.book_id,
           normalized_word=excluded.normalized_word,
           excluded=excluded.excluded, updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (word_mark_exceptions.updated_at, word_mark_exceptions.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.rule_id,
            r.book_id,
            r.normalized_word,
            r.location,
            excluded as i64,
            r.created_at,
            updated_at,
            updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_lookup_occurrence_mark(
    tx: &Transaction,
    id: &str,
    row: &LookupOccurrenceMarkRow,
) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO lookup_occurrence_marks
         (id, book_id, normalized_word, display_word, location, enabled,
          created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(book_id, location) DO UPDATE SET
           id=excluded.id, normalized_word=excluded.normalized_word,
           display_word=excluded.display_word, enabled=excluded.enabled,
           updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
         WHERE (lookup_occurrence_marks.updated_at, lookup_occurrence_marks.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            row.book_id,
            row.normalized_word,
            row.display_word,
            row.location,
            row.enabled as i64,
            row.created_at,
            row.updated_at,
            row.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_auto_highlight_dismissal(
    tx: &Transaction,
    id: &str,
    r: &AutoHighlightDismissalRow,
) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO auto_highlight_dismissals
         (id, book_id, anchor, dismissed, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(book_id, anchor) DO UPDATE SET
           id=excluded.id, dismissed=excluded.dismissed,
           updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
         WHERE (auto_highlight_dismissals.updated_at, auto_highlight_dismissals.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.anchor,
            r.dismissed as i64,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_pregloss_feedback(tx: &Transaction, r: &PreglossFeedbackRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO pregloss_feedback
         (lemma, sense, known, source, book_id, difficulty, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7)
         ON CONFLICT(lemma, sense) DO UPDATE SET
           known=excluded.known, source=excluded.source, book_id=NULL,
           difficulty=excluded.difficulty,
           updated_at=excluded.updated_at, updated_by_device=excluded.updated_by_device
         WHERE (pregloss_feedback.updated_at, pregloss_feedback.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            r.lemma,
            r.sense,
            r.known as i64,
            r.source,
            r.difficulty,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_collection(tx: &Transaction, id: &str, r: &CollectionRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO collections
         (id, name, sort_order, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           sort_order=excluded.sort_order,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (collections.updated_at, collections.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.name,
            r.sort_order,
            r.created_at,
            r.updated_at,
            r.updated_by_device
        ],
    )?;
    Ok(())
}

fn upsert_collection_book(tx: &Transaction, r: &CollectionBookRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO collection_books
         (collection_id, book_id, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(collection_id, book_id) DO UPDATE SET
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (collection_books.updated_at, collection_books.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            r.collection_id,
            r.book_id,
            r.created_at,
            r.updated_at,
            r.updated_by_device
        ],
    )?;
    Ok(())
}

fn upsert_book_summary(tx: &Transaction, id: &str, r: &BookSummaryRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO book_summaries
         (id, book_id, scope, section_index, section_title, content, language, model,
          source_sha256, created_at, updated_at, user_edited, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(book_id, scope, COALESCE(section_index, -1)) DO UPDATE SET
           id=excluded.id, section_title=excluded.section_title, content=excluded.content,
           language=excluded.language, model=excluded.model, source_sha256=excluded.source_sha256,
           updated_at=excluded.updated_at, user_edited=excluded.user_edited,
           updated_by_device=excluded.updated_by_device
         WHERE (book_summaries.updated_at, book_summaries.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.scope,
            r.section_index,
            r.section_title,
            r.content,
            r.language,
            r.model,
            r.source_sha256,
            r.created_at,
            r.updated_at,
            r.user_edited as i64,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_chat(tx: &Transaction, id: &str, r: &ChatRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO chats
         (id, book_id, title, model, pinned, metadata, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
           title=excluded.title,
           model=excluded.model,
           pinned=excluded.pinned,
           metadata=excluded.metadata,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (chats.updated_at, chats.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.book_id,
            r.title,
            r.model,
            r.pinned as i64,
            r.metadata,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn insert_chat_message(tx: &Transaction, id: &str, r: &ChatMessageRow) -> AppResult<()> {
    tx.execute_cached(
        "INSERT INTO chat_messages
         (id, chat_id, role, content, context, metadata, created_at, updated_at, updated_by_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
           content=excluded.content,
           context=excluded.context,
           metadata=excluded.metadata,
           updated_at=excluded.updated_at,
           updated_by_device=excluded.updated_by_device
         WHERE (chat_messages.updated_at, chat_messages.updated_by_device)
             < (excluded.updated_at, excluded.updated_by_device)",
        params![
            id,
            r.chat_id,
            r.role,
            r.content,
            r.context,
            r.metadata,
            r.created_at,
            r.updated_at,
            r.updated_by_device,
        ],
    )?;
    Ok(())
}

fn upsert_replay_state(
    tx: &Transaction,
    peer: &str,
    last_snapshot: Option<&str>,
    last_event: Option<&str>,
) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    tx.execute_cached(
        "INSERT INTO _replay_state (peer_device, last_snapshot_id, last_event_id, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(peer_device) DO UPDATE SET
           last_snapshot_id = excluded.last_snapshot_id,
           last_event_id = excluded.last_event_id,
           updated_at = excluded.updated_at",
        params![peer, last_snapshot, last_event, now],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// State dump — read every synced table out of `conn` into a SnapshotState.
// Used by `Snapshot::from_events`.
// ---------------------------------------------------------------------------

pub(crate) fn dump_state(conn: &Connection) -> AppResult<SnapshotState> {
    let mut state = SnapshotState::default();

    // books — cover_data excluded from snapshots; covers sync via .img files
    let mut stmt = conn.prepare(
        "SELECT id, title, author, description, cover_path, file_path, genre, pages,
                format, source_format, render_format, source_file_path, source_sha256, conversion_version, status, progress, current_cfi,
                created_at, updated_at, updated_by_device
         FROM books",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            BookRow {
                field_clocks: Default::default(),
                title: r.get("title")?,
                author: r.get("author")?,
                description: r.get("description")?,
                cover_path: r.get("cover_path")?,
                file_path: r.get("file_path")?,
                genre: r.get("genre")?,
                pages: r.get("pages")?,
                format: r.get("format")?,
                source_format: r.get("source_format")?,
                render_format: r.get("render_format")?,
                source_file_path: r.get("source_file_path")?,
                source_sha256: r.get("source_sha256")?,
                conversion_version: r.get::<_, Option<i32>>("conversion_version")?.unwrap_or(0),
                status: r.get("status")?,
                progress: r.get("progress")?,
                current_cfi: r.get("current_cfi")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
                cover_data: None,
            },
        ))
    })?;
    for row in rows {
        let (id, mut b) = row?;
        b.field_clocks = crate::sync::book_fields::load(conn, &id)?;
        state.books.insert(id, b);
    }
    drop(stmt);

    // Immutable OCR-derived assets are synced; their per-device availability
    // is deliberately excluded and reconstructed as remote_only on apply.
    let mut stmt = conn.prepare(
        "SELECT id, book_id, role, format, relative_path, content_sha256,
                byte_size, source_sha256, pipeline, pipeline_version,
                language_profile, quality_profile, page_count,
                supersedes_asset_id, created_at, updated_at, updated_by_device
         FROM book_assets",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            BookAssetRow {
                book_id: r.get("book_id")?,
                role: r.get("role")?,
                format: r.get("format")?,
                relative_path: r.get("relative_path")?,
                content_sha256: r.get("content_sha256")?,
                byte_size: r.get("byte_size")?,
                source_sha256: r.get("source_sha256")?,
                pipeline: r.get("pipeline")?,
                pipeline_version: r.get("pipeline_version")?,
                language_profile: r.get("language_profile")?,
                quality_profile: r.get("quality_profile")?,
                page_count: r.get("page_count")?,
                supersedes_asset_id: r.get("supersedes_asset_id")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, asset) = row?;
        state.book_assets.insert(id, asset);
    }
    drop(stmt);

    // highlights
    let mut stmt = conn.prepare(
        "SELECT id, book_id, cfi_range, color, text_content,
                created_at, updated_at, updated_by_device FROM highlights",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            HighlightRow {
                book_id: r.get("book_id")?,
                cfi_range: r.get("cfi_range")?,
                color: r.get("color")?,
                text_content: r.get("text_content")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, h) = row?;
        state.highlights.insert(id, h);
    }
    drop(stmt);

    // bookmarks: nothing to capture — migration 065 retired the table, and
    // every bookmark now leaves through the `notes` pass below as an
    // `anchor_kind = 'position'` row. `state.bookmarks` stays empty on the way
    // out and is only ever filled by parsing an older peer's snapshot.

    // vocab_words
    let mut stmt = conn.prepare(
        "SELECT id, book_id, word, definition, context_sentence, cfi,
                mastery, review_count, next_review_at, review_interval_days,
                last_reviewed_at, last_review_rating,
                fsrs_stability, fsrs_difficulty, fsrs_version,
                created_at, updated_at, updated_by_device, context_explanation,
                mastery_source, mastery_reason, list_status, card_snapshot, source, source_label,
                confirmed_at
           FROM vocab_words",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            VocabRow {
                book_id: r.get("book_id")?,
                word: r.get("word")?,
                definition: r.get("definition")?,
                context_sentence: r.get("context_sentence")?,
                cfi: r.get("cfi")?,
                mastery: r.get("mastery")?,
                review_count: r.get("review_count")?,
                next_review_at: r.get("next_review_at")?,
                review_interval_days: r.get("review_interval_days")?,
                last_reviewed_at: r.get("last_reviewed_at")?,
                last_review_rating: r.get("last_review_rating")?,
                fsrs_stability: r.get("fsrs_stability")?,
                fsrs_difficulty: r.get("fsrs_difficulty")?,
                fsrs_version: r.get("fsrs_version")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
                context_explanation: r.get("context_explanation")?,
                mastery_source: r.get("mastery_source")?,
                mastery_reason: r.get("mastery_reason")?,
                list_status: r.get("list_status")?,
                card_snapshot: r.get("card_snapshot")?,
                source: r.get("source")?,
                source_label: r.get("source_label")?,
                confirmed_at: r.get("confirmed_at")?,
            },
        ))
    })?;
    for row in rows {
        let (id, v) = row?;
        state.vocab_words.insert(id, v);
    }
    drop(stmt);

    // vocab_review_log
    let mut stmt = conn.prepare(
        "SELECT id, vocab_word_id, reviewed_at, rating, state_before,
                stability_before, difficulty_before, elapsed_days,
                scheduled_days, fsrs_version, created_at, updated_by_device
           FROM vocab_review_log",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            VocabReviewLogRow {
                vocab_word_id: r.get("vocab_word_id")?,
                reviewed_at: r.get("reviewed_at")?,
                rating: r.get("rating")?,
                state_before: r.get("state_before")?,
                stability_before: r.get("stability_before")?,
                difficulty_before: r.get("difficulty_before")?,
                elapsed_days: r.get("elapsed_days")?,
                scheduled_days: r.get("scheduled_days")?,
                fsrs_version: r.get("fsrs_version")?,
                created_at: r.get("created_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, v) = row?;
        state.vocab_review_log.insert(id, v);
    }
    drop(stmt);

    // notes
    let mut stmt = conn.prepare(
        "SELECT id, book_id, anchor_kind, normalized_word, scope, location,
                selected_text, content, content_format, created_at, updated_at,
                updated_by_device FROM notes",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            NoteRow {
                book_id: r.get("book_id")?,
                anchor_kind: r.get("anchor_kind")?,
                normalized_word: r.get("normalized_word")?,
                scope: r.get("scope")?,
                location: r.get("location")?,
                selected_text: r.get("selected_text")?,
                content: r.get("content")?,
                content_format: r.get("content_format")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, note) = row?;
        state.notes.insert(id, note);
    }
    drop(stmt);

    // whole-book automatic word markers
    let mut stmt = conn.prepare(
        "SELECT id, book_id, normalized_word, display_word, match_mode, color,
                enabled, created_at, updated_at, updated_by_device
         FROM word_mark_rules",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            WordMarkRow {
                book_id: r.get("book_id")?,
                normalized_word: r.get("normalized_word")?,
                display_word: r.get("display_word")?,
                match_mode: r.get("match_mode")?,
                color: r.get("color")?,
                enabled: r.get::<_, i64>("enabled")? != 0,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, mark) = row?;
        state.word_mark_rules.insert(id, mark);
    }
    drop(stmt);

    // per-location exclusions from automatic whole-book markers
    let mut stmt = conn.prepare(
        "SELECT id, rule_id, book_id, normalized_word, location, excluded,
                created_at, updated_at, updated_by_device
         FROM word_mark_exceptions",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            WordMarkExceptionRow {
                rule_id: r.get("rule_id")?,
                book_id: r.get("book_id")?,
                normalized_word: r.get("normalized_word")?,
                location: r.get("location")?,
                excluded: r.get::<_, i64>("excluded")? != 0,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, exception) = row?;
        state.word_mark_exceptions.insert(id, exception);
    }
    drop(stmt);

    // one-location automatic marks created by successful lookups
    let mut stmt = conn.prepare(
        "SELECT id, book_id, normalized_word, display_word, location, enabled,
                created_at, updated_at, updated_by_device
         FROM lookup_occurrence_marks",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            LookupOccurrenceMarkRow {
                book_id: r.get("book_id")?,
                normalized_word: r.get("normalized_word")?,
                display_word: r.get("display_word")?,
                location: r.get("location")?,
                enabled: r.get::<_, i64>("enabled")? != 0,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, mark) = row?;
        state.lookup_occurrence_marks.insert(id, mark);
    }
    drop(stmt);

    // One reader decision per derived highlight. Device-local by nature? No:
    // the decision is what a peer has to know to stop re-deriving it.
    let mut stmt = conn.prepare(
        "SELECT id, book_id, anchor, dismissed, created_at, updated_at, updated_by_device
         FROM auto_highlight_dismissals",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            AutoHighlightDismissalRow {
                book_id: r.get("book_id")?,
                anchor: r.get("anchor")?,
                dismissed: r.get::<_, i64>("dismissed")? != 0,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, dismissal) = row?;
        state.auto_highlight_dismissals.insert(id, dismissal);
    }
    drop(stmt);

    // Pregloss verdicts are library-wide reader decisions, like dismissals.
    let mut stmt = conn.prepare(
        "SELECT lemma, sense, known, source, difficulty, updated_at, updated_by_device
         FROM pregloss_feedback",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(PreglossFeedbackRow {
            lemma: r.get("lemma")?,
            sense: r.get("sense")?,
            known: r.get::<_, i64>("known")? != 0,
            source: r.get("source")?,
            difficulty: r.get("difficulty")?,
            updated_at: r.get("updated_at")?,
            updated_by_device: r.get("updated_by_device")?,
        })
    })?;
    for row in rows {
        let row = row?;
        state.pregloss_feedback.insert(
            crate::sync::events::pregloss_feedback_id(&row.lemma, &row.sense),
            row,
        );
    }
    drop(stmt);

    // Synced summaries. Device-local chunks/index state are intentionally not
    // enumerated here; see docs/impls/archive/1-grounded-book-chat-overview.md D2.
    let mut stmt = conn.prepare(
        "SELECT id, book_id, scope, section_index, section_title, content, language, model,
                source_sha256, created_at, updated_at, user_edited, updated_by_device FROM book_summaries",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            BookSummaryRow {
                book_id: r.get("book_id")?,
                scope: r.get("scope")?,
                section_index: r.get("section_index")?,
                section_title: r.get("section_title")?,
                content: r.get("content")?,
                language: r.get("language")?,
                model: r.get("model")?,
                source_sha256: r.get("source_sha256")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                user_edited: r.get::<_, i64>("user_edited")? != 0,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, summary) = row?;
        state.book_summaries.insert(id, summary);
    }
    drop(stmt);

    // collections
    let mut stmt = conn.prepare(
        "SELECT id, name, sort_order, created_at, updated_at, updated_by_device FROM collections",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            CollectionRow {
                name: r.get("name")?,
                sort_order: r.get("sort_order")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, c) = row?;
        state.collections.insert(id, c);
    }
    drop(stmt);

    // collection_books — composite key
    let mut stmt = conn.prepare(
        "SELECT collection_id, book_id, created_at, updated_at, updated_by_device
         FROM collection_books",
    )?;
    let rows = stmt.query_map([], |r| {
        let col: String = r.get("collection_id")?;
        let book: String = r.get("book_id")?;
        Ok((
            format!("{col}:{book}"),
            CollectionBookRow {
                collection_id: col,
                book_id: book,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (key, cb) = row?;
        state.collection_books.insert(key, cb);
    }
    drop(stmt);

    // chats
    let mut stmt = conn.prepare(
        "SELECT id, book_id, title, model, pinned, metadata,
                created_at, updated_at, updated_by_device FROM chats",
    )?;
    let rows = stmt.query_map([], |r| {
        let pinned: i64 = r.get("pinned")?;
        Ok((
            r.get::<_, String>("id")?,
            ChatRow {
                book_id: r.get("book_id")?,
                title: r.get("title")?,
                model: r.get("model")?,
                pinned: pinned != 0,
                metadata: r.get("metadata")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, c) = row?;
        state.chats.insert(id, c);
    }
    drop(stmt);

    // chat_messages
    let mut stmt = conn.prepare(
        "SELECT id, chat_id, role, content, context, metadata, created_at, updated_at, updated_by_device
         FROM chat_messages",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            ChatMessageRow {
                chat_id: r.get("chat_id")?,
                role: r.get("role")?,
                content: r.get("content")?,
                context: r.get("context")?,
                metadata: r.get("metadata")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, m) = row?;
        state.chat_messages.insert(id, m);
    }
    drop(stmt);

    // custom_fonts. Captured from the live table rather than replayed history,
    // so a device whose fonts predate sync publishes them on its first snapshot
    // without any backfill of synthetic events.
    let mut stmt = conn.prepare(
        "SELECT id, family_name, file_name, format, file_size, created_at, updated_at, updated_by_device
         FROM custom_fonts",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("id")?,
            CustomFontRow {
                family_name: r.get("family_name")?,
                file_name: r.get("file_name")?,
                format: r.get("format")?,
                file_size: r.get("file_size")?,
                created_at: r.get("created_at")?,
                updated_at: r.get("updated_at")?,
                updated_by_device: r.get("updated_by_device")?,
            },
        ))
    })?;
    for row in rows {
        let (id, font) = row?;
        // Never write a row a peer would refuse (`validate_custom_font`).
        if validation::validate_custom_font(&id, &font.file_name).is_err() {
            continue;
        }
        state.custom_fonts.insert(id, font);
    }
    drop(stmt);

    // settings / book_settings -- the whitelisted keys only. Everything else in
    // these tables is a per-screen preference that stays on this device.
    //
    // The filter is `is_syncable_setting`, not a key list spelled out in SQL: a
    // second copy of the whitelist here would silently disagree with the writer
    // and the reader the first time the list grows, and a row missing from the
    // snapshot is invisible rather than loud.
    let mut stmt =
        conn.prepare("SELECT key, value, updated_at, updated_by_device FROM settings")?;
    let rows = stmt.query_map([], |r| {
        Ok(SettingRow {
            book_id: None,
            key: r.get("key")?,
            value: r.get("value")?,
            updated_at: r.get("updated_at")?,
            updated_by_device: r.get("updated_by_device")?,
        })
    })?;
    for row in rows {
        let row = row?;
        if !crate::sync::events::is_syncable_setting(false, &row.key) {
            continue;
        }
        state.settings.insert(row.key.clone(), row);
    }
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT book_id, key, value, updated_at, updated_by_device
         FROM book_settings",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(SettingRow {
            book_id: Some(r.get::<_, String>("book_id")?),
            key: r.get("key")?,
            value: r.get("value")?,
            updated_at: r.get("updated_at")?,
            updated_by_device: r.get("updated_by_device")?,
        })
    })?;
    for row in rows {
        let row = row?;
        if !crate::sync::events::is_syncable_setting(true, &row.key) {
            continue;
        }
        let key = format!("{}:{}", row.book_id.as_deref().unwrap_or_default(), row.key);
        state.book_settings.insert(key, row);
    }
    drop(stmt);

    // _tombstones
    let mut stmt = conn.prepare("SELECT entity, id, ts FROM _tombstones")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>("entity")?,
            TombstoneRow {
                id: r.get("id")?,
                ts: r.get("ts")?,
            },
        ))
    })?;
    for row in rows {
        let (entity, t) = row?;
        state.tombstones.entry(entity).or_default().push(t);
    }

    Ok(state)
}
