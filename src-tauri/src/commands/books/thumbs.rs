//! Cover thumbnails: a small local file per cover, which the library shelf
//! loads by address instead of receiving every cover inline.
//!
//! The thumbnail is a cache. It lives in the app's local data directory, never
//! in the sync container and never in a backup, and any one of them can be
//! regenerated for free from `books.cover_data`. Its name is derived from the
//! book's id and its `cover_path` (which already carries the cover's hash), so
//! no column records it and a changed cover gets a new address.
//!
//! Every place a cover is written — import, a changed cover, a cover that
//! arrives through sync — goes through [`write`]. A book whose thumbnail is
//! missing (imported on another device, or the cache was cleared) shows its
//! title until [`schedule_backfill`] fills the gap in the background.
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use super::*;

/// Directory under the local data dir. Inside `$APPDATA`, which is the asset
/// protocol's scope, so the webview can load the files by address.
pub(crate) const THUMB_DIR: &str = "cover-thumbs";

/// Longest edge of a thumbnail. The largest place a cover is drawn is 134 CSS
/// px tall, so this covers 3× and 4× screens with room to spare.
pub(crate) const THUMB_MAX_EDGE: u32 = 540;

const THUMB_JPEG_QUALITY: u8 = 70;

/// Event the shelf listens to: `[{ id, path }]` for thumbnails a background
/// backfill just wrote.
pub(crate) const THUMBS_READY_EVENT: &str = "cover-thumbs-ready";

/// Whether the row names a cover. `cover_path` is set for every cover written
/// since covers moved to hashed files; `"none"` marks a removed one.
pub(crate) fn has_cover(cover_path: Option<&str>) -> bool {
    cover_path.is_some_and(|path| !path.is_empty() && path != "none")
}

fn stem(book_id: &str, cover_path: &str) -> String {
    let digest = Sha256::digest(cover_path.as_bytes());
    let key: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("{book_id}.{key}")
}

fn thumb_dir(local_dir: &Path) -> PathBuf {
    local_dir.join(THUMB_DIR)
}

/// The thumbnail on disk for this cover, if one has been written.
pub(crate) fn existing(local_dir: &Path, book_id: &str, cover_path: &str) -> Option<PathBuf> {
    let dir = thumb_dir(local_dir);
    let stem = stem(book_id, cover_path);
    ["jpg", "svg"]
        .into_iter()
        .map(|ext| dir.join(format!("{stem}.{ext}")))
        .find(|path| path.is_file())
}

pub(crate) fn is_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    (text.starts_with("<?xml") || text.starts_with("<svg") || text.starts_with("<!--"))
        && text.contains("<svg")
}

/// The thumbnail bytes and their file extension. A raster cover becomes a
/// small JPEG; an SVG is kept as it is (it is already small, and the `.svg`
/// extension makes the asset protocol label it correctly). `None` for bytes
/// no decoder understands — the shelf then shows the title.
pub(crate) fn render(bytes: &[u8]) -> Option<(Vec<u8>, &'static str)> {
    if bytes.is_empty() {
        return None;
    }
    if is_svg(bytes) {
        return Some((bytes.to_vec(), "svg"));
    }
    if mutate::is_hevc_heif(bytes) {
        return mutate::heic_jpeg(bytes, THUMB_MAX_EDGE).map(|jpeg| (jpeg, "jpg"));
    }
    let format = image::guess_format(bytes).ok()?;
    let rgba = mutate::decode_raster(bytes, format, THUMB_MAX_EDGE)?.to_rgba8();
    mutate::rgba_over_white_jpeg(
        rgba.width(),
        rgba.height(),
        rgba.as_raw(),
        THUMB_JPEG_QUALITY,
    )
    .map(|jpeg| (jpeg, "jpg"))
}

/// Write the thumbnail for this cover and drop any older one of the same book.
/// Returns the file's absolute path, or `None` when the bytes don't decode.
pub(crate) fn write(
    local_dir: &Path,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
) -> AppResult<Option<PathBuf>> {
    let Some((thumb, ext)) = render(bytes) else {
        return Ok(None);
    };
    let dir = thumb_dir(local_dir);
    fs::create_dir_all(&dir)?;
    let stem = stem(book_id, cover_path);
    let path = dir.join(format!("{stem}.{ext}"));
    let mut temporary = tempfile::NamedTempFile::new_in(&dir)?;
    temporary.write_all(&thumb)?;
    temporary.persist(&path).map_err(|error| error.error)?;
    remove_others(&dir, book_id, Some(&path));
    Ok(Some(path))
}

