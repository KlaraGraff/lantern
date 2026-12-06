use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use read_fonts::types::NameId;
use read_fonts::{FontRef, TableProvider};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::events::{CustomFontPayload, EventBody};
use crate::sync::writer::SyncWriter;

const MAX_FONT_BYTES: u64 = 64 * 1024 * 1024;
const ALLOWED_EXTENSIONS: &[&str] = &["ttf", "otf", "woff", "woff2"];

#[derive(Debug, Clone, Serialize)]
pub struct CustomFont {
    pub id: String,
    pub family_name: String,
    pub format: String,
    pub file_size: i64,
    pub file_path: String,
    pub created_at: i64,
    /// Whether the bytes are on this device's disk yet. With sync, a catalog
    /// row can arrive well before its file does; that is a normal transient
    /// state, not an error. The UI keeps such a font selectable and simply
    /// withholds its `@font-face` rule until this flips true.
    pub file_available: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct MarkerVisualStyle {
    color: String,
    opacity: f64,
    background: bool,
    underline: bool,
    bold: bool,
    font: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct MarkerStyleConfig {
    version: i64,
    #[serde(
        rename = "markMatchingWords",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    mark_matching_words: Option<bool>,
    #[serde(
        rename = "wordMatchScope",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    word_match_scope: Option<String>,
    manual: MarkerVisualStyle,
    #[serde(rename = "automaticFollowsManual")]
    automatic_follows_manual: bool,
    automatic: MarkerVisualStyle,
    #[serde(
        rename = "layoutAffectingMarkers",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    layout_affecting_markers: Option<bool>,
}

/// Imported fonts live under the *active* data directory, which is the shared
/// iCloud folder when sync is enabled. That is what makes them replicate: the
/// bytes ride the same plain-file path as `books/` and `covers/` rather than
/// the event log, whose 256 KiB line cap a font would blow straight past.
///
/// This deliberately does not call `resolve_app_data_dir()`. That helper
/// derives paths from `HOME`/`XDG_DATA_HOME` and lands in the wrong place on
/// iOS — see F-003 in docs/roadmap/archive/mobile-ios.md. `Db.data_dir` comes from
/// Tauri's own `app.path().app_data_dir()`.
fn font_dir(db: &Db) -> AppResult<PathBuf> {
    Ok(db.data_dir()?.join("imported-fonts"))
}

pub(crate) fn font_relative_path(file_name: &str) -> String {
    format!("imported-fonts/{file_name}")
}

fn validate_source(path: &Path) -> AppResult<(String, u64)> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|value| ALLOWED_EXTENSIONS.contains(&value.as_str()))
        .ok_or_else(|| AppError::Other("CUSTOM_FONT_FORMAT_UNSUPPORTED".to_string()))?;
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_FONT_BYTES {
        return Err(AppError::Other("CUSTOM_FONT_FILE_INVALID".to_string()));
    }
    Ok((extension, metadata.len()))
}

fn decode_font(bytes: &[u8], extension: &str) -> AppResult<Vec<u8>> {
    let decoded = match extension {
        "ttf" | "otf" => bytes.to_vec(),
        "woff" => wuff::decompress_woff1(bytes)
            .map_err(|_| AppError::Other("CUSTOM_FONT_FILE_INVALID".to_string()))?,
        "woff2" => wuff::decompress_woff2(bytes)
            .map_err(|_| AppError::Other("CUSTOM_FONT_FILE_INVALID".to_string()))?,
        _ => {
            return Err(AppError::Other(
                "CUSTOM_FONT_FORMAT_UNSUPPORTED".to_string(),
            ))
        }
    };
    if !is_font(&decoded) {
        return Err(AppError::Other("CUSTOM_FONT_FILE_INVALID".to_string()));
    }
    Ok(decoded)
}

