//! Which files in the sync folder travel, who owns each, and how large a copy
//! may be fetched.
//!
//! The layout is the iCloud folder's, unchanged (`docs/arch/overview.md` §4.1):
//!
//! | Path | Written by | Moves |
//! |---|---|---|
//! | `logs/<uuid>.jsonl`, `logs/<uuid>.snapshot.json` | that device only | up from its owner, down to everyone else |
//! | `devices/<uuid>.json` | that device only | same |
//! | `covers/`, `imported-fonts/` | any device, content-named | both ways |
//! | `books/`, `sources/` | any device, named by book | both ways; down only when asked, unless set to fetch eagerly |
//!
//! Anything else (hidden files, temporary names, iCloud placeholders, names
//! that fail the engine's own path rules) is ignored in both directions, so a
//! hostile listing cannot steer a write outside these folders.

use uuid::Uuid;

use crate::sync::log::MAX_LOG_FILE_BYTES;
use crate::sync::snapshot::MAX_SNAPSHOT_BYTES;
use crate::sync::validation;

/// Folders under the sync root that are mirrored, in listing order.
pub const SYNC_DIRS: [&str; 6] = [
    "logs",
    "devices",
    "covers",
    "imported-fonts",
    "books",
    "sources",
];

/// Device manifests are a few hundred bytes. Anything near this is not one.
pub const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
/// Covers are scaled to 2048 px on import; 30 MB matches the largest image
/// the reader background accepts.
pub const MAX_COVER_BYTES: u64 = 30 * 1024 * 1024;
/// Matches `commands/fonts.rs`.
pub const MAX_FONT_BYTES: u64 = 64 * 1024 * 1024;
/// A scanned PDF can be large; this only stops a runaway download.
pub const MAX_BOOK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Largest file uploaded to the drive. 坚果云's single-file limit is not
/// measured yet (package 0); 500 MB is the conservative guess. A book over it
/// is marked "cannot sync" instead of being sent only to be refused.
pub const MAX_UPLOAD_BYTES: u64 = 500 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FileKind {
    Snapshot,
    Log,
    Manifest,
    Cover,
    Font,
    Book,
    Source,
}

impl FileKind {
    /// Largest copy that is fetched. The log and snapshot caps are the
    /// engine's read caps: a bigger file would be downloaded only to be
    /// skipped whole by the reader.
    pub fn max_bytes(self) -> u64 {
        match self {
            FileKind::Snapshot => MAX_SNAPSHOT_BYTES,
            FileKind::Log => MAX_LOG_FILE_BYTES,
            FileKind::Manifest => MAX_MANIFEST_BYTES,
            FileKind::Cover => MAX_COVER_BYTES,
            FileKind::Font => MAX_FONT_BYTES,
            FileKind::Book | FileKind::Source => MAX_BOOK_BYTES,
        }
    }

    pub fn is_device_file(self) -> bool {
        matches!(
            self,
            FileKind::Snapshot | FileKind::Log | FileKind::Manifest
        )
    }

