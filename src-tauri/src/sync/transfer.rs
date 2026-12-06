//! Export to / import from another device: the manual bridge between sync
//! groups that cannot see each other (iCloud on Apple devices, a WebDAV
//! drive on Windows and Android), and between devices with sync off.
//!
//! **An export is a snapshot.** The file (`*.lantern`, a zip) holds
//! `manifest.json`, `snapshot.json` — a [`Snapshot`] of the whole synced
//! state, built by the same `dump_state` compaction uses — and the files the
//! rows point at: covers, imported fonts and, unless the user unticks it, the
//! books.
//!
//! **An import is one more device.** The snapshot is applied with
//! [`Snapshot::apply_peer`] (last writer wins, tombstones), so it merges and
//! never replaces. The peer it is applied as is not the exporting device but
//! an id derived from (this device, exporting device):
//!
//! - With sync on, the snapshot is also written to
//!   `<shared>/logs/<derived>.snapshot.json`. Every other device in the group
//!   reads it as an ordinary peer, so one import reaches the whole group.
//!   The derived id keeps the engine's one-writer-per-file rule: this device
//!   is the only writer of that file, and it can never overwrite a real
//!   device's snapshot or move a real device's watermark.
//! - The file stays in the folder. Only a newer import from the same source
//!   replaces it; turning sync off or resetting the library removes the
//!   files this device wrote ([`remove_owned_imports`]). Deleting it earlier
//!   would strand a group member that had not read it yet: the importer's
//!   later compacted snapshot carries the rows, but under an id at or below
//!   that member's watermark, so it would skip them for good.
//!
//! Package 12 of the Android plan; the evidence is in
//! `sync/snapshot/import_probe.rs` and `包0-导入.md`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ulid::Ulid;

use super::compat::{self, Decision, Requirement};
use super::remote::transfer::AlsoOwned;
use super::snapshot::{
    self, Snapshot, SnapshotState, MAX_SNAPSHOT_BYTES, MIN_SUPPORTED_SNAPSHOT_SCHEMA_VERSION,
    SNAPSHOT_SCHEMA_VERSION,
};
use super::{covers, peers, validation};
use crate::db::Db;
use crate::error::{AppError, AppResult};

/// Extension of an export file.
pub const FILE_EXTENSION: &str = "lantern";
/// `manifest.format` of every export file.
pub const FORMAT: &str = "lantern-transfer";
const MANIFEST: &str = "manifest.json";
const SNAPSHOT: &str = "snapshot.json";
/// Largest `manifest.json` this build reads.
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
/// Most entries an export file may hold. A library of a few thousand books
/// with covers and assets stays far below it.
const MAX_ENTRIES: usize = 100_000;
/// Most bytes the book, cover and font entries may unpack to, all together.
const MAX_UNPACKED_BYTES: u64 = 32 * 1024 * 1024 * 1024;
/// Local (never synced) record of the import snapshots this device wrote.
const IMPORTS_FILE: &str = "transfer-imports.json";

/// What the confirm dialog shows before anything is read in full.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferManifest {
    pub format: String,
    /// Lowest snapshot reader that understands this export completely
    /// (`sync::compat`).
    pub v: u32,
    /// Below this a reader must refuse the file.
    pub min_reader: u32,
    /// Snapshot reader version of the build that wrote the file.
    pub writer_v: u32,
    pub app_version: String,
    pub device: String,
    pub device_name: String,
    pub platform: String,
    pub exported_at: i64,
    pub snapshot_id: String,
    pub includes_books: bool,
    pub counts: TransferCounts,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransferCounts {
    pub books: u64,
    pub highlights: u64,
    pub notes: u64,
    pub vocab_words: u64,
    pub chats: u64,
    pub collections: u64,
    /// Book files carried in the export (0 when books were left out).
    #[serde(default)]
    pub book_files: u64,
}

fn counts(state: &SnapshotState) -> TransferCounts {
    TransferCounts {
        books: state.books.len() as u64,
        highlights: state.highlights.len() as u64,
        notes: state.notes.len() as u64,
        vocab_words: state.vocab_words.len() as u64,
        chats: state.chats.len() as u64,
        collections: state.collections.len() as u64,
        book_files: 0,
    }
}

