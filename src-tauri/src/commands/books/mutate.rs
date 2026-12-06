use super::text_prepare::{
    legacy_prepared_document_path, prepared_document_backup_path, prepared_document_path,
    prepared_document_temporary_path,
};
use super::*;

const MAX_CUSTOM_COVER_BYTES: u64 = 10 * 1024 * 1024;

fn validated_cover_bytes(path: &Path) -> AppResult<Vec<u8>> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CUSTOM_COVER_BYTES {
        return Err(AppError::Other("BOOK_COVER_SIZE_INVALID".to_string()));
    }
    let bytes = fs::read(path)?;
    let invalid = || AppError::Other("BOOK_COVER_FORMAT_INVALID".to_string());
    if is_hevc_heif(&bytes) {
        return heic_jpeg(&bytes, COVER_MAX_EDGE).ok_or_else(invalid);
    }
    match image::guess_format(&bytes) {
        Ok(image::ImageFormat::Jpeg) => {
            image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
                .map_err(|_| invalid())?;
            Ok(bytes)
        }
        // Everything else is stored as JPEG too, so every place that shows a
        // cover keeps reading one format, and a TIFF shows in webviews that
        // cannot draw one.
        Ok(
            format @ (image::ImageFormat::Png
            | image::ImageFormat::WebP
            | image::ImageFormat::Gif
            | image::ImageFormat::Bmp
            | image::ImageFormat::Tiff),
        ) => raster_cover_jpeg(&bytes, format).ok_or_else(invalid),
        _ => Err(invalid()),
    }
}

/// A HEIF file whose images are HEVC-coded (what an iPhone writes as `.heic`).
/// AVIF shares the container and the `mif1` brand, so only the HEVC brands count.
pub(crate) fn is_hevc_heif(bytes: &[u8]) -> bool {
    const HEVC_BRANDS: [&[u8]; 8] = [
        b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"hevm", b"hevs",
    ];
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let box_len = (u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize)
        .clamp(16, bytes.len());
    // Major brand at 8..12, minor version at 12..16, compatible brands after.
    std::iter::once(&bytes[8..12])
        .chain(
            bytes[16..box_len]
                .as_chunks::<4>()
                .0
                .iter()
                .map(|brand| &brand[..]),
        )
        .any(|brand| HEVC_BRANDS.contains(&brand))
}

/// Longest edge a converted cover keeps. A 48 MP phone photo would otherwise
/// become a multi-megabyte JPEG that sync carries for a thumbnail.
const COVER_MAX_EDGE: u32 = 2048;

/// Largest edge a picked image may declare before it is decoded at all. A
/// 10 MB PNG or TIFF can still claim a canvas of gigabytes.
const DECODE_MAX_EDGE: u32 = 16_384;

/// PNG, WebP, GIF (its first frame), BMP and TIFF, decoded in pure Rust on
/// every platform, turned the way their EXIF says, and scaled down to
/// `max_edge`. The reader background (`commands::reader_background`) shares it.
pub(crate) fn decode_raster(
    bytes: &[u8],
    format: image::ImageFormat,
    max_edge: u32,
) -> Option<image::DynamicImage> {
    use image::ImageDecoder;

    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(DECODE_MAX_EDGE);
    limits.max_image_height = Some(DECODE_MAX_EDGE);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    if image.width().max(image.height()) > max_edge {
        image = image.thumbnail(max_edge, max_edge);
    }
    Some(image)
}

fn raster_cover_jpeg(bytes: &[u8], format: image::ImageFormat) -> Option<Vec<u8>> {
    let rgba = decode_raster(bytes, format, COVER_MAX_EDGE)?.to_rgba8();
    rgba_over_white_jpeg(rgba.width(), rgba.height(), rgba.as_raw(), 90)
}

/// An imported book's embedded cover, held to the same `COVER_MAX_EDGE` as a
/// picked one. A cover within the limit is kept byte for byte; a larger raster
/// is scaled down and stored as JPEG. Anything the decoders here cannot size
/// (SVG, HEIC, damaged bytes) is kept as it is.
pub(crate) fn limit_imported_cover(bytes: Vec<u8>) -> Vec<u8> {
    let Ok(format) = image::guess_format(&bytes) else {
        return bytes;
    };
    let dimensions =
        image::ImageReader::with_format(std::io::Cursor::new(&bytes), format).into_dimensions();
    match dimensions {
        Ok((width, height)) if width.max(height) > COVER_MAX_EDGE => {
            raster_cover_jpeg(&bytes, format).unwrap_or(bytes)
        }
        _ => bytes,
    }
}

/// JPEG has no transparency, so transparent pixels become the white a cover
/// card is drawn on.
pub(super) fn rgba_over_white_jpeg(
    width: u32,
    height: u32,
    rgba: &[u8],
    quality: u8,
) -> Option<Vec<u8>> {
    let rgb = rgba
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|pixel| {
            let alpha = u16::from(pixel[3]);
            let over_white =
                |channel: u8| ((u16::from(channel) * alpha + 255 * (255 - alpha)) / 255) as u8;
            [
                over_white(pixel[0]),
                over_white(pixel[1]),
                over_white(pixel[2]),
            ]
        })
        .collect();
    let image = image::RgbImage::from_raw(width, height, rgb)?;
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, quality)
        .encode_image(&image)
        .ok()?;
    Some(jpeg)
}