/// The first face of a font file (or collection) with the three tables every
/// font needs to be laid out at all.
fn is_font(bytes: &[u8]) -> bool {
    FontRef::from_index(bytes, 0)
        .is_ok_and(|font| font.head().is_ok() && font.hhea().is_ok() && font.maxp().is_ok())
}

fn family_name_from_font(bytes: &[u8], fallback: &str) -> String {
    if let Ok(names) = FontRef::from_index(bytes, 0).and_then(|font| font.name()) {
        for name_id in [NameId::TYPOGRAPHIC_FAMILY_NAME, NameId::FAMILY_NAME] {
            // Records in table order, Unicode ones only (the Mac platform's
            // legacy encodings are skipped): for most fonts the English name
            // comes first, a Chinese-only font gives its Chinese name.
            if let Some(value) = names
                .name_record()
                .iter()
                .filter(|record| record.name_id() == name_id && record.is_unicode())
                .filter_map(|record| record.string(names.string_data()).ok())
                .map(|name| name.to_string())
                // A record that is not valid UTF-16 decodes with U+FFFD; the
                // next one is tried, as ttf-parser did.
                .find(|value| !value.trim().is_empty() && !value.contains('\u{FFFD}'))
            {
                return value.trim().chars().take(200).collect();
            }
        }
    }
    fallback.trim().chars().take(200).collect()
}

fn row_to_font(row: &rusqlite::Row<'_>, font_dir: &Path) -> rusqlite::Result<CustomFont> {
    let file_name: String = row.get("file_name")?;
    let path = font_dir.join(file_name);
    Ok(CustomFont {
        id: row.get("id")?,
        family_name: row.get("family_name")?,
        file_available: path.is_file(),
        file_path: path.to_string_lossy().into_owned(),
        format: row.get("format")?,
        file_size: row.get("file_size")?,
        created_at: row.get("created_at")?,
    })
}

pub(crate) fn read_custom_fonts(db: &Db) -> AppResult<Vec<CustomFont>> {
    let font_dir = font_dir(db)?;
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, family_name, file_name, format, file_size, created_at
         FROM custom_fonts ORDER BY family_name COLLATE NOCASE, created_at",
    )?;
    let fonts = statement
        .query_map([], |row| row_to_font(row, &font_dir))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(fonts)
}

fn import_path(path: &Path, db: &Db, sync: &SyncWriter) -> AppResult<CustomFont> {
    let (format, file_size) = validate_source(path)?;
    let bytes = fs::read(path)?;
    if bytes.len() as u64 != file_size {
        return Err(AppError::Other("CUSTOM_FONT_FILE_CHANGED".to_string()));
    }
    let decoded = decode_font(&bytes, &format)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let id = format!("custom-{hash}");
    let file_name = format!("{hash}.{format}");
    let fallback = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Imported font");
    let family_name = family_name_from_font(&decoded, fallback);
    if family_name.is_empty() {
        return Err(AppError::Other("CUSTOM_FONT_NAME_INVALID".to_string()));
    }

    let font_dir = font_dir(db)?;
    fs::create_dir_all(&font_dir)?;
    // Route the destination through the blob validator rather than joining
    // directly, so the content-addressed name is checked by the same rule that
    // guards a name arriving from a peer.
    let destination = db.resolve_path(&font_relative_path(&file_name))?;
    if !destination.exists() {
        // The staging file is a `NamedTempFile` rather than a hand-named
        // `.tmp`: a write failure here returns through `?`, and the manual
        // cleanup that path needs is exactly the one easiest to forget. The
        // guard removes it on every exit that is not `persist`.
        let mut staging = tempfile::Builder::new()
            .prefix(&format!(".{file_name}."))
            .suffix(".tmp")
            .tempfile_in(&font_dir)?;
        staging.write_all(&bytes)?;
        // Rename before fsync would leave a correctly-named, possibly empty
        // file behind a power loss. Fonts are content-addressed, so a truncated
        // one would be served under a hash it does not match.
        staging.as_file().sync_all()?;
        if let Err(error) = staging.persist(&destination) {
            // A racing import that already landed the same content-addressed
            // file is not a failure — the bytes are identical by construction.
            if !destination.exists() {
                return Err(error.error.into());
            }
        }
    }

    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, created_at, events| {
        tx.execute(
            "INSERT INTO custom_fonts
             (id, family_name, file_name, format, file_size, created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
            params![
                id,
                family_name,
                file_name,
                format,
                file_size as i64,
                created_at,
                created_at,
                device
            ],
        )?;
        // Re-importing a font that was deleted elsewhere is legitimate: the id
        // is a hash of the bytes, so it is the only id this file can ever have.
        // Clear the tombstone or replay would undo the import on the next tick.
        tx.execute(
            "DELETE FROM _tombstones WHERE entity = 'custom_font' AND id = ?1",
            params![id],
        )?;
        events.push(EventBody::CustomFontUpsert(CustomFontPayload {
            id: id.clone(),
            family_name: family_name.clone(),
            file_name: file_name.clone(),
            format: format.clone(),
            file_size: file_size as i64,
            created_at,
        }));
        Ok(())
    })?;

    let conn = db.reader();
    conn.query_row(
        "SELECT id, family_name, file_name, format, file_size, created_at
         FROM custom_fonts WHERE id = ?1",
        params![id],
        |row| row_to_font(row, &font_dir),
    )
    .map_err(Into::into)
}