/// The peer id an import from `source` is applied (and, with sync on,
/// published) under on `importer`. Deterministic, so a newer export from the
/// same source replaces the earlier one; distinct per importer, so two
/// members of one group never write the same file.
pub fn import_peer_id(importer: &str, source: &str) -> String {
    let digest = Sha256::digest(format!("lantern-import\0{importer}\0{source}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string()
}

fn same_device(a: &str, b: &str) -> bool {
    match (uuid::Uuid::parse_str(a), uuid::Uuid::parse_str(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

// ---------------------------------------------------------------------------
// Export.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default)]
pub struct ExportOptions {
    pub include_books: bool,
}

/// Who is exporting. Kept apart from the database so tests can name devices.
#[derive(Debug, Clone)]
pub struct Source<'a> {
    pub device: &'a str,
    pub device_name: &'a str,
    pub platform: &'a str,
    pub app_version: &'a str,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub bytes: u64,
    pub counts: TransferCounts,
    /// Files a row points at that were not on this device (books not
    /// downloaded yet, for example). The rows still travel.
    pub missing_files: u64,
}

/// Write an export of `db` to `dest`. The file appears only when complete
/// (written next to `dest`, then renamed).
pub fn export(
    db: &Db,
    data_dir: &Path,
    source: &Source<'_>,
    dest: &Path,
    options: ExportOptions,
) -> AppResult<ExportReport> {
    let state = {
        let conn = db.reader();
        snapshot::dump_state(&conn)?
    };
    let covers = cover_blobs(db)?;
    let requirement = compat::snapshot_requirement(&state);
    // The header carries the same requirement as the manifest (G1: a
    // snapshot's `v` is what a reader needs, not who wrote it).
    let snap = Snapshot {
        v: requirement.v,
        device: source.device.to_string(),
        id: Ulid::new().to_string(),
        generated_at: chrono::Utc::now().timestamp_millis(),
        truncated_before: None,
        min_reader: None,
        writer_v: None,
        sections: Default::default(),
        state,
    };
    let snapshot_bytes = match snap.encode_capped(MAX_SNAPSHOT_BYTES)? {
        Ok(bytes) => bytes,
        Err(len) => {
            return Err(AppError::Other(format!(
                "TRANSFER_EXPORT_TOO_LARGE:{len}:{MAX_SNAPSHOT_BYTES}"
            )))
        }
    };

    let mut files: BTreeSet<String> = BTreeSet::new();
    for (id, font) in &snap.state.custom_fonts {
        let _ = id;
        let path = format!("imported-fonts/{}", font.file_name);
        if validation::validate_font_path(&path).is_ok() {
            files.insert(path);
        }
    }
    if options.include_books {
        for book in snap.state.books.values() {
            files.insert(book.file_path.clone());
            if let Some(source) = &book.source_file_path {
                files.insert(source.clone());
            }
        }
        for asset in snap.state.book_assets.values() {
            files.insert(asset.relative_path.clone());
        }
    }

    let mut manifest = TransferManifest {
        format: FORMAT.to_string(),
        v: requirement.v,
        min_reader: requirement.min_reader,
        writer_v: compat::READER_SNAPSHOT_VERSION,
        app_version: source.app_version.to_string(),
        device: source.device.to_string(),
        device_name: source.device_name.to_string(),
        platform: source.platform.to_string(),
        exported_at: snap.generated_at,
        snapshot_id: snap.id.clone(),
        includes_books: options.include_books,
        counts: counts(&snap.state),
    };

    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let temporary = tempfile::NamedTempFile::new_in(&parent)?;
    let mut missing_files = 0u64;
    {
        let mut zip = zip::ZipWriter::new(temporary.as_file());
        let deflated = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);

        zip.start_file(SNAPSHOT, deflated.large_file(true))
            .map_err(zip_error)?;
        zip.write_all(&snapshot_bytes)?;
        drop(snapshot_bytes);

        for (path, bytes) in &covers {
            zip.start_file(path.as_str(), stored).map_err(zip_error)?;
            zip.write_all(bytes)?;
        }

        let mut book_files = 0u64;
        for path in &files {
            if validation::validate_book_file_path(path).is_err()
                && validation::validate_font_path(path).is_err()
            {
                continue;
            }
            let on_disk = data_dir.join(path);
            let mut file = match fs::File::open(&on_disk) {
                Ok(file) => file,
                Err(_) => {
                    missing_files += 1;
                    continue;
                }
            };
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            zip.start_file(path.as_str(), stored.large_file(size > u32::MAX as u64))
                .map_err(zip_error)?;
            std::io::copy(&mut file, &mut zip)?;
            if !path.starts_with("imported-fonts/") {
                book_files += 1;
            }
        }
        manifest.counts.book_files = book_files;

        // Last, so it can carry what was actually written. Readers look it up
        // by name, not position.
        zip.start_file(MANIFEST, deflated).map_err(zip_error)?;
        zip.write_all(&serde_json::to_vec_pretty(&manifest).map_err(json_error)?)?;
        zip.finish().map_err(zip_error)?;
    }
    temporary.as_file().sync_all()?;
    temporary.persist(dest).map_err(|e| AppError::Io(e.error))?;
    let bytes = fs::metadata(dest)?.len();
    Ok(ExportReport {
        bytes,
        counts: manifest.counts,
        missing_files,
    })
}

/// Cover bytes live in `books.cover_data`, not in the snapshot rows. They go
/// into the export as files under the row's `cover_path`, which is what a
/// receiving device's cover ingest looks for.
fn cover_blobs(db: &Db) -> AppResult<Vec<(String, Vec<u8>)>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, cover_path, cover_data FROM books
         WHERE cover_data IS NOT NULL AND LENGTH(cover_data) > 0",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Vec<u8>>(2)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, cover_path, bytes) = row?;
        let path = cover_path.unwrap_or_else(|| format!("covers/{id}.img"));
        if path == "none" || !covers::matches(&id, &path, &bytes) {
            continue;
        }
        out.push((path, bytes));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Import.
// ---------------------------------------------------------------------------

/// The receiving device.
#[derive(Clone)]
pub struct Target<'a> {
    pub db: &'a Db,
    /// Where `books/`, `covers/` and `imported-fonts/` live: the sync folder
    /// when sync is on, the local data folder otherwise.
    pub data_dir: &'a Path,
    /// Local app data (holds the record of imports this device wrote).
    pub local_dir: &'a Path,
    pub device: &'a str,
    /// The sync folder, when sync is on.
    pub shared_dir: Option<&'a Path>,
}

/// Why an import is refused. The confirm dialog shows it instead of the
/// merge button.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ImportBlock {
    /// Written by a newer Lantern: update this device first.
    NewerVersion,
    /// Written by a Lantern too old for this build: update that device.
    OlderVersion,
    /// Exported by this device.
    OwnExport,
    /// The exporting device is in this device's sync group already.
    SameSyncGroup,
    /// Not newer than what was already imported from that device.
    NotNewer,
    /// This device's data and the file together would exceed the size a
    /// snapshot may have, so no device in the group could compact again.
    MergedTooLarge,
}

impl ImportBlock {
    fn code(self) -> &'static str {
        match self {
            Self::NewerVersion => "NEWER_VERSION",
            Self::OlderVersion => "OLDER_VERSION",
            Self::OwnExport => "OWN_EXPORT",
            Self::SameSyncGroup => "SAME_SYNC_GROUP",
            Self::NotNewer => "NOT_NEWER",
            Self::MergedTooLarge => "MERGED_TOO_LARGE",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    /// Version, source device and export time. Its counts are not shown:
    /// `counts` below is taken from the snapshot itself.
    pub manifest: TransferManifest,
    pub block: Option<ImportBlock>,
    /// What the file holds, counted from its snapshot. `None` when the file
    /// was refused before its snapshot was read (a newer Lantern).
    pub counts: Option<TransferCounts>,
    /// New books this device deleted: its delete outranks them, so they will
    /// not appear after the merge.
    pub deleted_here: u64,
    /// Books in the file that this device already has under another id
    /// (same `source_sha256`). They will show twice after the merge.
    pub duplicate_books: u64,
    /// Books in the file this device does not have and never deleted.
    pub new_books: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub counts: TransferCounts,
    pub files_copied: u64,
    /// True when the import was also published to the sync folder.
    pub shared: bool,
}

/// An opened export file, every entry name already checked.
struct Archive {
    zip: zip::ZipArchive<fs::File>,
    manifest: TransferManifest,
    /// Entry name → index, for the blob entries only.
    blobs: HashMap<String, usize>,
}

fn invalid(reason: &str) -> AppError {
    AppError::Other(format!("TRANSFER_FILE_INVALID:{reason}"))
}

fn zip_error(e: zip::result::ZipError) -> AppError {
    AppError::Other(format!("TRANSFER_ZIP:{e}"))
}

fn json_error(e: serde_json::Error) -> AppError {
    AppError::Other(format!("TRANSFER_JSON:{e}"))
}

fn open_archive(file: &Path) -> AppResult<Archive> {
    let handle = fs::File::open(file)?;
    let mut zip = zip::ZipArchive::new(handle).map_err(|_| invalid("not_a_zip"))?;
    let mut blobs = HashMap::new();
    let mut manifest_index = None;
    let mut seen = HashSet::new();
    let mut unpacked = 0u64;
    if zip.len() > MAX_ENTRIES {
        return Err(invalid("too_many_entries"));
    }
    for index in 0..zip.len() {
        let entry = zip.by_index_raw(index).map_err(zip_error)?;
        unpacked = unpacked.saturating_add(entry.size());
        if unpacked > MAX_UNPACKED_BYTES {
            return Err(invalid("too_large"));
        }
        let name = entry.name().map_err(zip_error)?.to_string();
        if entry.is_dir() {
            continue;
        }
        // Every name is checked against the sync path rules before anything
        // is read: no `..`, no absolute paths, no backslashes, only the
        // folders a sync folder has, with the extensions they allow.
        if entry.enclosed_name().is_none() || !seen.insert(name.clone()) {
            return Err(invalid("entry_path"));
        }
        if name == MANIFEST {
            manifest_index = Some(index);
        } else if name == SNAPSHOT {
        } else if validation::validate_book_file_path(&name).is_ok()
            || (name != "covers/none" && validation::validate_cover_path(&name).is_ok())
            || validation::validate_font_path(&name).is_ok()
        {
            blobs.insert(name, index);
        } else {
            return Err(invalid("entry_path"));
        }
    }
    let manifest_index = manifest_index.ok_or_else(|| invalid("no_manifest"))?;
    let manifest_bytes = read_entry(&mut zip, manifest_index, MAX_MANIFEST_BYTES)?;
    let manifest: TransferManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| invalid("manifest"))?;
    if manifest.format != FORMAT || validation::validate_peer_device(&manifest.device).is_err() {
        return Err(invalid("manifest"));
    }
    Ok(Archive {
        zip,
        manifest,
        blobs,
    })
}

fn read_entry(
    zip: &mut zip::ZipArchive<fs::File>,
    index: usize,
    max_bytes: u64,
) -> AppResult<Vec<u8>> {
    let entry = zip.by_index(index).map_err(zip_error)?;
    if entry.size() > max_bytes {
        return Err(invalid("too_large"));
    }
    let mut bytes = Vec::new();
    entry.take(max_bytes + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(invalid("too_large"));
    }
    Ok(bytes)
}

fn read_snapshot(archive: &mut Archive) -> AppResult<Snapshot> {
    let index = archive
        .zip
        .index_for_name(SNAPSHOT)
        .ok_or_else(|| invalid("no_snapshot"))?;
    let too_large = || AppError::Other(format!("TRANSFER_IMPORT_TOO_LARGE:{MAX_SNAPSHOT_BYTES}"));
    let entry = archive.zip.by_index(index).map_err(zip_error)?;
    if entry.size() > MAX_SNAPSHOT_BYTES {
        return Err(too_large());
    }
    // Parsed as it is unpacked, so the up to 64 MB of JSON is never held
    // beside the rows it becomes.
    let mut reader = CountingReader {
        inner: entry.take(MAX_SNAPSHOT_BYTES + 1),
        read: 0,
    };
    let parsed: Result<Snapshot, _> =
        serde_json::from_reader(std::io::BufReader::with_capacity(1 << 16, &mut reader));
    if reader.read > MAX_SNAPSHOT_BYTES {
        return Err(too_large());
    }
    let snap = parsed.map_err(|_| invalid("snapshot"))?;
    if !same_device(&snap.device, &archive.manifest.device)
        || snap.id != archive.manifest.snapshot_id
    {
        return Err(invalid("snapshot_mismatch"));
    }
    Ok(snap)
}

struct CountingReader<R> {
    inner: R,
    read: u64,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read += n as u64;
        Ok(n)
    }
}