/// A HEIC photo as an upright JPEG no larger than `max_edge`, for a cover or
/// the reader background. Apple platforms decode HEIC in ImageIO, which the
/// OS ships and licenses.
#[cfg(target_vendor = "apple")]
pub(crate) fn heic_jpeg(bytes: &[u8], max_edge: u32) -> Option<Vec<u8>> {
    use objc2_core_foundation::{
        CFBoolean, CFData, CFDictionary, CFMutableData, CFNumber, CFString, CFType,
    };
    use objc2_image_io::{
        kCGImageDestinationLossyCompressionQuality, kCGImageSourceCreateThumbnailFromImageAlways,
        kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize,
        CGImageDestination, CGImageSource,
    };

    let data = CFData::from_bytes(bytes);
    // SAFETY: each dictionary maps ImageIO's own CFString keys to the value
    // type its documentation gives for that key.
    unsafe {
        let source = CGImageSource::with_data(&data, None)?;
        let max_edge = CFNumber::new_i32(max_edge as i32);
        // `WithTransform` applies the photo's orientation, as the other
        // decoder below does.
        let thumbnail_options = CFDictionary::<CFString, CFType>::from_slices(
            &[
                kCGImageSourceCreateThumbnailFromImageAlways,
                kCGImageSourceCreateThumbnailWithTransform,
                kCGImageSourceThumbnailMaxPixelSize,
            ],
            &[
                CFBoolean::new(true).as_ref(),
                CFBoolean::new(true).as_ref(),
                max_edge.as_ref(),
            ],
        );
        let image = source.thumbnail_at_index(0, Some(thumbnail_options.as_opaque()))?;

        let jpeg = CFMutableData::new(None, 0)?;
        let destination = CGImageDestination::with_data(
            &jpeg,
            &CFString::from_static_str("public.jpeg"),
            1,
            None,
        )?;
        let quality = CFNumber::new_f64(0.9);
        let encode_options = CFDictionary::<CFString, CFType>::from_slices(
            &[kCGImageDestinationLossyCompressionQuality],
            &[quality.as_ref()],
        );
        destination.add_image(&image, Some(encode_options.as_opaque()));
        if !destination.finalize() {
            return None;
        }
        Some(CFData::to_vec(&jpeg))
    }
}

/// Elsewhere the decoder ships in the app: Windows can only decode HEIC with
/// a paid Store extension, and Linux has no system decoder at all.
#[cfg(not(target_vendor = "apple"))]
pub(crate) fn heic_jpeg(bytes: &[u8], max_edge: u32) -> Option<Vec<u8>> {
    // The preview decoder never holds the full-size canvas, and it applies
    // the photo's rotation and converts its colour (iPhones tag Display P3)
    // to sRGB.
    let options = heifer::PreviewOptions::new(max_edge, max_edge);
    let decoded = heifer::decode_preview_rgba8(bytes, &options).ok()?;
    rgba_over_white_jpeg(decoded.width, decoded.height, &decoded.data, 90)
}