#[tauri::command]
pub async fn import_custom_fonts(
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<Vec<CustomFont>> {
    let selected = app
        .dialog()
        .file()
        .add_filter("Font files", ALLOWED_EXTENSIONS)
        .blocking_pick_files()
        .unwrap_or_default();
    let paths = selected
        .into_iter()
        .map(|path| {
            path.into_path()
                .map_err(|_| AppError::Other("CUSTOM_FONT_PATH_INVALID".to_string()))
        })
        .collect::<AppResult<Vec<_>>>()?;
    let (imported, failure) = import_paths(&paths, &db, &sync);
    if !imported.is_empty() {
        let fonts = read_custom_fonts(&db)?;
        let _ = app.emit("custom-fonts-changed", fonts);
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(imported),
    }
}

/// Import every picked file, carrying on past one that fails. Stopping at
/// the first bad file used to skip the good files after it, and the ones
/// before it were already stored but never announced, so the list did not
/// show them until settings was reopened. Returns what was imported and
/// the first failure, if any, which the command still reports.
fn import_paths(
    paths: &[PathBuf],
    db: &Db,
    sync: &SyncWriter,
) -> (Vec<CustomFont>, Option<AppError>) {
    let mut imported = Vec::new();
    let mut failure = None;
    for path in paths {
        match import_path(path, db, sync) {
            Ok(font) => imported.push(font),
            Err(error) => {
                log::warn!("custom font import failed for {}: {error}", path.display());
                failure.get_or_insert(error);
            }
        }
    }
    (imported, failure)
}

#[tauri::command]
pub fn list_custom_fonts(db: State<'_, Db>) -> AppResult<Vec<CustomFont>> {
    read_custom_fonts(&db)
}

/// Un-select `font_id` from the marker style config, leaving the marker to
/// inherit. Shared with sync merge so a delete arriving from a peer performs
/// exactly the same downgrade a local delete does.
pub(crate) fn clear_marker_style_font(tx: &Transaction, font_id: &str) -> AppResult<()> {
    let marker_config = tx
        .query_row(
            "SELECT value FROM settings WHERE key = 'marker_style_config'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(serialized) = marker_config else {
        return Ok(());
    };
    let Ok(mut config) = serde_json::from_str::<MarkerStyleConfig>(&serialized) else {
        return Ok(());
    };
    let mut changed = false;
    if config.manual.font == font_id {
        config.manual.font = "inherit".to_string();
        changed = true;
    }
    if config.automatic.font == font_id {
        config.automatic.font = "inherit".to_string();
        changed = true;
    }
    if changed {
        let serialized =
            serde_json::to_string(&config).map_err(|error| AppError::Other(error.to_string()))?;
        tx.execute(
            "UPDATE settings SET value = ?1 WHERE key = 'marker_style_config'",
            params![serialized],
        )?;
    }
    Ok(())
}

#[tauri::command]
pub fn delete_custom_font(
    id: String,
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    if !id.starts_with("custom-") || id.len() != 71 {
        return Err(AppError::Other("CUSTOM_FONT_ID_INVALID".to_string()));
    }
    let font_dir = font_dir(&db)?;
    let file_name = {
        let conn = db.reader();
        conn.query_row(
            "SELECT file_name FROM custom_fonts WHERE id = ?1",
            params![id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    };
    let Some(file_name) = file_name else {
        return Ok(());
    };
    let path = font_dir.join(&file_name);
    let staged_path = if path.is_file() {
        let staged = font_dir.join(format!(
            ".delete-{}-{}.tmp",
            file_name,
            uuid::Uuid::new_v4()
        ));
        fs::rename(&path, &staged)?;
        Some(staged)
    } else {
        None
    };

    let device = sync.self_device().to_string();
    let db_result = sync.with_tx_now(&db, |tx, now, events| {
        tx.execute("DELETE FROM custom_fonts WHERE id = ?1", params![id])?;
        tx.execute(
            "UPDATE settings SET value = 'system', updated_at = ?2, updated_by_device = ?3
             WHERE key = 'font_family' AND value = ?1",
            params![id, now, device],
        )?;
        tx.execute(
            "UPDATE book_settings SET value = 'system', updated_at = ?2, updated_by_device = ?3
             WHERE key = 'font' AND value = ?1",
            params![id, now, device],
        )?;
        clear_marker_style_font(tx, &id)?;
        crate::sync::merge::insert_tombstone(
            tx,
            crate::sync::merge::entity::CUSTOM_FONT,
            &id,
            now,
        )?;
        events.push(EventBody::CustomFontDelete { id: id.clone() });
        Ok(())
    });
    if let Err(error) = db_result {
        if let Some(staged) = staged_path.as_ref() {
            if let Err(restore_error) = fs::rename(staged, &path) {
                return Err(AppError::Other(format!(
                    "CUSTOM_FONT_DELETE_ROLLBACK_FAILED:{error};{restore_error}"
                )));
            }
        }
        return Err(error);
    }
    if let Some(staged) = staged_path {
        if let Err(error) = fs::remove_file(staged) {
            log::warn!("could not remove staged custom font after database commit: {error}");
        }
    }
    let fonts = read_custom_fonts(&db)?;
    let _ = app.emit("custom-fonts-changed", fonts);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_font_extension() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("font.exe");
        fs::write(&path, b"not a font").unwrap();
        assert!(matches!(
            validate_source(&path),
            Err(AppError::Other(code)) if code == "CUSTOM_FONT_FORMAT_UNSUPPORTED"
        ));
    }

    #[test]
    fn rejects_renamed_non_font_file() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("not-a-font.ttf");
        fs::write(&path, b"this is not an sfnt font").unwrap();
        let (format, _) = validate_source(&path).unwrap();
        let bytes = fs::read(path).unwrap();
        assert!(matches!(
            decode_font(&bytes, &format),
            Err(AppError::Other(code)) if code == "CUSTOM_FONT_FILE_INVALID"
        ));
    }

    #[test]
    fn deleting_a_font_keeps_the_layout_affecting_marker_choice() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let stored = r##"{"version":2,"wordMatchScope":"book","manual":{"color":"#E9B949","opacity":34,"background":true,"underline":false,"bold":false,"font":"custom-doomed"},"automaticFollowsManual":false,"automatic":{"color":"#C0BA96","opacity":16,"background":true,"underline":true,"bold":false,"font":"inherit"},"layoutAffectingMarkers":true}"##;
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('marker_style_config', ?1)",
                params![stored],
            )
            .unwrap();
        }
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            clear_marker_style_font(&tx, "custom-doomed").unwrap();
            tx.commit().unwrap();
        }
        let value: String = db
            .reader()
            .query_row(
                "SELECT value FROM settings WHERE key = 'marker_style_config'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&value).unwrap();
        assert_eq!(parsed["manual"]["font"], "inherit");
        assert_eq!(
            parsed["layoutAffectingMarkers"], true,
            "deleting a font must not reset the marker layout opt-in: {value}"
        );
    }

    #[test]
    fn one_bad_file_does_not_stop_the_rest_of_a_font_import() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = SyncWriter::new("dev-A".to_string());
        let good = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../public/foliate-js/vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf");
        let bad = dir.path().join("broken.ttf");
        fs::write(&bad, b"this is not an sfnt font").unwrap();

        let (imported, failure) = import_paths(&[bad, good], &db, &sync);

        assert!(matches!(
            failure,
            Some(AppError::Other(code)) if code == "CUSTOM_FONT_FILE_INVALID"
        ));
        assert_eq!(
            imported.len(),
            1,
            "the good font after the bad one is imported"
        );
        assert_eq!(read_custom_fonts(&db).unwrap().len(), 1);
    }

    /// A `name` record: name id, platform, encoding, language, stored bytes.
    type NameRecord = (NameId, u16, u16, u16, Vec<u8>);

    const EN_US: u16 = 0x0409;
    const ZH_CN: u16 = 0x0804;

    /// A record on the Windows platform in UTF-16, how most fonts name
    /// themselves.
    fn windows(id: NameId, language: u16, text: &str) -> NameRecord {
        let bytes = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
        (id, 3, 1, language, bytes)
    }

    /// The smallest font `decode_font` accepts: `head`, `hhea` and `maxp`,
    /// zeroed but for their versions, and a `name` table holding `names`.
    fn font_with_names(names: &[NameRecord]) -> Vec<u8> {
        let mut head = vec![0_u8; 54];
        head[0..2].copy_from_slice(&1_u16.to_be_bytes());
        head[12..16].copy_from_slice(&0x5F0F_3CF5_u32.to_be_bytes());
        head[18..20].copy_from_slice(&1000_u16.to_be_bytes());
        let mut hhea = vec![0_u8; 36];
        hhea[0..2].copy_from_slice(&1_u16.to_be_bytes());
        let maxp = vec![0, 0, 0x50, 0, 0, 1];
        let count = names.len() as u16;
        let mut name = [0, count, 6 + 12 * count]
            .iter()
            .flat_map(|field| field.to_be_bytes())
            .collect::<Vec<u8>>();
        let mut strings = Vec::new();
        for (id, platform, encoding, language, bytes) in names {
            let record = [
                *platform,
                *encoding,
                *language,
                id.to_u16(),
                bytes.len() as u16,
                strings.len() as u16,
            ];
            name.extend(record.iter().flat_map(|field| field.to_be_bytes()));
            strings.extend_from_slice(bytes);
        }
        name.extend(strings);

        let tables = [
            (b"head", head),
            (b"hhea", hhea),
            (b"maxp", maxp),
            (b"name", name),
        ];
        // sfnt version, 4 tables, and the binary-search fields for 4.
        let mut font = vec![0, 1, 0, 0, 0, 4, 0, 64, 0, 2, 0, 0];
        let mut data = Vec::new();
        for (tag, table) in &tables {
            let offset = (12 + 16 * tables.len() + data.len()) as u32;
            font.extend_from_slice(*tag);
            font.extend_from_slice(&0_u32.to_be_bytes());
            font.extend_from_slice(&offset.to_be_bytes());
            font.extend_from_slice(&(table.len() as u32).to_be_bytes());
            data.extend_from_slice(table);
            data.resize(data.len().next_multiple_of(4), 0);
        }
        font.extend(data);
        font
    }

    fn family_name(names: &[NameRecord]) -> String {
        let font = decode_font(&font_with_names(names), "ttf").expect("a valid font");
        family_name_from_font(&font, "file-name")
    }

    #[test]
    fn reads_the_family_name_of_an_english_font() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../public/foliate-js/vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf");
        let font = decode_font(&fs::read(path).unwrap(), "ttf").unwrap();
        assert_eq!(family_name_from_font(&font, "file-name"), "Liberation Sans");
    }

    #[test]
    fn reads_the_family_name_of_a_chinese_font() {
        let name = windows(NameId::FAMILY_NAME, ZH_CN, "霞鹜文楷");
        assert_eq!(family_name(&[name]), "霞鹜文楷");
    }

    #[test]
    fn a_font_named_in_english_and_chinese_is_listed_by_its_english_name() {
        let names = [
            windows(NameId::FAMILY_NAME, EN_US, "LXGW WenKai"),
            windows(NameId::FAMILY_NAME, ZH_CN, "霞鹜文楷"),
        ];
        assert_eq!(family_name(&names), "LXGW WenKai");
    }

    #[test]
    fn the_typographic_family_name_wins_over_the_family_name() {
        let names = [
            windows(NameId::FAMILY_NAME, EN_US, "Source Serif 4 Light"),
            windows(NameId::TYPOGRAPHIC_FAMILY_NAME, EN_US, "Source Serif 4"),
        ];
        assert_eq!(family_name(&names), "Source Serif 4");
    }

    #[test]
    fn names_in_mac_encodings_or_broken_utf16_are_skipped() {
        let gb2312 = vec![0xCF, 0xBC, 0xF0, 0xCD, 0xCE, 0xC4, 0xBF, 0xAC];
        let mut lone_surrogate = windows(NameId::FAMILY_NAME, EN_US, "");
        lone_surrogate.4 = vec![0xD8, 0x00, 0x00, 0x41];
        let names = [
            // Mac platform: Mac Roman, then 霞鹜文楷 in GB2312.
            (NameId::FAMILY_NAME, 1, 0, 0, b"Mac Name".to_vec()),
            (NameId::FAMILY_NAME, 1, 25, 33, gb2312),
            lone_surrogate,
            windows(NameId::FAMILY_NAME, ZH_CN, "霞鹜文楷"),
        ];
        assert_eq!(family_name(&names), "霞鹜文楷");
    }

    #[test]
    fn a_font_without_a_name_falls_back_to_the_file_name() {
        assert_eq!(family_name(&[]), "file-name");
    }

    #[test]
    fn rejects_a_font_missing_a_table_every_font_needs() {
        let mut bytes = font_with_names(&[]);
        let at = bytes.windows(4).position(|tag| tag == b"maxp").unwrap();
        bytes[at..at + 4].copy_from_slice(b"maxq");
        assert!(matches!(
            decode_font(&bytes, "ttf"),
            Err(AppError::Other(code)) if code == "CUSTOM_FONT_FILE_INVALID"
        ));
    }

    #[test]
    fn rejects_truncated_woff_headers() {
        let mut bytes = vec![0_u8; 44];
        let length = bytes.len() as u32;
        bytes[0..4].copy_from_slice(b"wOFF");
        bytes[8..12].copy_from_slice(&length.to_be_bytes());
        bytes[12..14].copy_from_slice(&1_u16.to_be_bytes());
        bytes[16..20].copy_from_slice(&28_u32.to_be_bytes());
        assert!(matches!(
            decode_font(&bytes, "woff"),
            Err(AppError::Other(code)) if code == "CUSTOM_FONT_FILE_INVALID"
        ));
    }
}