/// The version check, from the manifest alone, so a file from a newer
/// Lantern is refused before its snapshot is parsed.
///
/// An import must be understood completely: `Skip` counts as `Stop`. Skipping
/// is for sync, which re-reads a peer after an upgrade; an import is a
/// one-off, and with sync off there is nothing left to re-read later.
fn version_block(manifest: &TransferManifest) -> Option<ImportBlock> {
    let requirement = Requirement::from_wire(manifest.v, Some(manifest.min_reader));
    match compat::decide_snapshot(requirement) {
        Decision::Stop | Decision::Skip => Some(ImportBlock::NewerVersion),
        Decision::Apply => {
            if manifest.writer_v < MIN_SUPPORTED_SNAPSHOT_SCHEMA_VERSION {
                Some(ImportBlock::OlderVersion)
            } else {
                None
            }
        }
    }
}

fn last_imported_id(target: &Target<'_>, peer: &str) -> AppResult<Option<String>> {
    let recorded = read_imports(target.local_dir)
        .into_iter()
        .find(|record| record.peer == peer)
        .map(|record| record.snapshot_id);
    let watermark: Option<String> = {
        let conn = target.db.reader();
        conn.query_row(
            "SELECT last_snapshot_id FROM _replay_state WHERE peer_device = ?1",
            params![peer],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
    };
    let on_disk = target
        .shared_dir
        .and_then(|shared| published_import_id(shared, peer));
    Ok([recorded, watermark, on_disk].into_iter().flatten().max())
}

/// The id in the header of the import file in the sync folder, if one is
/// there and readable.
fn published_import_id(shared: &Path, peer: &str) -> Option<String> {
    let bytes = fs::read(import_snapshot_path(shared, peer)).ok()?;
    snapshot_header_id(&bytes)
}

fn block_for(target: &Target<'_>, manifest: &TransferManifest) -> AppResult<Option<ImportBlock>> {
    if let Some(block) = version_block(manifest) {
        return Ok(Some(block));
    }
    if same_device(&manifest.device, target.device) {
        return Ok(Some(ImportBlock::OwnExport));
    }
    if let Some(shared) = target.shared_dir {
        if peers::is_active_peer(shared, &manifest.device) {
            return Ok(Some(ImportBlock::SameSyncGroup));
        }
    }
    let peer = import_peer_id(target.device, &manifest.device);
    if last_imported_id(target, &peer)?
        .is_some_and(|last| last.as_str() >= manifest.snapshot_id.as_str())
    {
        return Ok(Some(ImportBlock::NotNewer));
    }
    Ok(None)
}

/// Read a file far enough to fill the confirm dialog. Changes nothing.
pub fn inspect(target: &Target<'_>, file: &Path) -> AppResult<ImportPreview> {
    let mut archive = open_archive(file)?;
    let mut block = block_for(target, &archive.manifest)?;
    if block == Some(ImportBlock::NewerVersion) {
        return Ok(ImportPreview {
            manifest: archive.manifest,
            block,
            counts: None,
            deleted_here: 0,
            duplicate_books: 0,
            new_books: 0,
        });
    }
    let snap = read_snapshot(&mut archive)?;
    let overlap = book_overlap(target.db, &snap.state)?;
    let mut counts = counts(&snap.state);
    counts.book_files = book_files_in(&archive);
    if block.is_none() && merged_snapshot_bytes(target, snap)? > merged_cap() {
        block = Some(ImportBlock::MergedTooLarge);
    }
    Ok(ImportPreview {
        manifest: archive.manifest,
        block,
        counts: Some(counts),
        deleted_here: overlap.deleted_here,
        duplicate_books: overlap.duplicates,
        new_books: overlap.new,
    })
}

fn book_files_in(archive: &Archive) -> u64 {
    archive
        .blobs
        .keys()
        .filter(|name| name.starts_with("books/") || name.starts_with("sources/"))
        .count() as u64
}

/// What this device's snapshot would weigh with the file merged in, for the
/// confirm dialog. Every device compacts from its whole local state, so if
/// the merge does not fit in one snapshot, nobody in the group can compact
/// afterwards and they all stop uploading (#217). Measured, not guessed: the
/// file is merged into a copy of this device's database and the result
/// counted, the way compaction would write it. `import` measures again on
/// the real merge, inside its transaction.
pub(super) fn merged_snapshot_bytes(target: &Target<'_>, mut snap: Snapshot) -> AppResult<u64> {
    // A copy of this device's synced tables, not a replay of its state.
    // This device's own rows are not on trial here: replaying them through
    // `apply_peer` would hold them to the checks a peer's file gets, and an
    // old library with one row from before a check existed would then fail
    // every import as if the file were damaged. Only the tables a snapshot
    // is made of are copied (no cover images, no AI caches or vectors, which
    // can weigh hundreds of MB), into a scratch file next to the database.
    // A copy left by a forced quit is swept at the next start
    // (`sweep_leftover_estimates`).
    let scratch = tempfile::Builder::new()
        .prefix(ESTIMATE_PREFIX)
        .tempdir_in(target.local_dir)?;
    let mut conn = rusqlite::Connection::open(scratch.path().join("estimate.db"))?;
    crate::db::register_unicode_lower(&conn)?;
    Db::run_migrations_on_scratch(&conn)?;
    conn.execute_batch("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;")?;
    let source = target
        .db
        .reader()
        .path()
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| AppError::Other("transfer: the library has no file to copy".into()))?;
    copy_synced_tables(&mut conn, &source).map_err(|e| {
        log::warn!(
            "transfer: could not copy this device's synced tables to measure the merge: {e}"
        );
        e
    })?;

    // Only the incoming file is checked, as the real import checks it.
    let peer = import_peer_id(target.device, &snap.device);
    snap.device = peer.clone();
    {
        let tx = conn.transaction()?;
        snap.apply_peer(&tx, &peer)?;
        tx.commit()?;
    }
    // The file's rows are in the copy now; let them go before the merged
    // state is built, so the two are never held at once.
    drop(snap);
    merged_bytes(&conn, target.device)
}