pub(crate) fn do_delete_book_with_note_policy(
    id: &str,
    preserve_book_notes: bool,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Vec<String>> {
    crate::sync::validation::validate_entity_id(id)?;
    let (file_path, source_file_path, cover_path): (String, Option<String>, Option<String>) = {
        let conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
        conn.query_row(
            "SELECT file_path, source_file_path, cover_path FROM books WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?
    };

    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, now, events| {
        if preserve_book_notes {
            let detached_notes = {
                let mut statement = tx.prepare(
                    "SELECT id, anchor_kind, normalized_word, selected_text, content,
                            content_format, created_at
                     FROM notes WHERE book_id = ?1 AND scope = 'book'",
                )?;
                let notes = statement
                    .query_map(params![id], |row| {
                        // A kept place is a bookmark: a location plus whatever
                        // the reader wrote on it, possibly nothing. Only the
                        // text is worth carrying past the book — the location
                        // points into a book that is about to stop existing —
                        // so a blank one stays with the book (the cascade
                        // below removes it) instead of becoming an empty
                        // detached row, and a written one loses its `position`
                        // anchor (`validate_note_fields` pins that kind to a
                        // live book scope) to become an ordinary unanchored
                        // note, the same shape every other detached note has.
                        let anchor_kind: String = row.get("anchor_kind")?;
                        let content: String = row.get("content")?;
                        let kept_place = anchor_kind == "position";
                        if kept_place && content.trim().is_empty() {
                            return Ok(None);
                        }
                        Ok(Some(NotePayload {
                            id: row.get("id")?,
                            book_id: None,
                            anchor_kind: if kept_place {
                                "selection".to_string()
                            } else {
                                anchor_kind
                            },
                            normalized_word: row.get("normalized_word")?,
                            scope: "detached".to_string(),
                            location: None,
                            selected_text: row.get("selected_text")?,
                            content,
                            content_format: row.get("content_format")?,
                            created_at: row.get("created_at")?,
                        }))
                    })?
                    .collect::<Result<Vec<_>, _>>()?
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>();
                notes
            };
            for note in detached_notes {
                // `anchor_kind` is rewritten from the payload rather than left
                // alone so the row a peer rebuilds from `note` and the row this
                // device keeps cannot disagree.
                tx.execute(
                    "UPDATE notes
                     SET book_id = NULL, anchor_kind = ?4, scope = 'detached', location = NULL,
                         updated_at = ?2, updated_by_device = ?3
                     WHERE id = ?1",
                    params![note.id, now, device, note.anchor_kind],
                )?;
                events.push(EventBody::NoteUpsert(note));
            }
        }
        // Keep the local command path byte-equivalent to replaying the
        // published BookDelete event. In particular, cascade_delete records
        // chat tombstones before removing chats so delayed messages cannot
        // materialize as orphans on this device or in its next snapshot.
        merge::cascade_delete(tx, entity::BOOK, id, now)?;
        merge::insert_tombstone(tx, entity::BOOK, id, now)?;
        events.push(EventBody::BookDelete { id: id.to_string() });
        Ok(())
    })?;

    // A book is the largest thing that can be deleted here — its chunks and
    // FTS index alone run to about a megabyte — so this is the one path where
    // leaving the freed pages in the file is visible to the user. Post-commit
    // because `incremental_vacuum` cannot run inside a transaction. 1000 pages
    // caps one call at 4 MB; deleting a bigger book leaves the rest to the
    // next delete. Best-effort: the book is already gone, and failing to
    // shrink the file is not a reason to report the delete as failed.
    if let Err(error) = db.reclaim_free_pages(1000) {
        log::warn!("db: reclaiming pages after deleting book {id} failed: {error}");
    }

    // The row is already gone, so the blobs are best-effort too. A path that
    // can't be resolved names no file of ours to remove, and must not turn a
    // finished delete into a reported failure — that is how a book whose file
    // went missing would get stuck on the shelf.
    let mut blobs = vec![file_path.clone()];
    blobs.extend(source_file_path.filter(|path| path != &file_path));
    let cover_path = cover_path.unwrap_or_else(|| format!("covers/{id}.img"));
    if cover_path != "none" {
        blobs.push(cover_path);
    }
    for path in &blobs {
        match db.resolve_path(path) {
            Ok(abs) => {
                let _ = fs::remove_file(abs);
            }
            Err(error) => log::warn!("delete book {id}: skipping unresolvable path: {error}"),
        }
    }

    // The library-relative paths of the files removed, for a cloud-drive
    // device to remove from the drive as well.
    Ok(blobs)
}

#[tauri::command]
pub fn delete_book<R: tauri::Runtime>(
    id: String,
    preserve_notes: Option<bool>,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
    local_dir: State<'_, LocalDir>,
    app: tauri::AppHandle<R>,
) -> AppResult<()> {
    let removed =
        do_delete_book_with_note_policy(&id, preserve_notes.unwrap_or(false), &db, &sync)?;
    crate::commands::remote_sync::queue_deleted_blobs(&app, removed);
    let prepared_path = prepared_document_path(&local_dir.0, &id);
    let _ = fs::remove_file(&prepared_path);
    if let Ok(backup_path) = prepared_document_backup_path(&prepared_path) {
        let _ = fs::remove_file(backup_path);
    }
    if let Ok(temporary_path) = prepared_document_temporary_path(&prepared_path) {
        let _ = fs::remove_file(temporary_path);
    }
    let _ = fs::remove_file(legacy_prepared_document_path(&local_dir.0, &id));
    let converted_path = converted_document_path(&local_dir.0, &id);
    let _ = fs::remove_file(&converted_path);
    if let Ok(temporary_path) = convert_prepare::converted_temporary_path(&converted_path) {
        let _ = fs::remove_file(temporary_path);
    }
    thumbs::remove(&local_dir.0, &id);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    crate::commands::library_backup::schedule_auto(&app);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = app;
    Ok(())
}

#[tauri::command(async)]
pub fn update_reading_progress(
    id: String,
    progress: i32,
    cfi: Option<String>,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<bool> {
    do_update_reading_progress(&id, progress, cfi.as_deref(), &db, &sync)
}

/// Updates progress and, when the evidence clears both bars, auto-finishes
/// the book through the exact same event shape a manual finish would produce
/// (see `do_mark_finished`). Returns whether that happened, so the frontend
/// knows to run the same finished-book analysis it would run after a manual
/// mark.
///
/// The §2.2 coverage denominator is computed entirely on the backend now —
/// see `reading_behavior::estimate_total_book_screens` — rather than taken
/// from a frontend-supplied page count. The frontend used to pass
/// `view.renderer?.pages`, foliate's *current-chapter* page count (it is
/// rebuilt on every chapter load), as if it were the whole book's screen
/// total; a book read faithfully through chapter 1 and then dragged to a
/// three-screen "about the author" back-chapter would clear that
/// (chapter-scoped) denominator on the very first drag. Per
/// docs/impls/archive/reading-flow-decisions-2026-08-06.md §2.2, missing or
/// untrustworthy evidence must break toward NOT auto-finishing, never toward
/// marking — see `estimate_total_book_screens`'s own doc comment for exactly
/// which conditions make it return `None`.
pub(crate) fn do_update_reading_progress(
    id: &str,
    progress: i32,
    cfi: Option<&str>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<bool> {
    // Page-turn rate is dominated by this command; gate the event push on
    // the per-book throttle so a reading session doesn't balloon the log.
    // The SQL write always lands so the local UI stays current — only the
    // event publication is coalesced. Semantic transitions like
    // `do_mark_finished` deliberately do NOT consult the throttle.
    let emit = sync.should_emit_progress(id);
    let device = sync.self_device().to_string();
    let should_finish = sync.with_tx_now(db, |tx, ts, events| {
        // Reading a book is what puts it on the "reading" shelf — the user
        // shouldn't have to say so by hand. Read the status BEFORE the UPDATE
        // so we know whether the promotion actually happened and an event is
        // owed. Only `unread` is promoted: a finished book that gets reopened
        // keeps the conclusion its owner drew about it. Also captured here
        // (not just re-derived after the UPDATE) so the auto-finish check
        // below can tell "already finished" from "just became finished by
        // this same call" — an already-finished book must never re-trigger.
        let status_before: Option<String> = tx
            .query_row("SELECT status FROM books WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .ok();
        let was_unread = status_before.as_deref() == Some("unread");
        let was_finished = status_before.as_deref() == Some("finished");
        tx.execute(
            "UPDATE books SET progress = ?1, current_cfi = ?2,
                    status = CASE WHEN status = 'unread' THEN 'reading' ELSE status END,
                    updated_at = ?3, updated_by_device = ?4
             WHERE id = ?5",
            params![progress, cfi, ts, device, id],
        )?;
        crate::sync::book_fields::stamp(tx, id, "progress", ts, &device)?;
        if was_unread {
            // Published unconditionally — the throttle below coalesces noisy
            // page turns, but this transition happens once in a book's life
            // and dropping it would strand peers on `unread` forever.
            events.push(EventBody::BookStatusSet {
                book: id.to_string(),
                status: "reading".into(),
            });
        }

        // Bug 3b: a book the reader just marked "unread" by hand resets
        // `was_unread` here on its very next progress report, but its
        // lifetime `reading_screen_dwells` history (never cleared by the
        // manual reset) can still clear the coverage floor on that same
        // report — silently undoing the reader's own "unread" verdict the
        // moment they reopen the book, and spending an AI summary on it in
        // the process. So a book that was unread a moment ago never
        // auto-finishes on the call that promotes it; the check simply runs
        // again on the next progress report, once the promotion has landed.
        //
        // Decided BEFORE the throttled progress event below is pushed, so a
        // call that both updates progress and clears the auto-finish gate
        // publishes only the promotion (or nothing) here — the finished pair
        // is published separately, after this transaction commits, so it can
        // carry its own later logical timestamps (see below).
        let should_finish = if was_finished
            || was_unread
            || !crate::mastery::auto_finish_progress_reached(progress)
        {
            false
        } else if let Some(total_screens) =
            crate::commands::reading_behavior::estimate_total_book_screens(tx, id)?
        {
            let normal_pace_screens =
                crate::commands::reading_behavior::count_normal_pace_screens(tx, id)?;
            crate::mastery::should_auto_finish(progress, normal_pace_screens, total_screens)
        } else {
            false
        };

        if !should_finish && emit {
            events.push(EventBody::BookProgressSet {
                book: id.to_string(),
                progress,
                cfi: cfi.map(str::to_string),
            });
        }
        Ok(should_finish)
    })?;

    if should_finish {
        do_mark_finished(db, sync, id)?;
    }
    Ok(should_finish)
}

#[tauri::command]
pub fn update_book_pages(id: String, pages: i32, db: State<'_, Db>) -> AppResult<()> {
    // Local-only — `pages` is derived from the book file on this device and
    // not part of the sync contract. Plain DB write, no SyncWriter.
    let conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    conn.execute(
        "UPDATE books SET pages = ?1 WHERE id = ?2",
        params![pages, id],
    )?;
    Ok(())
}

/// The one path to "finished": mutates the row and publishes the same pair
/// of LWW events a manual finish always produced, so a caller can't drift
/// from it by hand-rolling a second version. Used both by the manual
/// `mark_finished` command and by `do_update_reading_progress`'s §2.2
/// auto-finish check.
///
/// The existing two transactions retain distinct logical timestamps. Status
/// and progress now arbitrate against independent field clocks, so either
/// replay order preserves both changes.
fn do_mark_finished(db: &Db, sync: &SyncWriter, id: &str) -> AppResult<()> {
    let device = sync.self_device().to_string();

    sync.with_tx_now(db, |tx, status_ts, events| {
        tx.execute(
            "UPDATE books SET status = 'finished', updated_at = ?1, updated_by_device = ?2 WHERE id = ?3",
            params![status_ts, device, id],
        )?;
        events.push(EventBody::BookStatusSet {
            book: id.to_string(),
            status: "finished".into(),
        });
        Ok(())
    })?;

    sync.with_tx_now(db, |tx, progress_ts, events| {
        // Read the current cfi BEFORE the UPDATE so the synthesized
        // `book.progress.set` carries the resume position the local row
        // keeps. Local SQL doesn't touch `current_cfi` here, so emitting
        // `cfi: None` would silently null the column on every peer while
        // this device still has it — a snapshot-equivalence violation.
        let current_cfi: Option<String> = tx
            .query_row(
                "SELECT current_cfi FROM books WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .ok()
            .flatten();
        tx.execute(
            "UPDATE books SET progress = 100, updated_at = ?1, updated_by_device = ?2 WHERE id = ?3",
            params![progress_ts, device, id],
        )?;
        // Published unconditionally — the throttle is for noisy page-turn
        // updates only, never for semantic transitions.
        events.push(EventBody::BookProgressSet {
            book: id.to_string(),
            progress: 100,
            cfi: current_cfi,
        });
        Ok(())
    })
}

#[tauri::command]
pub fn mark_finished(id: String, db: State<'_, Db>, sync: State<'_, SyncWriter>) -> AppResult<()> {
    do_mark_finished(&db, &sync, &id)
}

pub(crate) fn do_update_book(
    id: &str,
    title: Option<&str>,
    author: Option<&str>,
    genre: Option<&str>,
    status: Option<&str>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Book> {
    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, now, events| {
        if let Some(t) = title {
            tx.execute(
                "UPDATE books SET title = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![t, now, device, id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: id.to_string(),
                field: "title".into(),
                value: serde_json::Value::String(t.to_string()),
            });
        }
        if let Some(a) = author {
            tx.execute(
                "UPDATE books SET author = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![a, now, device, id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: id.to_string(),
                field: "author".into(),
                value: serde_json::Value::String(a.to_string()),
            });
        }
        if let Some(g) = genre {
            tx.execute(
                "UPDATE books SET genre = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![g, now, device, id],
            )?;
            events.push(EventBody::BookMetadataSet {
                book: id.to_string(),
                field: "genre".into(),
                value: serde_json::Value::String(g.to_string()),
            });
        }
        if let Some(s) = status {
            tx.execute(
                "UPDATE books SET status = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
                params![s, now, device, id],
            )?;
            events.push(EventBody::BookStatusSet {
                book: id.to_string(),
                status: s.to_string(),
            });
        }
        Ok(())
    })?;
    query_book(db, id)
}

#[tauri::command]
pub fn update_book_status(
    id: String,
    status: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    do_update_book(&id, None, None, None, Some(&status), &db, &sync)?;
    Ok(())
}

#[tauri::command]
pub fn update_book_metadata(
    id: String,
    title: String,
    author: String,
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    do_update_book(&id, Some(&title), Some(&author), None, None, &db, &sync)?;
    if let Err(error) = app.emit(
        "book-metadata-changed",
        serde_json::json!({ "id": id, "title": title, "author": author }),
    ) {
        log::warn!("failed to notify readers about metadata update: {error}");
    }
    Ok(())
}

/// The picked cover as `update_book_cover` would store it, for the edit
/// dialog's preview: a webview outside Apple's cannot draw a HEIC file itself.
#[tauri::command]
pub fn cover_image_preview(image_path: String) -> AppResult<tauri::ipc::Response> {
    validated_cover_bytes(Path::new(&image_path)).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn update_book_cover(
    id: String,
    image_path: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    do_update_book_cover(&id, &image_path, &db, &sync)
}

/// `update_book_cover` without the webview boundary, for the real-app image
/// check (`e2e_image_phase`) to set covers exactly the way the dialog does.
fn do_update_book_cover(id: &str, image_path: &str, db: &Db, sync: &SyncWriter) -> AppResult<()> {
    let id = id.to_string();
    crate::sync::validation::validate_entity_id(&id)?;
    let bytes = validated_cover_bytes(Path::new(image_path))?;
    let _mutation = sync.mutation_guard()?;
    let relative_path = crate::sync::covers::relative_path(&id, &bytes);
    let destination = db.resolve_path(&relative_path)?;
    crate::sync::covers::publish(&destination, &bytes)?;

    let device = sync.self_device().to_string();
    let result = sync.with_tx_now(db, |tx, now, events| {
        let changed = tx.execute(
            "UPDATE books
             SET cover_path = ?1, cover_data = ?2, updated_at = ?3, updated_by_device = ?4
             WHERE id = ?5",
            params![relative_path, bytes, now, device, id],
        )?;
        if changed == 0 {
            return Err(AppError::Other("BOOK_NOT_FOUND".to_string()));
        }
        events.push(EventBody::BookMetadataSet {
            book: id.clone(),
            field: "cover_path".to_string(),
            value: serde_json::Value::String(relative_path.clone()),
        });
        Ok(())
    });
    // An unreferenced immutable file is safe to retain if the transaction
    // fails; deleting it could race another successful use of the same hash.
    result?;
    sync.queue_cover_write(db, &id, &bytes);
    thumbs::write_logged(db, &id, &relative_path, &bytes);
    Ok(())
}

#[cfg(test)]
mod cover_tests {
    use super::*;

    #[test]
    fn throttled_progress_still_advances_its_local_field_clock_when_sync_is_disabled() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = SyncWriter::new("dev-A".into());
        db.conn.lock().unwrap().execute(
            "INSERT INTO books(id, title, author, file_path, format, status, created_at, updated_at, updated_by_device)
             VALUES ('b1', 'Book', 'Author', 'books/b1.epub', 'epub', 'reading', 1, 1, 'origin')", [],
        ).unwrap();
        do_update_reading_progress("b1", 10, Some("first"), &db, &sync).unwrap();
        let first = crate::sync::book_fields::load(&db.conn.lock().unwrap(), "b1").unwrap();
        do_update_reading_progress("b1", 20, Some("second"), &db, &sync).unwrap();
        let second = crate::sync::book_fields::load(&db.conn.lock().unwrap(), "b1").unwrap();
        assert!(second["progress"] > first["progress"]);
        assert_eq!(second["title"], first["title"]);
        do_update_book("b1", Some("Renamed"), None, None, None, &db, &sync).unwrap();
        let third = crate::sync::book_fields::load(&db.conn.lock().unwrap(), "b1").unwrap();
        assert!(third["title"] > second["title"]);
        assert_eq!(third["progress"], second["progress"]);
    }

    #[test]
    fn custom_cover_rejects_non_image_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cover.png");
        fs::write(&path, b"not an image").unwrap();
        assert!(validated_cover_bytes(&path).is_err());
    }

    /// Each is 6×4, red on the left and blue on the right, written by Pillow.
    const COVER_FIXTURES: [(&str, &[u8]); 5] = [
        (
            "cover.png",
            include_bytes!("../../../tests/fixtures/covers/cover.png"),
        ),
        (
            "cover.webp",
            include_bytes!("../../../tests/fixtures/covers/cover.webp"),
        ),
        (
            "cover.gif",
            include_bytes!("../../../tests/fixtures/covers/cover.gif"),
        ),
        (
            "cover.bmp",
            include_bytes!("../../../tests/fixtures/covers/cover.bmp"),
        ),
        (
            "cover.tiff",
            include_bytes!("../../../tests/fixtures/covers/cover.tiff"),
        ),
    ];

    fn stored_cover(name: &str, bytes: &[u8]) -> image::RgbImage {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        fs::write(&path, bytes).unwrap();
        let stored = validated_cover_bytes(&path).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert!(
            stored.starts_with(b"\xFF\xD8\xFF"),
            "{name} was not stored as a JPEG"
        );
        image::load_from_memory(&stored).unwrap().to_rgb8()
    }

    fn near(got: [u8; 3], want: [u8; 3]) -> bool {
        got.iter().zip(want).all(|(g, w)| g.abs_diff(w) < 40)
    }

    #[test]
    fn custom_cover_stores_png_webp_gif_bmp_and_tiff_as_jpeg() {
        for (name, bytes) in COVER_FIXTURES {
            let cover = stored_cover(name, bytes);
            assert_eq!(cover.dimensions(), (6, 4), "{name}");
            assert!(
                near(cover.get_pixel(0, 1).0, [220, 30, 30]),
                "{name} left is not red"
            );
            assert!(
                near(cover.get_pixel(5, 2).0, [30, 40, 220]),
                "{name} right is not blue"
            );
        }
    }

    #[test]
    fn custom_cover_keeps_a_jpeg_as_it_is() {
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 80)
            .encode_image(&image::RgbImage::from_pixel(
                3,
                3,
                image::Rgb([10, 200, 10]),
            ))
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cover.jpg");
        fs::write(&path, &jpeg).unwrap();
        assert_eq!(validated_cover_bytes(&path).unwrap(), jpeg);
    }

    #[test]
    fn custom_cover_follows_exif_rotation() {
        // The same red-left, blue-right picture, tagged "rotate 90° clockwise".
        let rotated = include_bytes!("../../../tests/fixtures/covers/rotated.png");
        let cover = stored_cover("rotated.png", rotated);
        assert_eq!(cover.dimensions(), (4, 6));
        assert!(
            near(cover.get_pixel(2, 0).0, [220, 30, 30]),
            "red is not on top"
        );
        assert!(
            near(cover.get_pixel(1, 5).0, [30, 40, 220]),
            "blue is not below"
        );
    }

    #[test]
    fn custom_cover_puts_transparency_over_white() {
        let transparent = include_bytes!("../../../tests/fixtures/covers/transparent.png");
        let cover = stored_cover("transparent.png", transparent);
        assert!(near(cover.get_pixel(1, 1).0, [255, 255, 255]));
    }

    #[test]
    fn custom_cover_scales_a_large_image_down() {
        let mut png = Vec::new();
        image::RgbImage::from_pixel(3000, 1500, image::Rgb([200, 200, 0]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let cover = stored_cover("wide.png", &png);
        assert_eq!(cover.dimensions(), (COVER_MAX_EDGE, COVER_MAX_EDGE / 2));
    }

    #[test]
    fn custom_cover_refuses_a_png_that_claims_a_huge_canvas() {
        // The 6×4 fixture with its header saying 20000×20000 (and its
        // checksum fixed), so only the size limit can turn it away.
        let mut png = COVER_FIXTURES[0].1.to_vec();
        png[16..24].copy_from_slice(&[0, 0, 0x4E, 0x20, 0, 0, 0x4E, 0x20]);
        png[29..33].copy_from_slice(&[0x6C, 0x12, 0xD1, 0x6E]);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.png");
        fs::write(&path, &png).unwrap();
        assert!(validated_cover_bytes(&path).is_err());
    }

    /// 48×32 stored, red with a green square top-left and a blue one
    /// bottom-right, tagged to be shown turned 90° clockwise — the way an
    /// iPhone saves a portrait photo. Written by libheif 1.23 with x265.
    const ROTATED_HEIC: &[u8] = include_bytes!("../../../tests/fixtures/cover-rotated.heic");

    #[test]
    fn custom_cover_converts_heic_to_an_upright_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("IMG_0001.HEIC");
        fs::write(&path, ROTATED_HEIC).unwrap();

        let bytes = validated_cover_bytes(&path).unwrap();
        assert!(
            bytes.starts_with(b"\xFF\xD8\xFF"),
            "stored cover is not a JPEG"
        );
        let cover = image::load_from_memory(&bytes).unwrap().to_rgb8();
        assert_eq!(cover.dimensions(), (32, 48), "rotation was not applied");
        let near = |x: u32, y: u32, want: [u8; 3]| {
            let got = cover.get_pixel(x, y).0;
            got.iter().zip(want).all(|(g, w)| g.abs_diff(w) < 40)
        };
        assert!(near(28, 3, [30, 200, 40]), "green square is not top-right");
        assert!(near(3, 44, [30, 40, 220]), "blue square is not bottom-left");
        assert!(near(16, 24, [220, 30, 30]), "body is not red");
    }

    #[test]
    fn custom_cover_rejects_a_broken_heic() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("broken.heic");
        fs::write(&path, &ROTATED_HEIC[..ROTATED_HEIC.len() / 2]).unwrap();
        assert!(validated_cover_bytes(&path).is_err());
    }

    #[test]
    fn only_hevc_coded_heif_counts_as_heic() {
        let ftyp = |major: &[u8], compatible: &[&[u8]]| {
            let mut bytes = ((16 + 4 * compatible.len()) as u32).to_be_bytes().to_vec();
            bytes.extend_from_slice(b"ftyp");
            bytes.extend_from_slice(major);
            bytes.extend_from_slice(&[0; 4]);
            compatible
                .iter()
                .for_each(|brand| bytes.extend_from_slice(brand));
            bytes.extend_from_slice(b"\0\0\0\x08meta");
            bytes
        };
        assert!(is_hevc_heif(ROTATED_HEIC));
        assert!(is_hevc_heif(&ftyp(b"mif1", &[b"heic"])));
        assert!(is_hevc_heif(&ftyp(b"heix", &[])));
        assert!(!is_hevc_heif(&ftyp(b"avif", &[b"mif1", b"miaf"])));
        assert!(!is_hevc_heif(&ftyp(b"isom", &[b"mp41"])));
        assert!(!is_hevc_heif(b"\xFF\xD8\xFF\xE0"));
    }

    /// Real-app image check, driven by `scripts/e2e-images.mjs` (Windows) and
    /// `scripts/e2e-images-macos.sh` on GitHub's runners (the manual
    /// `e2e-images` workflow). It runs between launches of the built app
    /// against the app's own data dir, so what the screenshots show is the
    /// app drawing what the real cover and background code stored.
    ///
    /// - `seed`: writes the test pictures to `$LANTERN_E2E_OUT/inputs`, imports
    ///   one book per picture, sets each as that book's cover through
    ///   `do_update_book_cover`, and saves every stored cover and every
    ///   converted background to `$LANTERN_E2E_OUT` for the artifact.
    /// - `background`: makes `$LANTERN_E2E_PICTURE` the reader background, as
    ///   the settings button does.
    #[test]
    #[ignore = "run by scripts/e2e-images.mjs and scripts/e2e-images-macos.sh"]
    fn e2e_image_phase() {
        let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
        let dir = PathBuf::from(env("LANTERN_E2E_DIR"));
        let out = PathBuf::from(env("LANTERN_E2E_OUT"));
        let db = Db::init(&dir).unwrap();
        let write_setting = |key: &str, value: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO settings (key, value, updated_at, updated_by_device)
                     VALUES (?1, ?2, 0, '')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, value],
                )
                .unwrap();
        };
        match env("LANTERN_E2E_PHASE").as_str() {
            "seed" => {
                let inputs = out.join("inputs");
                fs::create_dir_all(&inputs).unwrap();
                let pictures = e2e_pictures(&inputs);
                let sync = SyncWriter::new("e2e".into());
                let epub = env("LANTERN_E2E_EPUB");
                let mut books = Vec::new();
                for (title, picture) in &pictures {
                    let book = crate::commands::books::do_import_epub(&epub, &db, &sync).unwrap();
                    do_update_book(&book.id, Some(title), None, None, None, &db, &sync).unwrap();
                    do_update_book_cover(&book.id, &picture.to_string_lossy(), &db, &sync)
                        .unwrap_or_else(|error| panic!("{title}: {error}"));
                    let stored: Vec<u8> = db
                        .reader()
                        .query_row(
                            "SELECT cover_data FROM books WHERE id = ?1",
                            params![book.id],
                            |row| row.get(0),
                        )
                        .unwrap();
                    let stem = picture.file_stem().unwrap().to_string_lossy();
                    fs::write(out.join(format!("cover-{stem}.jpg")), &stored).unwrap();
                    let background = crate::commands::reader_background::import_into(
                        &out.join("backgrounds").join(&*stem),
                        picture,
                    )
                    .unwrap_or_else(|error| panic!("{title} as background: {error}"));
                    let extension = background.extension().unwrap().to_string_lossy();
                    fs::copy(
                        &background,
                        out.join(format!("background-{stem}.{extension}")),
                    )
                    .unwrap();
                    books.push(serde_json::json!({
                        "id": book.id,
                        "title": title,
                        "input": picture,
                    }));
                }
                fs::write(
                    out.join("books.json"),
                    serde_json::to_string_pretty(&books).unwrap(),
                )
                .unwrap();
                // Words already due, so the review page has cards to show: with
                // none, "Start review" opens an empty board and a screenshot of
                // it proves nothing. A past `next_review_at` is all "due" is.
                let sample_book = books[0]["id"].as_str().unwrap().to_string();
                for (word, definition) in [
                    ("lantern", "a lamp with a transparent case"),
                    ("candle", "a stick of wax with a wick"),
                    ("ember", "a small piece of glowing coal"),
                ] {
                    let saved = crate::commands::vocab::add_vocab_word_inner(
                        Some(&sample_book),
                        word,
                        definition,
                        Some(format!("She carried the {word} up the stairs.")),
                        None,
                        None,
                        None,
                        None,
                        None,
                        &db,
                        &sync,
                    )
                    .unwrap();
                    db.conn
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE vocab_words SET next_review_at = ?1 WHERE id = ?2",
                            params![chrono::Utc::now().timestamp_millis() - 3_600_000, saved.id],
                        )
                        .unwrap();
                }
                let due = crate::commands::vocab::query_vocab_due(&db).unwrap().len();
                assert_eq!(due, 3, "the seeded words must be due");
                println!("e2e: {due} words due for review");
                // Straight to the library: no first-run card over the shelf.
                crate::commands::e2e_seed::skip_first_run_cards(&db.conn.lock().unwrap());
                println!("e2e: seeded {} books", books.len());
            }
            "background" => {
                let picture = PathBuf::from(env("LANTERN_E2E_PICTURE"));
                let stored = crate::commands::reader_background::import_into(
                    &dir.join("reader-backgrounds"),
                    &picture,
                )
                .unwrap();
                let value = serde_json::json!({ "path": stored, "opacity": 80 }).to_string();
                write_setting("reader_background", &value);
                println!("e2e: background {}", stored.display());
            }
            phase => panic!("unknown phase {phase}"),
        }
    }

    /// The pictures the real-app check uses, as (book title, file). The HEIC
    /// is the fixture above: stored on its side and tagged to be turned, as
    /// an iPhone saves a portrait photo. The rest are drawn here at a size
    /// that reads in a screenshot, each with an orange mark in its top-left
    /// corner so a turned or flipped picture shows.
    fn e2e_pictures(inputs: &Path) -> Vec<(String, PathBuf)> {
        let heic = inputs.join("iphone-portrait.heic");
        fs::write(&heic, ROTATED_HEIC).unwrap();
        let (width, height) = (300, 450);
        let draw = |background: [u8; 4], disc: [u8; 4]| {
            image::RgbaImage::from_fn(width, height, |x, y| {
                let (dx, dy) = (x as i64 - 150, y as i64 - 225);
                if x < 60 && y < 60 {
                    image::Rgba([240, 140, 20, 255])
                } else if dx * dx + dy * dy < 90 * 90 {
                    image::Rgba(disc)
                } else {
                    image::Rgba(background)
                }
            })
        };
        let save = |name: &str, picture: image::DynamicImage, format: image::ImageFormat| {
            let path = inputs.join(name);
            picture.save_with_format(&path, format).unwrap();
            path
        };
        let opaque = |picture: image::RgbaImage| {
            image::DynamicImage::ImageRgb8(image::DynamicImage::ImageRgba8(picture).to_rgb8())
        };
        vec![
            ("HEIC (iPhone portrait)".to_string(), heic),
            (
                "TIFF".to_string(),
                save(
                    "tiff-photo.tif",
                    opaque(draw([40, 70, 150, 255], [240, 210, 60, 255])),
                    image::ImageFormat::Tiff,
                ),
            ),
            (
                "Transparent PNG".to_string(),
                save(
                    "transparent.png",
                    image::DynamicImage::ImageRgba8(draw([0, 0, 0, 0], [210, 40, 40, 255])),
                    image::ImageFormat::Png,
                ),
            ),
            (
                "BMP".to_string(),
                save(
                    "bmp-photo.bmp",
                    opaque(draw([30, 120, 70, 255], [250, 250, 250, 255])),
                    image::ImageFormat::Bmp,
                ),
            ),
        ]
    }
}