    /// Book blobs are fetched on demand unless the transfer is set to fetch
    /// them eagerly (the iPhone rule, `docs/roadmap/archive/mobile-ios.md` D-013).
    pub fn is_book_blob(self) -> bool {
        matches!(self, FileKind::Book | FileKind::Source)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Owner {
    /// This device writes it; no other device should.
    Me,
    /// Another device writes it; this one only reads (and may remove it, as
    /// the settings' "remove device" does).
    Peer(Uuid),
    /// Shared content, named by content or by book.
    Shared,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classified {
    pub kind: FileKind,
    pub owner: Owner,
}

/// Classify `dir/name`. `None` for anything that must not travel.
pub fn classify(dir: &str, name: &str, own: &Uuid) -> Option<Classified> {
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\'])
        || name.ends_with(".tmp")
        || name.ends_with(".icloud")
        // Not writable on Windows; nothing Lantern writes uses them.
        || name.chars().any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return None;
    }
    let device = |stem: &str| -> Option<Owner> {
        let uuid = Uuid::parse_str(stem).ok()?;
        // Only the canonical spelling: on a case-insensitive disk two
        // spellings of one UUID would be one file.
        if stem != uuid.hyphenated().to_string() {
            return None;
        }
        Some(if &uuid == own {
            Owner::Me
        } else {
            Owner::Peer(uuid)
        })
    };
    let rel = format!("{dir}/{name}");
    match dir {
        "logs" => {
            if let Some(stem) = name.strip_suffix(".snapshot.json") {
                Some(Classified {
                    kind: FileKind::Snapshot,
                    owner: device(stem)?,
                })
            } else if let Some(stem) = name.strip_suffix(".jsonl") {
                Some(Classified {
                    kind: FileKind::Log,
                    owner: device(stem)?,
                })
            } else {
                None
            }
        }
        "devices" => {
            let stem = name.strip_suffix(".json")?;
            Some(Classified {
                kind: FileKind::Manifest,
                owner: device(stem)?,
            })
        }
        "covers" => validation::validate_cover_path(&rel)
            .ok()
            .map(|()| Classified {
                kind: FileKind::Cover,
                owner: Owner::Shared,
            }),
        "imported-fonts" => validation::validate_font_path(&rel)
            .ok()
            .map(|()| Classified {
                kind: FileKind::Font,
                owner: Owner::Shared,
            }),
        "books" => validation::validate_book_path(&rel)
            .ok()
            .map(|()| Classified {
                kind: FileKind::Book,
                owner: Owner::Shared,
            }),
        "sources" => validation::validate_source_path(&rel)
            .ok()
            .map(|()| Classified {
                kind: FileKind::Source,
                owner: Owner::Shared,
            }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "00000000-0000-4000-8000-000000000001";
    const PEER: &str = "00000000-0000-4000-8000-000000000002";

    fn me() -> Uuid {
        Uuid::parse_str(ME).unwrap()
    }

    #[test]
    fn device_files_belong_to_their_device() {
        let own = classify("logs", &format!("{ME}.jsonl"), &me()).unwrap();
        assert_eq!(
            own,
            Classified {
                kind: FileKind::Log,
                owner: Owner::Me
            }
        );
        let snap = classify("logs", &format!("{PEER}.snapshot.json"), &me()).unwrap();
        assert_eq!(snap.kind, FileKind::Snapshot);
        assert_eq!(snap.owner, Owner::Peer(Uuid::parse_str(PEER).unwrap()));
        let manifest = classify("devices", &format!("{PEER}.json"), &me()).unwrap();
        assert_eq!(manifest.kind, FileKind::Manifest);
    }

    #[test]
    fn anything_else_is_ignored() {
        let me = me();
        for (dir, name) in [
            ("logs", "not-a-uuid.jsonl"),
            ("logs", "AAAAAAAA-0000-4000-8000-00000000000A.jsonl"),
            ("logs", &format!(".{PEER}.jsonl.lantern-dl")),
            ("logs", &format!("{PEER}.jsonl.tmp")),
            ("logs", &format!("{PEER}.txt")),
            ("devices", &format!("{PEER}.json.tmp")),
            ("covers", "evil.exe"),
            ("covers", ".hidden.img"),
            ("books", "..epub"),
            ("books", "a.exe"),
            ("imported-fonts", "short.ttf"),
            ("other", "x.epub"),
            ("books", "a/b.epub"),
            ("books", "a.epub.icloud"),
            ("books", "a:b.epub"),
            ("books", "a\nb.epub"),
        ] {
            assert_eq!(classify(dir, name, &me), None, "{dir}/{name}");
        }
    }

    #[test]
    fn content_files_are_shared() {
        let me = me();
        assert_eq!(
            classify("covers", "b1.abc.img", &me).unwrap().kind,
            FileKind::Cover
        );
        assert_eq!(
            classify("books", "傲慢与偏见 b1.epub", &me).unwrap().kind,
            FileKind::Book
        );
        assert_eq!(
            classify("sources", "b1.txt", &me).unwrap().kind,
            FileKind::Source
        );
        let font = format!("{}.woff2", "a".repeat(64));
        assert_eq!(
            classify("imported-fonts", &font, &me).unwrap().kind,
            FileKind::Font
        );
    }
}
