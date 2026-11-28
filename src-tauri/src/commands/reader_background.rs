//! The reader's background picture: one image the reader picks from disk,
//! copied in so it survives the original being moved or deleted.
//!
//! **Local only, on purpose.** The file goes under Tauri's own app data dir,
//! not `Db::data_dir()` — that one is the iCloud container when sync is on, and
//! a picture there would replicate to devices whose `reader_background` setting
//! (also local, see `is_syncable_setting`) never points at it. One device, one
//! picture, one folder.
//!
//! The folder only ever holds the current picture. Importing replaces whatever
//! was there; clearing empties it. The file name is a hash of the bytes, so a
//! new picture is a new URL and the webview cannot serve a stale cached copy.
//!
//! PNG, JPEG, WebP and GIF are kept exactly as picked: every webview draws
//! them, a PNG keeps its transparency over the paper and a GIF keeps moving.
//! HEIC, BMP and TIFF go through the same decoders as a custom cover
//! (`commands::books`), since WebView2 cannot draw a TIFF or a HEIC: a HEIC
//! becomes a JPEG, a BMP or TIFF a PNG when it has transparency and a JPEG
//! when it does not.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};

/// Generous for a photo, small enough that a mistaken pick of a RAW file or a
/// poster-sized scan fails loudly instead of being decoded behind every page.
const MAX_IMAGE_BYTES: u64 = 30 * 1024 * 1024;
const PICKER_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "heic", "heif",
];
/// Longest edge a converted picture keeps: a full iPhone photo (4032 px) is
/// left at its size, a poster-sized scan is not decoded behind every page.
const CONVERTED_MAX_EDGE: u32 = 4096;
const DIR_NAME: &str = "reader-backgrounds";

fn background_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|error| AppError::Other(error.to_string()))?;
    Ok(base.join(DIR_NAME))
}

/// The format by content, not by name: a `.jpg` that is really a HEIC would
/// otherwise be accepted here and silently fail to render in the reader.
fn sniff_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else {
        None
    }
}

/// The bytes to store and their extension. Formats every webview draws are
/// kept as they are; the rest are converted.
fn stored_picture(bytes: Vec<u8>) -> AppResult<(Vec<u8>, &'static str)> {
    if let Some(format) = sniff_format(&bytes) {
        return Ok((bytes, format));
    }
    let invalid = || AppError::Other("READER_BACKGROUND_FORMAT_INVALID".to_string());
    if crate::commands::books::is_hevc_heif(&bytes) {
        let jpeg =
            crate::commands::books::heic_jpeg(&bytes, CONVERTED_MAX_EDGE).ok_or_else(invalid)?;
        return Ok((jpeg, "jpg"));
    }
    let format = match image::guess_format(&bytes) {
        Ok(format @ (image::ImageFormat::Bmp | image::ImageFormat::Tiff)) => format,
        _ => return Err(invalid()),
    };
    let picture = crate::commands::books::decode_raster(&bytes, format, CONVERTED_MAX_EDGE)
        .ok_or_else(invalid)?;
    let mut encoded = Vec::new();
    if picture.color().has_alpha() {
        picture
            .write_to(
                &mut std::io::Cursor::new(&mut encoded),
                image::ImageFormat::Png,
            )
            .map_err(|_| invalid())?;
        Ok((encoded, "png"))
    } else {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 90)
            .encode_image(&picture.to_rgb8())
            .map_err(|_| invalid())?;
        Ok((encoded, "jpg"))
    }
}

/// Remove every file in `dir` except `keep`. Missing dir is fine.
fn prune(dir: &Path, keep: Option<&Path>) -> AppResult<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let path = entry?.path();
        if keep == Some(path.as_path()) || !path.is_file() {
            continue;
        }
        fs::remove_file(&path)?;
    }
    Ok(())
}