/// Name prefix of the merge-estimate scratch folders in the local data folder.
const ESTIMATE_PREFIX: &str = ".transfer-estimate-";

/// The tables a snapshot is built from (`snapshot::dump_state`) or that
/// `apply_peer` consults when it merges one: what the merge estimate copies.
/// `books.cover_data` is left out (covers travel as files, not in snapshots).
/// A table missing here makes the estimate low, never the import wrong: the
/// import measures the real merge again inside its transaction.
pub(super) const ESTIMATE_TABLES: &[&str] = &[
    "books",
    "book_field_clocks",
    "book_assets",
    "book_asset_local_state",
    "highlights",
    "vocab_words",
    "vocab_review_log",
    "notes",
    "word_mark_rules",
    "word_mark_exceptions",
    "lookup_occurrence_marks",
    "auto_highlight_dismissals",
    "pregloss_feedback",
    "book_summaries",
    "collections",
    "collection_books",
    "chats",
    "chat_messages",
    "custom_fonts",
    "settings",
    "book_settings",
    "_tombstones",
    "_replay_state",
];

/// Copy [`ESTIMATE_TABLES`] from the database at `source` into the freshly
/// migrated scratch `conn`, in one read transaction (a consistent cut, as
/// `VACUUM INTO` would give). Triggers are set aside while the rows go in, so
/// they arrive exactly as stored (an insert trigger would otherwise add field
/// clocks or rewrite `confirmed_at`), then put back for the merge.
fn copy_synced_tables(conn: &mut rusqlite::Connection, source: &str) -> AppResult<()> {
    let triggers: Vec<(String, String)> = conn
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (name, _) in &triggers {
        conn.execute_batch(&format!("DROP TRIGGER \"{}\";", name.replace('"', "\"\"")))?;
    }
    conn.execute("ATTACH DATABASE ?1 AS src", params![source])?;
    let copied = (|| -> AppResult<()> {
        let tx = conn.transaction()?;
        for table in ESTIMATE_TABLES {
            let cols: Vec<String> = tx
                .prepare("SELECT name FROM main.pragma_table_info(?1)")?
                .query_map(params![table], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            if cols.is_empty() {
                return Err(AppError::Other(format!(
                    "transfer: no table {table} to copy"
                )));
            }
            let target = cols
                .iter()
                .map(|c| format!("\"{c}\""))
                .collect::<Vec<_>>()
                .join(", ");
            let picked = cols
                .iter()
                .map(|c| {
                    if *table == "books" && c == "cover_data" {
                        "NULL".to_string()
                    } else {
                        format!("\"{c}\"")
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            // Migrations seed some rows (default settings); the copy holds
            // exactly what this device holds.
            tx.execute_batch(&format!(
                "DELETE FROM main.\"{table}\";
                 INSERT INTO main.\"{table}\" ({target}) SELECT {picked} FROM src.\"{table}\";"
            ))?;
        }
        tx.commit()?;
        Ok(())
    })();
    conn.execute_batch("DETACH DATABASE src;")?;
    copied?;
    for (_, sql) in &triggers {
        conn.execute_batch(sql)?;
    }
    Ok(())
}

/// Remove merge-estimate scratch folders a forced quit left in `local_dir`.
/// Called once at start, before anything can be measuring. Never fails the
/// start: a folder that will not go is logged and tried again next time.
pub fn sweep_leftover_estimates(local_dir: &Path) {
    let Ok(entries) = fs::read_dir(local_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(ESTIMATE_PREFIX) {
            continue;
        }
        let path = entry.path();
        let removed = if path.is_dir() {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        if let Err(e) = removed {
            log::warn!(
                "transfer: could not remove a leftover merge estimate {}: {e}",
                path.display()
            );
        }
    }
}

/// The most a merge may weigh: what one snapshot may hold.
fn merged_cap() -> u64 {
    #[cfg(test)]
    if let Some(cap) = tests::fail_point::merged_cap() {
        return cap;
    }
    MAX_SNAPSHOT_BYTES
}

/// The size of the snapshot this database would compact into.
fn merged_bytes(conn: &rusqlite::Connection, device: &str) -> AppResult<u64> {
    let merged = Snapshot {
        v: SNAPSHOT_SCHEMA_VERSION,
        device: device.to_string(),
        id: Ulid::new().to_string(),
        generated_at: chrono::Utc::now().timestamp_millis(),
        truncated_before: None,
        min_reader: None,
        writer_v: None,
        sections: Default::default(),
        state: snapshot::dump_state(conn)?,
    };
    // Counted as it is written, not built: the same bytes `encode_capped`
    // would make, without holding up to 64 MB of them.
    let mut counter = ByteCounter(0);
    serde_json::to_writer(&mut counter, &merged.stamped())
        .map_err(|e| AppError::Other(format!("snapshot serialize: {e}")))?;
    Ok(counter.0)
}

struct ByteCounter(u64);

impl std::io::Write for ByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len() as u64;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct BookOverlap {
    new: u64,
    duplicates: u64,
    deleted_here: u64,
}

fn book_overlap(db: &Db, state: &SnapshotState) -> AppResult<BookOverlap> {
    let conn = db.reader();
    let mut local: HashMap<String, Option<String>> = HashMap::new();
    let mut statement = conn.prepare("SELECT id, source_sha256 FROM books")?;
    for row in statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?)))? {
        let (id, sha) = row?;
        local.insert(id, sha);
    }
    let mut statement = conn.prepare("SELECT id FROM _tombstones WHERE entity = ?1")?;
    let deleted: HashSet<String> = statement
        .query_map(params![super::merge::entity::BOOK], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<Result<_, _>>()?;
    let local_hashes: HashSet<&str> = local.values().flatten().map(String::as_str).collect();
    let mut out = BookOverlap {
        new: 0,
        duplicates: 0,
        deleted_here: 0,
    };
    for (id, book) in &state.books {
        if local.contains_key(id) {
            continue;
        }
        if deleted.contains(id) {
            out.deleted_here += 1;
            continue;
        }
        out.new += 1;
        if book
            .source_sha256
            .as_deref()
            .is_some_and(|sha| local_hashes.contains(sha))
        {
            out.duplicates += 1;
        }
    }
    Ok(out)
}

/// Merge a file into this device (and, with sync on, its whole group).
pub fn import(target: &Target<'_>, file: &Path) -> AppResult<ImportReport> {
    let mut archive = open_archive(file)?;
    if let Some(block) = block_for(target, &archive.manifest)? {
        return Err(blocked(block));
    }
    let mut snap = read_snapshot(&mut archive)?;
    let peer = import_peer_id(target.device, &snap.device);
    let source = snap.device.clone();
    let mut counts = counts(&snap.state);
    counts.book_files = book_files_in(&archive);

    // Files first: a row that lands before its file is what sync already
    // copes with (it shows the book as not downloaded); a file without a
    // row is harmless. Only files the rows point at are taken, and nothing
    // already on this device is overwritten, so on a failure below every
    // file this import put down can be taken away again.
    let referenced = referenced_files(&snap.state);
    let mut copied: Vec<PathBuf> = Vec::new();
    let names: Vec<(String, usize)> = archive
        .blobs
        .iter()
        .map(|(name, index)| (name.clone(), *index))
        .collect();
    let copy_result = (|| -> AppResult<()> {
        for (name, index) in names {
            let Some(owner) = referenced.get(&name) else {
                continue;
            };
            let dest = target.data_dir.join(&name);
            // An evicted file is still there, in iCloud: writing at its path
            // would leave iCloud holding two copies.
            if crate::icloud::exists_or_placeholder(&dest) {
                continue;
            }
            if copy_blob(&mut archive.zip, index, &name, owner.as_deref(), &dest)? {
                copied.push(dest);
            }
        }
        Ok(())
    })();
    let remove_copied = |copied: &[PathBuf]| {
        for path in copied {
            if let Err(e) = fs::remove_file(path) {
                log::warn!("transfer: could not remove {}: {e}", path.display());
            }
        }
    };
    if let Err(e) = copy_result {
        remove_copied(&copied);
        return Err(e);
    }

    // Only the header names the derived peer. Rows keep the clocks and
    // devices they were written with, so last-writer-wins resolves the same
    // way on every device.
    snap.device = peer.clone();

    // The record comes first, so a published file is always one this device
    // knows it owns (uploaded as its own, removed when it leaves sync). Then
    // the merge and the file go together: the file is written inside the
    // transaction, which commits after it.
    //
    // A failure before the file is out leaves nothing: the merge rolls
    // back, the record is put back and the copied files are removed. A
    // failure after it (the commit itself) keeps the new record and the
    // files: the snapshot is already where the group reads it, and this
    // device's own next sync pass merges it like any peer's, since the
    // watermark that would have skipped it rolled back with the transaction.
    let previous = read_imports(target.local_dir);
    record_import(
        target.local_dir,
        ImportRecord {
            peer: peer.clone(),
            source,
            source_name: archive.manifest.device_name.clone(),
            snapshot_id: snap.id.clone(),
            imported_at: chrono::Utc::now().timestamp_millis(),
        },
    )?;
    let merged = (|| -> AppResult<()> {
        let mut conn = target
            .db
            .conn
            .lock()
            .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
        let tx = conn.transaction()?;
        snap.apply_peer(&tx, &peer)?;
        // The size check again, on the real merge: the estimate in the
        // dialog was made on a copy, and this device may have changed
        // since. Holding the write lock for it (about half a second near
        // the cap) is the price of measuring exactly what will commit.
        if merged_bytes(&tx, target.device)? > merged_cap() {
            return Err(blocked(ImportBlock::MergedTooLarge));
        }
        // Up to 64 MB written to the sync folder with the write lock held:
        // other writes on this device (reading position, highlights) wait
        // the few seconds it takes. One-off, and the price of the file and
        // the merge landing together.
        if let Some(shared) = target.shared_dir {
            let path = import_snapshot_path(shared, &peer);
            fs::create_dir_all(path.parent().unwrap_or(shared))?;
            // The header also names this device, so that a device relaying
            // between iCloud and a drive carries the file the way this one
            // syncs.
            snap.write_import_atomic(&path, target.device)?;
        }
        #[cfg(test)]
        tests::fail_point::before_commit()?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = merged {
        // Asked of the folder, not of the step that failed: a write can
        // fail after its rename landed.
        let published = target
            .shared_dir
            .and_then(|shared| published_import_id(shared, &peer))
            .is_some_and(|id| id == snap.id);
        if published {
            log::warn!(
                "transfer: the import file is out but the merge did not commit ({e}); \
                 keeping its record, the next sync pass merges it"
            );
        } else {
            if let Err(restore) = write_imports(target.local_dir, &previous) {
                log::warn!("transfer: could not restore the import record: {restore}");
            }
            remove_copied(&copied);
        }
        return Err(e);
    }
    drop(snap);
    covers::ingest(target.data_dir, target.db);

    Ok(ImportReport {
        counts,
        files_copied: copied.len() as u64,
        shared: target.shared_dir.is_some(),
    })
}

fn blocked(block: ImportBlock) -> AppError {
    AppError::Other(format!("TRANSFER_IMPORT_BLOCKED:{}", block.code()))
}

/// Blob path → the book id that owns it, for covers (whose name carries a
/// hash of the bytes checked against that book). `None` for other files.
fn referenced_files(state: &SnapshotState) -> HashMap<String, Option<String>> {
    let mut out = HashMap::new();
    for (id, book) in &state.books {
        out.insert(book.file_path.clone(), None);
        if let Some(source) = &book.source_file_path {
            out.insert(source.clone(), None);
        }
        let cover = book
            .cover_path
            .clone()
            .unwrap_or_else(|| format!("covers/{id}.img"));
        out.insert(cover, Some(id.clone()));
    }
    for asset in state.book_assets.values() {
        out.insert(asset.relative_path.clone(), None);
    }
    for font in state.custom_fonts.values() {
        out.insert(format!("imported-fonts/{}", font.file_name), None);
    }
    out
}

/// Copy one entry to `dest` through a temporary file. Covers and fonts are
/// content-addressed and checked before they land; a mismatch is dropped.
fn copy_blob(
    zip: &mut zip::ZipArchive<fs::File>,
    index: usize,
    name: &str,
    cover_book: Option<&str>,
    dest: &Path,
) -> AppResult<bool> {
    let parent = dest
        .parent()
        .ok_or_else(|| AppError::Other("SYNC_BLOB_PATH_INVALID".into()))?;
    fs::create_dir_all(parent)?;
    let mut entry = zip.by_index(index).map_err(zip_error)?;
    let declared = entry.size();
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 128 * 1024];
    let mut written = 0u64;
    loop {
        let read = entry.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        written += read as u64;
        if written > declared {
            return Err(invalid("entry_size"));
        }
        hasher.update(&buffer[..read]);
        temporary.write_all(&buffer[..read])?;
    }
    let hash = format!("{:x}", hasher.finalize());
    if let Some(book) = cover_book {
        let bytes = fs::read(temporary.path())?;
        if !covers::matches(book, name, &bytes) {
            return Ok(false);
        }
    } else if let Some(file) = name.strip_prefix("imported-fonts/") {
        if file.rsplit_once('.').map(|(stem, _)| stem) != Some(hash.as_str()) {
            return Ok(false);
        }
    }
    temporary.as_file().sync_all()?;
    temporary.persist(dest).map_err(|e| AppError::Io(e.error))?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// Files this device owns in the sync folder.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct ImportRecord {
    peer: String,
    source: String,
    source_name: String,
    snapshot_id: String,
    imported_at: i64,
}

fn imports_path(local_dir: &Path) -> PathBuf {
    local_dir.join(IMPORTS_FILE)
}

fn read_imports(local_dir: &Path) -> Vec<ImportRecord> {
    fs::read(imports_path(local_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_imports(local_dir: &Path, records: &[ImportRecord]) -> AppResult<()> {
    let path = imports_path(local_dir);
    if records.is_empty() {
        return match fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        };
    }
    fs::create_dir_all(local_dir)?;
    let mut temporary = tempfile::NamedTempFile::new_in(local_dir)?;
    temporary.write_all(&serde_json::to_vec_pretty(records).map_err(json_error)?)?;
    temporary
        .persist(&path)
        .map_err(|e| AppError::Io(e.error))?;
    Ok(())
}

fn record_import(local_dir: &Path, record: ImportRecord) -> AppResult<()> {
    let mut records = read_imports(local_dir);
    records.retain(|r| r.peer != record.peer);
    records.push(record);
    write_imports(local_dir, &records)
}

fn import_snapshot_path(shared_dir: &Path, peer: &str) -> PathBuf {
    shared_dir
        .join("logs")
        .join(format!("{peer}.snapshot.json"))
}

/// Peer ids of the import snapshots this device has written, telling an
/// unreadable record (a sharing violation mid-rename on Windows, a scanner
/// holding the file, a damaged file) apart from no record at all.
fn try_owned_import_peers(local_dir: &Path) -> std::io::Result<Vec<String>> {
    let bytes = match fs::read(imports_path(local_dir)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let records: Vec<ImportRecord> = serde_json::from_slice(&bytes)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    Ok(records.into_iter().map(|r| r.peer).collect())
}

/// The cloud-drive transfer's claim on this device's import snapshots
/// (`TransferConfig::also_owned`): an import is published as
/// `logs/<derived id>.snapshot.json`, written only by this device, so it goes
/// up like this device's own files. The record is read on every check, so an
/// import made while the transfer runs counts at once. While the record
/// cannot be read, the last list read stands, and no other device's snapshot
/// that exists here is downloaded over: treating this device's import as
/// another device's file would download the drive's older import over a newer
/// one that has not gone up yet, and that import would then never reach the
/// group. Other devices' logs keep coming down meanwhile.
pub fn imports_owned_by(local_dir: &Path) -> AlsoOwned {
    struct Claim {
        /// The last list read.
        peers: Vec<String>,
        /// Whether the latest read worked. Until one does, nothing says
        /// which snapshots here are this device's.
        readable: bool,
    }
    let local_dir = local_dir.to_path_buf();
    let read = move |claim: &mut Claim| match try_owned_import_peers(&local_dir) {
        Ok(peers) => {
            if !claim.readable {
                log::info!("transfer: import record readable");
            }
            claim.peers = peers;
            claim.readable = true;
        }
        Err(e) => {
            // Once per change of state, not on every file of every pass.
            if claim.readable {
                log::warn!("transfer: import record unreadable, keeping the last one read: {e}");
            }
            claim.readable = false;
        }
    };
    let claim = Arc::new(Mutex::new(Claim {
        peers: Vec::new(),
        readable: true,
    }));
    read(&mut claim.lock().unwrap_or_else(|e| e.into_inner()));
    let read = Arc::new(read);
    let (owns_claim, owns_read) = (claim.clone(), read.clone());
    let owns = move |id: &uuid::Uuid| {
        let mut claim = owns_claim.lock().unwrap_or_else(|e| e.into_inner());
        owns_read(&mut claim);
        let id = id.to_string();
        claim
            .peers
            .iter()
            .any(|peer| peer.eq_ignore_ascii_case(&id))
    };
    // While the record cannot be read, a snapshot here may be this device's
    // own newer import that is in no list read so far (unreadable since the
    // transfer started, or imported since the last good read).
    let uncertain = move || {
        let mut claim = claim.lock().unwrap_or_else(|e| e.into_inner());
        read(&mut claim);
        !claim.readable
    };
    AlsoOwned(Arc::new(owns), Some(Arc::new(uncertain)))
}

/// Peer ids of the import snapshots this device has written.
pub fn owned_import_peers(local_dir: &Path) -> Vec<String> {
    read_imports(local_dir)
        .into_iter()
        .map(|r| r.peer)
        .collect()
}

/// Every file in the sync folder this device is the only writer of: its own
/// log, snapshot and manifest, and the import snapshots it published. A
/// transport that uploads "this device's files" (the WebDAV mover) uploads
/// exactly these; everything else in the folder it only downloads.
// Wired into the WebDAV mover's `also_owned` check by package 2.
#[allow(dead_code)]
pub fn owned_sync_files(local_dir: &Path, shared_dir: &Path, device: &str) -> Vec<PathBuf> {
    let logs = shared_dir.join("logs");
    let mut out = vec![
        logs.join(format!("{device}.jsonl")),
        logs.join(format!("{device}.snapshot.json")),
        peers::manifest_path(shared_dir, device),
    ];
    out.extend(
        owned_import_peers(local_dir)
            .iter()
            .map(|peer| import_snapshot_path(shared_dir, peer)),
    );
    out
}

/// Copy the import snapshots this device published from one sync folder to
/// another, when it switches between iCloud and the cloud drive. The records
/// stay, so in the new folder the files are this device's again and reach
/// the devices there; the copies in the old folder stay too, for a device
/// there that has not read them yet. A copy already in the new folder is
/// replaced only by a newer import. Each file on its own: one that cannot be
/// read or written is logged and the others are still carried (it stays in
/// the old channel, and in the database here). Returns how many were copied.
pub fn carry_imports(local_dir: &Path, from: &Path, to: &Path) -> usize {
    let mut carried = 0;
    for peer in owned_import_peers(local_dir) {
        if validation::validate_peer_device(&peer).is_err() {
            continue;
        }
        let bytes = match fs::read(import_snapshot_path(from, &peer)) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                log::warn!("transfer: could not read an imported export to carry it: {e}");
                continue;
            }
        };
        let Some(id) = snapshot_header_id(&bytes) else {
            continue;
        };
        if published_import_id(to, &peer).is_some_and(|there| there >= id) {
            continue;
        }
        match crate::platform::icloud::replace_coordinated(&import_snapshot_path(to, &peer), &bytes)
        {
            Ok(()) => carried += 1,
            Err(e) => log::warn!("transfer: could not carry an imported export: {e}"),
        }
    }
    carried
}

fn snapshot_header_id(bytes: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Header {
        id: String,
    }
    serde_json::from_slice::<Header>(bytes).ok().map(|h| h.id)
}

/// Remove the import snapshots this device published, and forget them.
/// Called when this device leaves sync (sync turned off, library reset):
/// the files are this device's, and nobody else would ever clean them up.
/// Files other devices wrote are not touched. Returns how many were removed.
pub fn remove_owned_imports(local_dir: &Path, shared_dir: Option<&Path>) -> AppResult<usize> {
    let mut removed = 0;
    if let Some(shared) = shared_dir {
        for peer in owned_import_peers(local_dir) {
            if validation::validate_peer_device(&peer).is_err() {
                continue;
            }
            match fs::remove_file(import_snapshot_path(shared, &peer)) {
                Ok(()) => removed += 1,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
    write_imports(local_dir, &[])?;
    Ok(removed)
}

#[cfg(test)]
mod tests;