/// Remove every thumbnail of this book (the book was deleted).
pub(crate) fn remove(local_dir: &Path, book_id: &str) {
    remove_others(&thumb_dir(local_dir), book_id, None);
}

fn remove_others(dir: &Path, book_id: &str, keep: Option<&Path>) {
    let prefix = format!("{book_id}.");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ours = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(&prefix));
        if ours && Some(path.as_path()) != keep {
            let _ = fs::remove_file(path);
        }
    }
}

/// Write the thumbnail for a cover that was just stored, logging instead of
/// failing: the cover itself is saved, and a missing thumbnail is backfilled.
pub(crate) fn write_logged(
    db: &Db,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
) -> Option<String> {
    let result = db
        .local_data_dir()
        .and_then(|local_dir| write(&local_dir, book_id, cover_path, bytes));
    match result {
        Ok(path) => path.map(|path| path.to_string_lossy().into_owned()),
        Err(error) => {
            log::warn!("covers: thumbnail for {book_id} not written: {error}");
            None
        }
    }
}

/// Fill in `cover_thumb` for listed books from what is on disk (one `stat`
/// each, no image work). Must run while `cover_path` is still relative.
/// Returns the ids that have a cover but no thumbnail yet.
pub(crate) fn attach(books: &mut [Book], db: &Db) -> Vec<String> {
    let Ok(local_dir) = db.local_data_dir() else {
        return Vec::new();
    };
    let mut missing = Vec::new();
    for book in books {
        let Some(cover_path) = book.cover_path.as_deref().filter(|p| has_cover(Some(p))) else {
            continue;
        };
        match existing(&local_dir, &book.id, cover_path) {
            Some(path) => book.cover_thumb = Some(path.to_string_lossy().into_owned()),
            None => missing.push(book.id.clone()),
        }
    }
    missing
}

/// Ids being backfilled or already tried this run, so a shelf that lists the
/// same book again neither queues it twice nor retries a cover that does not
/// decode on every refresh.
static TRIED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct ThumbReady {
    pub id: String,
    pub path: String,
}

/// What a backfill of one book came to.
#[derive(Debug, PartialEq)]
pub(crate) enum Backfill {
    Ready(ThumbReady),
    /// The cover bytes have not arrived yet (sync delivers them later, and
    /// ingest then writes the thumbnail itself), or the cover was removed.
    NoBytes,
    /// The bytes are there and no decoder understands them.
    Undecodable,
}

/// Generate the thumbnail of one book from its stored cover.
pub(crate) fn backfill_one(db: &Db, book_id: &str) -> Backfill {
    let row: Option<(Option<String>, Option<Vec<u8>>)> = db
        .reader()
        .query_row(
            "SELECT cover_path, cover_data FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let Some((Some(cover_path), Some(bytes))) = row else {
        return Backfill::NoBytes;
    };
    if !has_cover(Some(&cover_path)) || bytes.is_empty() {
        return Backfill::NoBytes;
    }
    match write_logged(db, book_id, &cover_path, &bytes) {
        Some(path) => Backfill::Ready(ThumbReady {
            id: book_id.to_string(),
            path,
        }),
        None => Backfill::Undecodable,
    }
}

