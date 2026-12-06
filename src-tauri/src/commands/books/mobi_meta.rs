//! What a MOBI / AZW / AZW3 file says about itself: title, authors,
//! description and cover, read from the Palm database without decoding the
//! book's text.
//!
//! The layout (all numbers big-endian): a 78-byte Palm database header whose
//! bytes 60..68 are `BOOKMOBI` and 76..78 the record count, then one 8-byte
//! entry per record (offset, attributes, id). Record 0 holds a 16-byte
//! PalmDOC header, then the MOBI header (`MOBI`, its length, text encoding at
//! 28, the full title's offset and length at 84 and 88, the first image
//! record at 108, EXTH flags at 128), then, when flag 0x40 is set, the EXTH
//! block: `EXTH`, its length, a count, and typed records. Those used here:
//! 100 author (one per author), 103 description, 201 cover (an index counted
//! from the first image record), 503 title. AZW3 (KF8) keeps the same record 0,
//! so one reader covers MOBI 6, KF8 and the two joined.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use crate::epub::join_author_names;

#[derive(Debug, Default, PartialEq)]
pub struct MobiMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub cover_data: Option<Vec<u8>>,
}

/// Record 0 is a few kilobytes; a bigger one is not a book this can read.
const RECORD0_LIMIT: u64 = 256 * 1024;
/// A cover image past this is not worth holding (imports scale covers down).
const COVER_LIMIT: u64 = 20 * 1024 * 1024;
const NO_INDEX: u32 = 0xFFFF_FFFF;

const EXTH_AUTHOR: u32 = 100;
const EXTH_DESCRIPTION: u32 = 103;
const EXTH_COVER: u32 = 201;
const EXTH_TITLE: u32 = 503;

/// The file's own metadata, or `None` when it is not a MOBI-family file this
/// can read (the import then keeps its file-name title). Fields the file does
/// not carry stay `None`.
pub fn extract_metadata(path: &Path) -> Option<MobiMetadata> {
    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let header = read_at(&mut file, 0, 78)?;
    if &header[60..68] != b"BOOKMOBI" {
        return None;
    }
    let count = usize::from(u16::from_be_bytes([header[76], header[77]]));
    if count == 0 {
        return None;
    }
    let table = read_at(&mut file, 78, count * 8)?;
    let (entries, _) = table.as_chunks::<8>();
    let offsets: Vec<u64> = entries
        .iter()
        .map(|entry| u64::from(u32::from_be_bytes([entry[0], entry[1], entry[2], entry[3]])))
        .collect();
    let record_span = |index: usize| -> Option<(u64, u64)> {
        let start = *offsets.get(index)?;
        let end = offsets.get(index + 1).copied().unwrap_or(file_len);
        (start < end && end <= file_len).then_some((start, end))
    };

    let (start, end) = record_span(0)?;
    if end - start > RECORD0_LIMIT {
        return None;
    }
    let record0 = read_at(&mut file, start, usize::try_from(end - start).ok()?)?;
    let parsed = parse_record0(&record0)?;

    let cover_data = parsed.cover_record.and_then(|index| {
        let (start, end) = record_span(usize::try_from(index).ok()?)?;
        if end - start > COVER_LIMIT {
            return None;
        }
        let bytes = read_at(&mut file, start, usize::try_from(end - start).ok()?)?;
        is_image(&bytes).then_some(bytes)
    });

    Some(MobiMetadata {
        title: parsed.title,
        author: parsed.author,
        description: parsed.description,
        cover_data,
    })
}

struct Record0 {
    title: Option<String>,
    author: Option<String>,
    description: Option<String>,
    /// Absolute record index of the cover image, when the file names one.
    cover_record: Option<u64>,
}