#[cfg(test)]
mod stamp_order_tests {
    use super::*;
    use crate::sync::events::EventBody;
    use std::sync::Arc;

    /// Two threads write the same book's status and progress at once, as a
    /// progress save on the worker pool and a shelf "mark finished" on the
    /// main thread can. Whatever order they commit in, the local row must
    /// equal what a peer gets by applying the published events, where the
    /// higher timestamp wins. Holds only if each write takes its timestamp
    /// under the write lock (`SyncWriter::with_tx_now`).
    #[test]
    fn concurrent_book_field_writes_end_where_the_highest_timestamp_does() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let sync = Arc::new(SyncWriter::new("dev-A".into()));
        sync.set_should_queue(true);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books(id, title, author, file_path, format, status, created_at, updated_at, updated_by_device)
                 VALUES ('b1', 'T', 'A', 'books/t.epub', 'epub', 'reading', 1, 1, 'dev-A')",
                [],
            )
            .unwrap();
        let shelf = {
            let (db, sync) = (db.clone(), Arc::clone(&sync));
            std::thread::spawn(move || {
                for i in 0..150 {
                    if i % 2 == 0 {
                        do_mark_finished(&db, &sync, "b1").unwrap();
                    } else {
                        do_update_book("b1", None, None, None, Some("unread"), &db, &sync).unwrap();
                    }
                }
            })
        };
        let reader = {
            let (db, sync) = (db.clone(), Arc::clone(&sync));
            std::thread::spawn(move || {
                for i in 0..300 {
                    do_update_book("b1", None, None, None, Some("reading"), &db, &sync).unwrap();
                    do_update_reading_progress("b1", 1 + i % 90, None, &db, &sync).unwrap();
                }
            })
        };
        shelf.join().unwrap();
        reader.join().unwrap();

        let conn = db.conn.lock().unwrap();
        let mut statement = conn
            .prepare("SELECT ts, body_json FROM _pending_publish ORDER BY rowid")
            .unwrap();
        let rows: Vec<(i64, String)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        // Rows are in commit order. A peer keeps each field's highest
        // timestamp, so every field's timestamps must rise in commit order;
        // one that falls is a write the local row ends on but peers reject.
        let mut status: Option<(i64, String)> = None;
        let mut progress: Option<(i64, i32)> = None;
        for (ts, body) in rows {
            match serde_json::from_str::<EventBody>(&body).unwrap() {
                EventBody::BookStatusSet { status: s, .. } => {
                    if let Some((before, _)) = &status {
                        assert!(ts > *before, "status committed at {ts} after {before}");
                    }
                    status = Some((ts, s));
                }
                EventBody::BookProgressSet { progress: p, .. } => {
                    if let Some((before, _)) = &progress {
                        assert!(ts > *before, "progress committed at {ts} after {before}");
                    }
                    progress = Some((ts, p));
                }
                _ => {}
            }
        }
        let (status_ts, status) = status.unwrap();
        let (progress_ts, progress) = progress.unwrap();
        let clock = |field: &str| -> i64 {
            conn.query_row(
                "SELECT updated_at FROM book_field_clocks WHERE book_id = 'b1' AND field = ?1",
                [field],
                |row| row.get(0),
            )
            .unwrap()
        };
        let (local_status, local_progress): (String, i32) = conn
            .query_row(
                "SELECT status, progress FROM books WHERE id = 'b1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        // Every status write publishes, so the newest event is the local row.
        assert_eq!(
            clock("status"),
            status_ts,
            "local status clock is not the newest event's"
        );
        assert_eq!(local_status, status, "status differs from the event replay");
        // Progress saves are throttled: a later unpublished save may be newer
        // locally, but the local row may never be older than a published one.
        assert!(
            clock("progress") >= progress_ts,
            "a published progress is newer than the local row"
        );
        if clock("progress") == progress_ts {
            assert_eq!(
                local_progress, progress,
                "progress differs from the event replay"
            );
        }
    }
}