/// Copy `source` into `dir` as the one background picture and return where it
/// landed. Pure filesystem work, so the tests can drive it without an app.
pub(crate) fn import_into(dir: &Path, source: &Path) -> AppResult<PathBuf> {
    let size = fs::metadata(source)?.len();
    if size == 0 || size > MAX_IMAGE_BYTES {
        return Err(AppError::Other(
            "READER_BACKGROUND_SIZE_INVALID".to_string(),
        ));
    }
    let (bytes, format) = stored_picture(fs::read(source)?)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    fs::create_dir_all(dir)?;
    let destination = dir.join(format!("{hash}.{format}"));
    if !destination.exists() {
        let mut staging = tempfile::Builder::new()
            .prefix(".background.")
            .suffix(".tmp")
            .tempfile_in(dir)?;
        staging.write_all(&bytes)?;
        staging.as_file().sync_all()?;
        staging
            .persist(&destination)
            .map_err(|error| AppError::Io(error.error))?;
    }
    prune(dir, Some(&destination))?;
    Ok(destination)
}

/// Ask for a picture and copy it in. `None` when the picker was cancelled.
#[tauri::command]
pub async fn import_reader_background(app: AppHandle) -> AppResult<Option<String>> {
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("Images", PICKER_EXTENSIONS)
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let source = picked
        .into_path()
        .map_err(|_| AppError::Other("READER_BACKGROUND_PATH_INVALID".to_string()))?;
    let destination = import_into(&background_dir(&app)?, &source)?;
    Ok(Some(destination.to_string_lossy().into_owned()))
}