fn parse_record0(record: &[u8]) -> Option<Record0> {
    if record.get(16..20)? != b"MOBI" {
        return None;
    }
    let mobi_length = usize::try_from(be_u32(record, 20)?).ok()?;
    let utf8 = be_u32(record, 28)? == 65001;
    let decode = |bytes: &[u8]| -> Option<String> {
        let text = if utf8 {
            String::from_utf8_lossy(bytes).into_owned()
        } else {
            encoding_rs::WINDOWS_1252.decode(bytes).0.into_owned()
        };
        let text = text.trim_matches(|c: char| c.is_whitespace() || c == '\0');
        (!text.is_empty()).then(|| text.to_string())
    };

    let full_name = be_u32(record, 84).zip(be_u32(record, 88)).and_then(|(offset, length)| {
        let start = usize::try_from(offset).ok()?;
        let end = start.checked_add(usize::try_from(length).ok()?)?;
        decode(record.get(start..end)?)
    });
    let first_image = be_u32(record, 108).filter(|&index| index != NO_INDEX);

    let mut title = None;
    let mut authors: Vec<String> = Vec::new();
    let mut description = None;
    let mut cover_offset = None;
    let has_exth = be_u32(record, 128).is_some_and(|flags| flags & 0x40 != 0);
    if has_exth {
        let exth = 16usize.checked_add(mobi_length)?;
        if record.get(exth..exth + 4) == Some(b"EXTH".as_slice()) {
            let entries = be_u32(record, exth + 8).unwrap_or(0);
            let mut at = exth + 12;
            for _ in 0..entries {
                let (Some(kind), Some(length)) = (be_u32(record, at), be_u32(record, at + 4))
                else {
                    break;
                };
                let length = usize::try_from(length).ok()?;
                let Some(data) = length
                    .checked_sub(8)
                    .and_then(|size| record.get(at + 8..at + 8 + size))
                else {
                    break;
                };
                match kind {
                    EXTH_AUTHOR => authors.extend(decode(data)),
                    EXTH_DESCRIPTION => description = description.or_else(|| decode(data)),
                    EXTH_TITLE => title = title.or_else(|| decode(data)),
                    EXTH_COVER => cover_offset = be_u32(data, 0).filter(|&index| index != NO_INDEX),
                    _ => {}
                }
                at += length;
            }
        }
    }

    let names: Vec<&str> = authors.iter().map(String::as_str).collect();
    Some(Record0 {
        title: title.or(full_name),
        author: (!names.is_empty()).then(|| join_author_names(&names)),
        description,
        cover_record: first_image
            .zip(cover_offset)
            .and_then(|(first, offset)| u64::from(first).checked_add(u64::from(offset))),
    })
}

fn be_u32(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_at(file: &mut File, offset: u64, length: usize) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buffer = vec![0; length];
    file.read_exact(&mut buffer).ok()?;
    Some(buffer)
}