/// Backfill these books' thumbnails on a background thread, one at a time,
/// and tell the shelf about the ones that were written.
pub(crate) fn schedule_backfill(app: &AppHandle, ids: Vec<String>) {
    let ids: Vec<String> = {
        let Ok(mut tried) = TRIED.lock() else {
            return;
        };
        ids.into_iter()
            .filter(|id| tried.insert(id.clone()))
            .collect()
    };
    if ids.is_empty() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let db = app.state::<Db>();
        let mut ready = Vec::new();
        for id in ids {
            match backfill_one(&db, &id) {
                Backfill::Ready(thumb) => ready.push(thumb),
                // Let a later listing try again once the bytes are there.
                Backfill::NoBytes => {
                    if let Ok(mut tried) = TRIED.lock() {
                        tried.remove(&id);
                    }
                }
                // Not retried this run: the shelf keeps showing the title.
                Backfill::Undecodable => {}
            }
        }
        if !ready.is_empty() {
            let _ = app.emit(THUMBS_READY_EVENT, ready);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::writer::SyncWriter;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn encode(width: u32, height: u32, format: image::ImageFormat) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x + y) % 239) as u8])
        });
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgb8(image)
            .write_to(&mut std::io::Cursor::new(&mut bytes), format)
            .unwrap();
        bytes
    }

    fn jpeg_size(bytes: &[u8]) -> (u32, u32) {
        image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg)
            .unwrap()
            .to_rgb8()
            .dimensions()
    }

    const SVG: &[u8] = br#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="teal"/></svg>"#;

    #[test]
    fn jpeg_png_and_webp_covers_become_small_jpegs() {
        for format in [
            image::ImageFormat::Jpeg,
            image::ImageFormat::Png,
            image::ImageFormat::WebP,
        ] {
            let cover = encode(1400, 2100, format);
            let (thumb, ext) = render(&cover).unwrap_or_else(|| panic!("{format:?}"));
            assert_eq!(ext, "jpg", "{format:?}");
            assert_eq!(jpeg_size(&thumb), (360, THUMB_MAX_EDGE), "{format:?}");
            assert!(thumb.len() < 64 * 1024, "{format:?}: {} bytes", thumb.len());
        }
        // The shipped fixtures (tiny PNG and WebP) decode the same way.
        for fixture in [
            &include_bytes!("../../../tests/fixtures/covers/cover.png")[..],
            &include_bytes!("../../../tests/fixtures/covers/cover.webp")[..],
        ] {
            let (thumb, _) = render(fixture).unwrap();
            assert_eq!(jpeg_size(&thumb), (6, 4));
        }
    }

    #[test]
    fn svg_cover_is_kept_as_svg() {
        assert_eq!(render(SVG), Some((SVG.to_vec(), "svg")));
        assert!(is_svg(b"\xEF\xBB\xBF  <svg viewBox='0 0 1 1'></svg>"));
        assert!(!is_svg(b"<html><body>not a picture</body></html>"));
        // The inline fallback labels it correctly too.
        assert!(super::super::query::cover_blob_to_data_uri(SVG).starts_with("data:image/svg+xml;"));
    }

    #[test]
    fn broken_cover_gives_no_thumbnail() {
        assert_eq!(render(b""), None);
        assert_eq!(render(b"definitely not an image"), None);
        let mut truncated = encode(200, 300, image::ImageFormat::Png);
        truncated.truncate(60);
        assert_eq!(render(&truncated), None);
        let dir = TempDir::new().unwrap();
        assert!(write(dir.path(), "b1", "covers/b1.x.img", b"junk")
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_new_cover_replaces_the_old_thumbnail_and_delete_removes_it() {
        let dir = TempDir::new().unwrap();
        let first = write(dir.path(), "b1", "covers/b1.aaa.img", SVG)
            .unwrap()
            .unwrap();
        let png = encode(30, 40, image::ImageFormat::Png);
        let second = write(dir.path(), "b1", "covers/b1.bbb.img", &png)
            .unwrap()
            .unwrap();
        let other = write(dir.path(), "b10", "covers/b10.aaa.img", SVG)
            .unwrap()
            .unwrap();
        assert_ne!(first, second);
        assert!(!first.exists());
        assert_eq!(
            existing(dir.path(), "b1", "covers/b1.bbb.img"),
            Some(second.clone())
        );
        assert_eq!(existing(dir.path(), "b1", "covers/b1.aaa.img"), None);
        remove(dir.path(), "b1");
        assert!(!second.exists());
        assert!(other.exists(), "another book's thumbnail is left alone");
    }

    #[test]
    fn imported_cover_over_2048_pixels_is_scaled_down() {
        let big = encode(3000, 1500, image::ImageFormat::Png);
        let limited = mutate::limit_imported_cover(big);
        assert_eq!(jpeg_size(&limited), (2048, 1024));

        let small = encode(1300, 1950, image::ImageFormat::Jpeg);
        assert_eq!(
            mutate::limit_imported_cover(small.clone()),
            small,
            "kept byte for byte"
        );
        assert_eq!(mutate::limit_imported_cover(SVG.to_vec()), SVG.to_vec());
        assert_eq!(
            mutate::limit_imported_cover(b"junk".to_vec()),
            b"junk".to_vec()
        );
    }

    #[test]
    fn imported_book_gets_a_thumbnail() {
        let (dir, db) = setup();
        let pdf = dir.path().join("fixture.pdf");
        super::super::tests::write_fixture_pdf(&pdf);
        let sync = SyncWriter::new("dev-A".into());
        let book = do_import_pdf(pdf.to_str().unwrap(), &db, &sync).unwrap();
        assert!(book.has_cover);
        let thumb = PathBuf::from(book.cover_thumb.expect("thumbnail written on import"));
        assert!(thumb.starts_with(dir.path().join(THUMB_DIR)));
        assert!(thumb.is_file());
    }

    fn insert_with_cover(db: &Db, id: &str, cover: &[u8], updated_at: i64) -> String {
        let cover_path = crate::sync::covers::relative_path(id, cover);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at, cover_path, cover_data)
                 VALUES (?1, ?1, 'A', 'books/x.epub', 'epub', 'unread', 0, ?2, ?2, ?3, ?4)",
                params![id, updated_at, cover_path, cover],
            )
            .unwrap();
        cover_path
    }

    #[test]
    fn cover_received_through_sync_gets_a_thumbnail() {
        let (dir, db) = setup();
        let cover = encode(800, 1200, image::ImageFormat::Jpeg);
        let cover_path = crate::sync::covers::relative_path("b1", &cover);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at, cover_path)
                 VALUES ('b1', 'T', 'A', 'books/x.epub', 'epub', 'unread', 0, 1, 1, ?1)",
                params![cover_path],
            )
            .unwrap();
        crate::sync::covers::publish(&dir.path().join(&cover_path), &cover).unwrap();

        assert_eq!(crate::sync::covers::ingest(dir.path(), &db), 1);
        let thumb = existing(dir.path(), "b1", &cover_path).expect("thumbnail after ingest");
        assert_eq!(jpeg_size(&fs::read(thumb).unwrap()), (360, THUMB_MAX_EDGE));
    }

    #[test]
    fn missing_thumbnail_is_reported_then_backfilled() {
        let (dir, db) = setup();
        let cover = encode(600, 900, image::ImageFormat::Png);
        let cover_path = insert_with_cover(&db, "b1", &cover, 1);
        insert_with_cover(&db, "b2", b"not an image", 2);

        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        let b1 = page.books.iter().find(|b| b.id == "b1").unwrap();
        assert!(b1.has_cover);
        assert_eq!(b1.cover_thumb, None, "placeholder until the backfill runs");
        assert!(b1.cover_data.is_none());

        let mut books = query::query_books_sorted(&db, None, None, None, None, 20, false, false)
            .unwrap()
            .books;
        let mut missing = attach(&mut books, &db);
        missing.sort();
        assert_eq!(missing, ["b1", "b2"]);

        let Backfill::Ready(ready) = backfill_one(&db, "b1") else {
            panic!("b1 should backfill");
        };
        assert_eq!(backfill_one(&db, "b2"), Backfill::Undecodable);
        assert_eq!(backfill_one(&db, "nope"), Backfill::NoBytes);
        assert_eq!(
            existing(dir.path(), "b1", &cover_path).map(|p| p.to_string_lossy().into_owned()),
            Some(ready.path.clone())
        );

        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        let b1 = page.books.iter().find(|b| b.id == "b1").unwrap();
        assert_eq!(b1.cover_thumb.as_deref(), Some(ready.path.as_str()));
    }

    /// Hard gate (perf package 2): a page of the shelf no longer carries cover
    /// bytes. 300 books with 300 KB covers; one 20-book page must stay under
    /// 100 KB of JSON (it was about 8 MB with covers inline).
    #[test]
    fn list_books_page_stays_small_with_large_covers() {
        let (_dir, db) = setup();
        let cover: Vec<u8> = (0..300_000u32).map(|b| (b * 7) as u8).collect();
        for i in 0..300 {
            let mut bytes = cover.clone();
            bytes.extend_from_slice(&(i as u32).to_le_bytes());
            insert_with_cover(&db, &format!("book-{i:04}"), &bytes, 1_000 + i);
        }
        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        assert_eq!(page.books.len(), 20);
        assert!(page
            .books
            .iter()
            .all(|b| b.has_cover && b.cover_data.is_none()));
        let json = serde_json::to_vec(&page).unwrap();
        assert!(
            json.len() <= 100 * 1024,
            "list_books page is {} bytes",
            json.len()
        );

        let lite = query::query_books_lite(&db, None, None, None, 500).unwrap();
        assert!(lite.iter().all(|b| b.has_cover && b.cover_data.is_none()));

        // The fallback still returns the covers inline.
        let full =
            query::list_books_page(&db, None, None, None, None, 20, false, true, None).unwrap();
        assert!(full.books.iter().all(|b| b
            .cover_data
            .as_deref()
            .is_some_and(|uri| uri.starts_with("data:"))));
    }
}