/// Delete the stored picture. The setting that points at it is the caller's.
#[tauri::command]
pub fn clear_reader_background(app: AppHandle) -> AppResult<()> {
    prune(&background_dir(&app)?, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F'];

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn sniffs_formats_by_content() {
        assert_eq!(sniff_format(PNG), Some("png"));
        assert_eq!(sniff_format(JPEG), Some("jpg"));
        assert_eq!(sniff_format(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(sniff_format(b"GIF89a..."), Some("gif"));
        // Converted, not kept: see `stored_picture`.
        assert_eq!(sniff_format(b"\0\0\0\x18ftypheic"), None);
        assert_eq!(sniff_format(b""), None);
    }

    #[test]
    fn import_copies_under_a_content_hash_and_replaces_the_previous_picture() {
        let source_dir = tempfile::tempdir().unwrap();
        let store = tempfile::tempdir().unwrap();
        let dir = store.path().join(DIR_NAME);

        let first = import_into(&dir, &write(source_dir.path(), "a.png", PNG)).unwrap();
        assert_eq!(first.extension().unwrap(), "png");
        assert_eq!(fs::read(&first).unwrap(), PNG);

        // Named .png but holding a JPEG: the content decides the extension.
        let second = import_into(&dir, &write(source_dir.path(), "b.png", JPEG)).unwrap();
        assert_eq!(second.extension().unwrap(), "jpg");
        assert!(!first.exists(), "the old picture is pruned");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        // Re-importing the same bytes lands on the same file.
        let again = import_into(&dir, &write(source_dir.path(), "c.jpeg", JPEG)).unwrap();
        assert_eq!(again, second);
        assert!(again.exists());
    }

    #[test]
    fn import_rejects_non_images_and_empty_files() {
        let source_dir = tempfile::tempdir().unwrap();
        let store = tempfile::tempdir().unwrap();
        let dir = store.path().join(DIR_NAME);
        let text = write(source_dir.path(), "notes.png", b"not a picture");
        let empty = write(source_dir.path(), "empty.png", b"");
        assert!(import_into(&dir, &text).is_err());
        assert!(import_into(&dir, &empty).is_err());
    }

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

    fn fixture(name: &str) -> Vec<u8> {
        fs::read(Path::new(FIXTURES).join(name)).unwrap()
    }

    fn import_bytes(name: &str, bytes: &[u8]) -> PathBuf {
        let source_dir = tempfile::tempdir().unwrap();
        let store = tempfile::tempdir().unwrap().keep();
        import_into(
            &store.join(DIR_NAME),
            &write(source_dir.path(), name, bytes),
        )
        .unwrap()
    }

    #[test]
    fn png_jpeg_webp_and_gif_are_kept_byte_for_byte() {
        for name in ["cover.png", "cover.webp", "cover.gif", "transparent.png"] {
            let bytes = fixture(&format!("covers/{name}"));
            let stored = import_bytes(name, &bytes);
            assert_eq!(fs::read(&stored).unwrap(), bytes, "{name} was re-encoded");
        }
    }

    #[test]
    fn heic_becomes_an_upright_jpeg() {
        let stored = import_bytes("IMG_0001.HEIC", &fixture("cover-rotated.heic"));
        assert_eq!(stored.extension().unwrap(), "jpg");
        let picture = image::open(&stored).unwrap().to_rgb8();
        // The fixture is stored 48×32 and tagged to be turned 90° clockwise,
        // the way an iPhone saves a portrait photo.
        assert_eq!(picture.dimensions(), (32, 48), "rotation was not applied");
        let near = |x: u32, y: u32, want: [u8; 3]| {
            let got = picture.get_pixel(x, y).0;
            got.iter().zip(want).all(|(g, w)| g.abs_diff(w) < 40)
        };
        assert!(near(28, 3, [30, 200, 40]), "green square is not top-right");
        assert!(near(3, 44, [30, 40, 220]), "blue square is not bottom-left");
    }

    #[test]
    fn bmp_and_tiff_become_jpegs_the_webview_can_draw() {
        for name in ["cover.bmp", "cover.tiff"] {
            let bytes = fixture(&format!("covers/{name}"));
            let stored = import_bytes(name, &bytes);
            assert_eq!(stored.extension().unwrap(), "jpg", "{name}");
            let original = image::load_from_memory(&bytes).unwrap();
            let picture = image::open(&stored).unwrap();
            assert_eq!(picture.width(), original.width(), "{name}");
            assert_eq!(picture.height(), original.height(), "{name}");
        }
    }

    #[test]
    fn a_transparent_tiff_keeps_its_transparency_as_png() {
        let mut rgba = image::RgbaImage::new(8, 8);
        rgba.put_pixel(1, 1, image::Rgba([200, 30, 30, 255]));
        let mut tiff = Vec::new();
        image::DynamicImage::ImageRgba8(rgba)
            .write_to(
                &mut std::io::Cursor::new(&mut tiff),
                image::ImageFormat::Tiff,
            )
            .unwrap();
        let stored = import_bytes("clear.tif", &tiff);
        assert_eq!(stored.extension().unwrap(), "png");
        let picture = image::open(&stored).unwrap().to_rgba8();
        assert_eq!(
            picture.get_pixel(0, 0).0[3],
            0,
            "transparent pixel turned opaque"
        );
        assert_eq!(picture.get_pixel(1, 1).0, [200, 30, 30, 255]);
    }

    #[test]
    fn a_large_converted_picture_is_scaled_down() {
        let mut bmp = Vec::new();
        image::DynamicImage::ImageRgb8(image::RgbImage::new(CONVERTED_MAX_EDGE * 2, 16))
            .write_to(&mut std::io::Cursor::new(&mut bmp), image::ImageFormat::Bmp)
            .unwrap();
        let picture = image::open(import_bytes("wide.bmp", &bmp)).unwrap();
        assert_eq!(picture.width(), CONVERTED_MAX_EDGE);
    }

    #[test]
    fn a_broken_heic_or_tiff_is_refused() {
        let store = tempfile::tempdir().unwrap();
        let source_dir = tempfile::tempdir().unwrap();
        let heic = fixture("cover-rotated.heic");
        let tiff = fixture("covers/cover.tiff");
        let broken_heic = write(source_dir.path(), "a.heic", &heic[..heic.len() / 2]);
        let broken_tiff = write(source_dir.path(), "b.tiff", &tiff[..tiff.len() / 2]);
        assert!(import_into(store.path(), &broken_heic).is_err());
        assert!(import_into(store.path(), &broken_tiff).is_err());
    }

    #[test]
    fn prune_without_keep_empties_the_folder_and_tolerates_a_missing_one() {
        let store = tempfile::tempdir().unwrap();
        let dir = store.path().join(DIR_NAME);
        prune(&dir, None).unwrap();
        fs::create_dir_all(&dir).unwrap();
        write(&dir, "x.png", PNG);
        prune(&dir, None).unwrap();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    }
}