/// JPEG, PNG, GIF or BMP: what MOBI files carry as cover images.
fn is_image(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"\x89PNG")
        || bytes.starts_with(b"GIF8")
        || bytes.starts_with(b"BM")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F', 0, 0xFF, 0xD9];

    /// A MOBI with `records` after record 0 (text, then images), record 0
    /// built from `exth` (type, data) and `full_name`.
    fn build(full_name: &str, utf8: bool, first_image: u32, exth: &[(u32, Vec<u8>)], records: &[&[u8]]) -> Vec<u8> {
        let mut mobi = vec![0u8; 0xE8];
        mobi[0..4].copy_from_slice(b"MOBI");
        mobi[4..8].copy_from_slice(&0xE8u32.to_be_bytes());
        mobi[12..16].copy_from_slice(&(if utf8 { 65001u32 } else { 1252 }).to_be_bytes());
        mobi[92..96].copy_from_slice(&first_image.to_be_bytes());
        mobi[112..116].copy_from_slice(&(if exth.is_empty() { 0u32 } else { 0x40 }).to_be_bytes());
        let mut record0 = vec![0u8; 16];
        record0.extend_from_slice(&mobi);
        if !exth.is_empty() {
            let mut body = Vec::new();
            for (kind, data) in exth {
                body.extend_from_slice(&kind.to_be_bytes());
                body.extend_from_slice(&(data.len() as u32 + 8).to_be_bytes());
                body.extend_from_slice(data);
            }
            record0.extend_from_slice(b"EXTH");
            record0.extend_from_slice(&(body.len() as u32 + 12).to_be_bytes());
            record0.extend_from_slice(&(exth.len() as u32).to_be_bytes());
            record0.extend_from_slice(&body);
        }
        let name_offset = record0.len() as u32;
        record0.extend_from_slice(full_name.as_bytes());
        record0.extend_from_slice(&[0, 0]);
        record0[84..88].copy_from_slice(&name_offset.to_be_bytes());
        record0[88..92].copy_from_slice(&(full_name.len() as u32).to_be_bytes());

        let mut all: Vec<&[u8]> = vec![&record0];
        all.extend_from_slice(records);
        let mut file = vec![0u8; 78];
        file[0..14].copy_from_slice(b"Some_Palm_Name");
        file[60..68].copy_from_slice(b"BOOKMOBI");
        file[76..78].copy_from_slice(&(all.len() as u16).to_be_bytes());
        let mut offset = 78 + all.len() * 8;
        for record in &all {
            file.extend_from_slice(&(offset as u32).to_be_bytes());
            file.extend_from_slice(&[0, 0, 0, 0]);
            offset += record.len();
        }
        for record in &all {
            file.extend_from_slice(record);
        }
        file
    }

    fn read(bytes: &[u8]) -> Option<MobiMetadata> {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(bytes).unwrap();
        extract_metadata(file.path())
    }

    // 2026-12-05: MOBI and AZW3 books came in named after their file, by
    // "Unknown Author", with no cover, though the file says all three.
    #[test]
    fn title_authors_description_and_cover_come_from_exth() {
        let text: &[u8] = b"<html>text</html>";
        let bytes = build(
            "Pride and Prejudice (full name)",
            true,
            2,
            &[
                (EXTH_AUTHOR, b"Jane Austen".to_vec()),
                (EXTH_AUTHOR, b"Ann Editor".to_vec()),
                (EXTH_DESCRIPTION, b"<p>A novel.</p>".to_vec()),
                (EXTH_TITLE, "Pride and Prejudice".as_bytes().to_vec()),
                (EXTH_COVER, 1u32.to_be_bytes().to_vec()),
            ],
            &[text, b"GIF89a-not-the-cover", JPEG],
        );
        let meta = read(&bytes).expect("a MOBI it can read");
        assert_eq!(meta.title.as_deref(), Some("Pride and Prejudice"));
        assert_eq!(meta.author.as_deref(), Some("Jane Austen, Ann Editor"));
        assert_eq!(meta.description.as_deref(), Some("<p>A novel.</p>"));
        assert_eq!(meta.cover_data.as_deref(), Some(JPEG), "first image + 201's offset");
    }

    #[test]
    fn without_exth_the_full_name_is_the_title_and_nothing_else_is_guessed() {
        let bytes = build("Caf\u{e9} Stories", false, NO_INDEX, &[], &[b"text"]);
        // 1252: the full name is stored as single bytes, so build it that way.
        let bytes = {
            let mut fixed = bytes;
            let at = fixed.windows(13).position(|w| w == "Caf\u{e9} Stories".as_bytes()).unwrap();
            fixed.splice(at..at + 13, b"Caf\xe9 Stories\0".iter().copied());
            fixed
        };
        let meta = read(&bytes).expect("a MOBI it can read");
        assert_eq!(meta.title.as_deref(), Some("Caf\u{e9} Stories"));
        assert_eq!(meta.author, None);
        assert_eq!(meta.cover_data, None);
    }

    #[test]
    fn a_cover_index_that_is_not_an_image_or_not_there_is_left_out() {
        let not_image = build("T", true, 1, &[(EXTH_COVER, 0u32.to_be_bytes().to_vec())], &[b"<html>x</html>"]);
        assert_eq!(read(&not_image).unwrap().cover_data, None);
        let past_end = build("T", true, 1, &[(EXTH_COVER, 7u32.to_be_bytes().to_vec())], &[b"x", JPEG]);
        assert_eq!(read(&past_end).unwrap().cover_data, None);
    }

    #[test]
    fn other_files_and_broken_ones_give_nothing() {
        assert_eq!(read(b"PK\x03\x04 an epub"), None);
        let mut bytes = build("T", true, NO_INDEX, &[], &[b"x"]);
        bytes.truncate(90);
        assert_eq!(read(&bytes), None, "record table cut short");
        let mut wrong = build("T", true, NO_INDEX, &[], &[b"x"]);
        let at = 78 + 2 * 8 + 16;
        wrong[at..at + 4].copy_from_slice(b"XXXX");
        assert_eq!(read(&wrong), None, "record 0 is not a MOBI header");
    }
}
