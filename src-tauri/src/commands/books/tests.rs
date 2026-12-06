use super::import::{copy_if_same, preparation_stopped_for_a_missing_file};
use super::*;
use crate::db::Db;
use rusqlite::params;
use tempfile::TempDir;

/// Regression: slugify of a CJK title used to panic when the
/// 60-byte truncation point landed mid-codepoint. The user-facing
/// symptom was `import_book` hanging forever (Tauri's command
/// runtime swallows the panic so the spinner never resolves).
/// This particular title — "百年孤独 (root edition note)" — slugs
/// to exactly 62 bytes so the cut at byte 60 falls inside the
/// last `删` character.
#[test]
fn slugify_does_not_panic_on_cjk_title_at_byte_boundary() {
    let title = "百年孤独(根据马尔克斯指定版本翻译,未做任何增删)";
    let slug = slugify(title);
    // Must be valid UTF-8 (the .to_string() in slugify would have
    // panicked if the slice were invalid) and not empty.
    assert!(!slug.is_empty());
    assert!(slug.chars().count() > 0);
    // Must round-trip into book_filename without panicking.
    let _ = book_filename(title, "abcdef0123456789", "epub");
}

/// ASCII titles still get a meaningful slug after the truncation
/// fix (regression safety on the common path).
#[test]
fn slugify_truncates_long_ascii_at_word_boundary() {
    let title = "the quick brown fox jumps over the lazy dog and then keeps on running";
    let slug = slugify(title);
    assert!(slug.len() <= 60);
    assert!(slug.starts_with("the-quick-brown-fox"));
    assert!(!slug.ends_with('-'));
}

#[test]
fn detect_import_format_accepts_utf16_txt_bom() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("utf16.txt");
    fs::write(&path, [0xff, 0xfe, b'H', 0, b'i', 0]).unwrap();
    assert_eq!(detect_import_format(&path).unwrap(), ImportFormat::Txt);
    assert_eq!(decode_txt(&fs::read(&path).unwrap()).unwrap(), "Hi");
}

/// FB2 detection used to decode the 8 KiB header as UTF-8 first. A
/// windows-1251 book (the usual encoding for Russian FB2) or a UTF-8 one
/// whose 8 KiB cut lands inside a multi-byte character failed that decode
/// and was rejected as an unsupported format.
#[test]
fn detect_import_format_accepts_fb2_whose_header_is_not_utf8() {
    let dir = TempDir::new().unwrap();

    let cp1251 = dir.path().join("cp1251.fb2");
    let mut bytes =
        b"<?xml version=\"1.0\" encoding=\"windows-1251\"?>\n<FictionBook><description><title-info><book-title>"
            .to_vec();
    // "Война и мир" in windows-1251.
    bytes.extend_from_slice(&[
        0xc2, 0xee, 0xe9, 0xed, 0xe0, b' ', 0xe8, b' ', 0xec, 0xe8, 0xf0,
    ]);
    bytes.extend_from_slice(b"</book-title></title-info></description></FictionBook>");
    fs::write(&cp1251, &bytes).unwrap();
    assert_eq!(detect_import_format(&cp1251).unwrap(), ImportFormat::Fb2);

    let split = dir.path().join("split.fb2");
    let mut bytes = b"<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<FictionBook><body><p>".to_vec();
    // Fill so the 8 KiB header ends after the first byte of "я" (0xD1 0x8F).
    while bytes.len() < 8 * 1024 - 1 {
        bytes.push(b'a');
    }
    bytes.extend_from_slice("я</p></body></FictionBook>".as_bytes());
    fs::write(&split, &bytes).unwrap();
    assert_eq!(detect_import_format(&split).unwrap(), ImportFormat::Fb2);
}

#[test]
fn text_import_copies_source_and_defers_preparation() {
    let (dir, db) = setup();
    let source = dir.path().join("reader.txt");
    fs::write(&source, "Chapter 1\n\nFirst paragraph.").unwrap();
    let sync = SyncWriter::new("dev-A".to_string());

    let book = do_import_text(source.to_str().unwrap(), "txt", &db, &sync).unwrap();

    assert_eq!(book.format, "text");
    assert_eq!(book.render_format.as_deref(), Some("text"));
    assert_eq!(book.preparation_state, "pending");
    assert!(book.pages.is_none());
    assert!(db.resolve_path(&book.file_path).unwrap().is_file());
    assert!(dir
        .path()
        .join("books")
        .read_dir()
        .unwrap()
        .next()
        .is_none());
}

fn book_count(db: &Db) -> i64 {
    db.reader()
        .query_row("SELECT COUNT(*) FROM books", [], |row| row.get(0))
        .unwrap()
}

fn import_path(path: &Path, db: &Db, sync: &SyncWriter) -> Imported {
    do_import_from_path(path.to_str().unwrap(), db, sync).unwrap()
}

/// The same file twice is one book: the second import, of a copy under
/// another name in another folder, finds the first one's book on the shelf
/// and adds nothing.
#[test]
fn the_same_file_imported_twice_is_one_book() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.").unwrap();
    let elsewhere = dir.path().join("downloads");
    fs::create_dir_all(&elsewhere).unwrap();
    let copy = elsewhere.join("walden (1).txt");
    fs::copy(&source, &copy).unwrap();

    let Imported::New(first) = import_path(&source, &db, &sync) else {
        panic!("the first import found a book on an empty shelf");
    };
    let Imported::OnShelf(again) = import_path(&copy, &db, &sync) else {
        panic!("the same file was imported a second time");
    };

    assert_eq!(again.id, first.id);
    assert_eq!(book_count(&db), 1);
}

/// One byte apart is another file, so another book.
#[test]
fn a_file_one_byte_apart_is_another_book() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.").unwrap();
    let edited = dir.path().join("Walden edited.txt");
    fs::write(&edited, "Chapter 1\n\nI went to the woods!").unwrap();

    let Imported::New(first) = import_path(&source, &db, &sync) else {
        panic!("the first import found a book on an empty shelf");
    };
    let Imported::New(second) = import_path(&edited, &db, &sync) else {
        panic!("a file one byte apart was taken for the same book");
    };

    assert_ne!(second.id, first.id);
    assert_eq!(book_count(&db), 2);
}

/// A deleted book is off the shelf (only its tombstone is left), so its file
/// comes back as a new book rather than as the deleted one.
#[test]
fn a_deleted_book_imported_again_is_a_new_book() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.").unwrap();

    let Imported::New(first) = import_path(&source, &db, &sync) else {
        panic!("the first import found a book on an empty shelf");
    };
    do_delete_book_with_note_policy(&first.id, false, &db, &sync).unwrap();
    let Imported::New(back) = import_path(&source, &db, &sync) else {
        panic!("a deleted book's file was taken for a book on the shelf");
    };

    assert_ne!(back.id, first.id);
    assert_eq!(book_count(&db), 1);
}

/// Two imports of one file at once (a double-click repeated while the first
/// copy is still being made) still make one book: the second waits for the
/// first and then finds its book.
#[test]
fn the_same_file_imported_twice_at_once_is_one_book() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.".repeat(20_000)).unwrap();
    let copy = dir.path().join("Walden copy.txt");
    fs::copy(&source, &copy).unwrap();

    let start = std::sync::Barrier::new(2);
    let outcomes: Vec<Imported> = std::thread::scope(|scope| {
        let imports: Vec<_> = [&source, &copy]
            .into_iter()
            .map(|path| {
                let (db, sync, start) = (&db, &sync, &start);
                scope.spawn(move || {
                    start.wait();
                    import_path(path, db, sync)
                })
            })
            .collect();
        imports.into_iter().map(|import| import.join().unwrap()).collect()
    });

    let new: Vec<&Book> = outcomes
        .iter()
        .filter_map(|outcome| match outcome {
            Imported::New(book) => Some(book),
            Imported::OnShelf(_) => None,
        })
        .collect();
    let on_shelf: Vec<&Book> = outcomes
        .iter()
        .filter_map(|outcome| match outcome {
            Imported::OnShelf(book) => Some(book),
            Imported::New(_) => None,
        })
        .collect();
    assert_eq!((new.len(), on_shelf.len()), (1, 1), "{outcomes:?}");
    assert_eq!(on_shelf[0].id, new[0].id);
    assert_eq!(book_count(&db), 1);
}

/// A book whose file this device lacks (never fetched from the cloud drive,
/// or lost) gets it back from the same file opened again: still one book, its
/// file the same bytes again, and nothing half-written left beside it.
#[test]
fn a_book_missing_its_file_gets_it_back_from_the_same_file() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.").unwrap();
    let elsewhere = dir.path().join("downloads");
    fs::create_dir_all(&elsewhere).unwrap();
    let copy = elsewhere.join("walden (1).txt");
    fs::copy(&source, &copy).unwrap();

    let Imported::New(book) = import_path(&source, &db, &sync) else {
        panic!("the first import found a book on an empty shelf");
    };
    let stored = db.resolve_path(&book.file_path).unwrap();
    fs::remove_file(&stored).unwrap();
    let Imported::OnShelf(again) = import_path(&copy, &db, &sync) else {
        panic!("the same file was imported a second time");
    };

    assert_eq!(again.id, book.id);
    assert_eq!(book_count(&db), 1);
    assert_eq!(fs::read(&stored).unwrap(), fs::read(&source).unwrap());
    let beside: Vec<String> = fs::read_dir(stored.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(beside.len(), 1, "{beside:?}");
}

/// An evicted book file (an iCloud placeholder) is iCloud's to bring back:
/// writing at its path would make iCloud keep two copies.
#[test]
fn an_evicted_book_file_is_left_to_icloud() {
    let (dir, db) = setup();
    let sync = SyncWriter::new("dev-A".to_string());
    let source = dir.path().join("Walden.txt");
    fs::write(&source, "Chapter 1\n\nI went to the woods.").unwrap();
    let copy = dir.path().join("Walden copy.txt");
    fs::copy(&source, &copy).unwrap();

    let Imported::New(book) = import_path(&source, &db, &sync) else {
        panic!("the first import found a book on an empty shelf");
    };
    let stored = db.resolve_path(&book.file_path).unwrap();
    fs::remove_file(&stored).unwrap();
    let placeholder = icloud::icloud_placeholder_path(&stored).unwrap();
    fs::write(&placeholder, "placeholder").unwrap();
    let Imported::OnShelf(_) = import_path(&copy, &db, &sync) else {
        panic!("the same file was imported a second time");
    };

    assert!(!stored.exists());
    assert!(placeholder.exists());
}

/// The copy lands only when the bytes are the book's: other bytes leave
/// neither the file nor a temporary one behind.
#[test]
fn a_book_file_is_put_back_only_from_the_same_bytes() {
    let dir = TempDir::new().unwrap();
    let from = dir.path().join("Walden.txt");
    fs::write(&from, "Chapter 1\n\nI went to the woods.").unwrap();
    let books = dir.path().join("books");
    let to = books.join("walden.txt");
    let sha = source_sha256(&from).unwrap();

    assert!(!copy_if_same(&from, &to, &"0".repeat(64)).unwrap());
    assert_eq!(fs::read_dir(&books).unwrap().count(), 0);
    assert!(copy_if_same(&from, &to, &sha).unwrap());
    assert_eq!(fs::read(&to).unwrap(), fs::read(&from).unwrap());
    assert_eq!(fs::read_dir(&books).unwrap().count(), 1);
}

/// Only a preparation that stopped for want of the file starts again when the
/// file comes back; one that failed on the file itself would only fail again.
#[test]
fn preparation_starts_again_only_when_it_stopped_for_the_file() {
    let book = |render: &str, source: &str, state: &str, error: Option<&str>| Book {
        render_format: Some(render.to_string()),
        source_format: Some(source.to_string()),
        preparation_error: error.map(str::to_string),
        ..converted_book("b1", state)
    };
    let missing = Some("SOURCE_UNAVAILABLE");
    let text_missing = Some("TEXT_SOURCE_UNAVAILABLE");
    assert!(preparation_stopped_for_a_missing_file(&book("text", "txt", "failed", text_missing)));
    assert!(preparation_stopped_for_a_missing_file(&book("epub", "mobi", "failed", missing)));
    let undecodable = Some("TEXT_DECODE_FAILED");
    assert!(!preparation_stopped_for_a_missing_file(&book("text", "txt", "failed", undecodable)));
    assert!(!preparation_stopped_for_a_missing_file(&book("text", "txt", "ready", None)));
    // An EPUB is read as it is: nothing to prepare again.
    assert!(!preparation_stopped_for_a_missing_file(&book("epub", "epub", "failed", missing)));
}

#[test]
fn text_preparation_normalizes_markdown_and_html() {
    let dir = TempDir::new().unwrap();
    let markdown = dir.path().join("book.md");
    let html = dir.path().join("book.html");
    fs::write(&markdown, "# Chapter One\n\nHello **reader**.").unwrap();
    fs::write(&html, "<h1>Chapter Two</h1><p>Hello <em>reader</em>.</p>").unwrap();

    let markdown_document = prepare_text_document(&markdown, "markdown", None).unwrap();
    let html_document = prepare_text_document(&html, "html", None).unwrap();

    assert_eq!(markdown_document.version, TEXT_DOCUMENT_VERSION);
    let markdown_text = markdown_document
        .chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let html_text = html_document
        .chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(markdown_text.contains("Hello reader"));
    assert!(html_text.contains("Hello reader"));
}

#[test]
fn html_inline_markup_and_source_line_breaks_stay_inside_their_paragraph() {
    let dir = TempDir::new().unwrap();
    let html = dir.path().join("book.html");
    fs::write(
        &html,
        "<html><head><title>T</title><style>p { color: red }</style></head><body>\n\
         <h1>Chapter Two</h1>\n\
         <p>Hello <em>reader</em>.</p>\n\
         <p>It was a <a href=\"#n1\">dark</a> and\n    stormy night.</p>\n\
         <ul><li>one</li><li>two<br>lines</li></ul>\n\
         <pre>keep\n  this</pre>\n\
         </body></html>",
    )
    .unwrap();

    let document = prepare_text_document(&html, "html", None).unwrap();
    let blocks = document
        .chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>();

    assert_eq!(
        blocks,
        [
            "Chapter Two",
            "Hello reader.",
            "It was a dark and stormy night.",
            "one",
            "two",
            "lines",
            "keep",
            "this",
        ]
    );
}

#[test]
fn text_preparation_hashes_the_source_bytes() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("book.txt");
    fs::write(&path, "Chapter One\n\nHello reader.").unwrap();
    let actual_hash = source_sha256(&path).unwrap();

    let document = prepare_text_document(&path, "txt", Some(actual_hash.clone())).unwrap();
    assert_eq!(
        document.source_sha256.as_deref(),
        Some(actual_hash.as_str())
    );

    let error = prepare_text_document(&path, "txt", Some("0".repeat(64)))
        .err()
        .unwrap();
    assert!(error.to_string().contains("TEXT_SOURCE_HASH_MISMATCH"));
}

#[test]
fn text_parser_builds_hierarchical_part_toc_without_generated_chunks() {
    let text = "PART ONE 1\nFirst.\nPART ONE 2\nSecond.\nPART TWO 1\nThird.\nPART TWO 22\nLast.\nEPILOGUE\nDone.";
    let (chunks, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(
        entries,
        [
            ("PART ONE", 0),
            ("1", 1),
            ("2", 1),
            ("PART TWO", 0),
            ("1", 1),
            ("22", 1),
            ("EPILOGUE", 0),
        ]
    );
    assert_eq!(
        chunks
            .iter()
            .flat_map(|chunk| &chunk.blocks)
            .filter(|block| block.kind == TextBookBlockKind::Heading)
            .count(),
        5
    );
    assert!(toc.iter().all(|entry| !entry.title.starts_with("Part ")));
    assert_eq!(text_toc_leaf_count(&toc), 5);
}

#[test]
fn text_parser_recognizes_common_english_and_chinese_headings() {
    let text = "BOOK I\nCHAPTER ONE\nBody\nSECTION 2\nMore\nACT III\nPlay\nVOLUME TWO 3\nNext\n第一卷\n第一章 开始\n正文\n第十二章：结局\n第一章初见\nEPILOGUE\nEnd";
    let (_, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(
        entries,
        [
            ("BOOK I", 0),
            ("CHAPTER ONE", 1),
            ("SECTION 2", 2),
            ("ACT III", 1),
            ("VOLUME TWO", 0),
            ("3", 1),
            ("第一卷", 0),
            ("第一章 开始", 1),
            ("第十二章：结局", 1),
            ("第一章初见", 1),
            ("EPILOGUE", 0),
        ]
    );
}

#[test]
fn text_parser_builds_multilevel_book_and_play_trees() {
    let text = "VOLUME I\nBOOK ONE\nPART ONE\nCHAPTER 1\nSECTION 1\nText\nACT II\nSCENE 1\nPlay\nEPILOGUE\nEnd";
    let (chunks, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(
        entries,
        [
            ("VOLUME I", 0),
            ("BOOK ONE", 1),
            ("PART ONE", 2),
            ("CHAPTER 1", 3),
            ("SECTION 1", 4),
            ("ACT II", 2),
            ("SCENE 1", 3),
            ("EPILOGUE", 0),
        ]
    );
    assert_eq!(text_toc_leaf_count(&toc), 3);
    let page_start_titles = chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .filter(|block| block.starts_page)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        page_start_titles,
        [
            "VOLUME I",
            "BOOK ONE",
            "PART ONE",
            "CHAPTER 1",
            "ACT II",
            "SCENE 1",
            "EPILOGUE",
        ]
    );
    assert!(!page_start_titles.contains(&"SECTION 1"));

    let (_, play_toc) = text_document_parts("ACT I\nSCENE 1\nText\nSCENE 2\nMore", true);
    let play_entries = play_toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();
    assert_eq!(play_entries, [("ACT I", 0), ("SCENE 1", 1), ("SCENE 2", 1)]);
}

#[test]
fn text_parser_recognizes_punctuated_english_headings() {
    let text = "Chapter 1.\nBody\n\nChapter One.\nMore\n\nPart Two.\nLast";
    let (_, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(
        entries,
        [("Chapter 1.", 0), ("Chapter One.", 0), ("Part Two.", 0)]
    );
}

#[test]
fn text_parser_recognizes_bare_number_chapters_without_a_parent() {
    let text = "1\nFirst\n\n2\nSecond\n\nI\nThird\n\nII\nFourth";
    let (_, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(entries, [("1", 0), ("2", 0), ("I", 0), ("II", 0)]);
}

#[test]
fn text_parser_does_not_treat_prose_as_a_heading() {
    let text = "The chapter was short.\nWe took part in the work.\nChapter books were nearby.\nChapter one was the longest\nPart one of the story\nPART CIVIL DUTY\n2024\ncontinues as prose\n第一次读到这一章时，我没有停下来\n\nmix";
    let (chunks, toc) = text_document_parts(text, true);
    assert_eq!(toc.len(), 1);
    assert_eq!(toc[0].title, "Reading");
    assert!(chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .all(|block| block.kind == TextBookBlockKind::Paragraph));
}

#[test]
fn text_parser_does_not_promote_inline_numbers_after_a_chapter() {
    let (_, toc) = text_document_parts("CHAPTER 1\nprose\n2024\ncontinues", true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();
    assert_eq!(entries, [("CHAPTER 1", 0)]);
}

#[test]
fn text_parser_accepts_canonical_roman_and_compound_word_numbers() {
    assert!(canonical_roman_number("MCMXCIV"));
    assert!(!canonical_roman_number("CIVIL"));
    assert!(!canonical_roman_number("ILL"));

    let (_, toc) = text_document_parts("PART TWENTY ONE 3\nText\nCHAPTER XLII\nMore", true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();
    assert_eq!(
        entries,
        [("PART TWENTY ONE", 0), ("3", 1), ("CHAPTER XLII", 1)]
    );
}

#[test]
fn text_parser_accepts_valid_hyphenated_word_numbers_only() {
    let text = "BOOK ONE\nCHAPTER TWENTY-ONE\nBody\nCHAPTER ONE HUNDRED TWENTY-THREE\nMore\nCHAPTER TWENTY-TEN\nProse\nCHAPTER TWENTY--ONE\nEnd";
    let (_, toc) = text_document_parts(text, true);
    let entries = toc
        .iter()
        .map(|entry| (entry.title.as_str(), entry.depth))
        .collect::<Vec<_>>();

    assert_eq!(
        entries,
        [
            ("BOOK ONE", 0),
            ("CHAPTER TWENTY-ONE", 1),
            ("CHAPTER ONE HUNDRED TWENTY-THREE", 1),
        ]
    );
}

#[test]
fn text_parser_reflows_consistently_hard_wrapped_paragraphs() {
    let first = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    let second = "lambda mu nu xi omicron pi rho sigma tau upsilon omega";
    let mut groups = Vec::new();
    for index in 0..5 {
        groups.push(format!("{first}\n{second}  \nparagraph {index} ends."));
    }
    let text = groups.join("\n\n");
    let lines = normalized_text_lines(&text);
    let (chunks, _) = text_document_parts(&text, true);
    let blocks = chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .collect::<Vec<_>>();

    assert!(hard_wrap_width(&lines, &vec![None; lines.len()]).is_some());
    assert_eq!(blocks.len(), 5);
    assert_eq!(
        blocks[0].text,
        format!("{first} {second} paragraph 0 ends.")
    );
    assert_eq!(blocks[0].source_spans.len(), 5);
    assert_eq!(blocks[0].source_spans[2].source_start, utf16_len(first) + 1);
    assert_eq!(
        blocks[0].source_spans[4].source_start,
        utf16_len(first) + 1 + utf16_len(second) + 2 + 1
    );
    let (unreflowed, _) = text_document_parts(&text, false);
    assert_eq!(
        unreflowed
            .iter()
            .map(|chunk| chunk.blocks.len())
            .sum::<usize>(),
        15
    );
}

#[test]
fn text_parser_reflows_prose_with_lowercase_continuation_lines() {
    let groups = (0..4)
        .map(|index| {
            format!(
                "Alpha beta gamma delta epsilon zeta eta theta iota\n\
                 lambda mu nu xi omicron pi rho sigma tau upsilon\n\
                 continuation words remain part of the same paragraph\n\
                 final line {index} ends with ordinary punctuation."
            )
        })
        .collect::<Vec<_>>();
    let text = groups.join("\n\n");
    let lines = normalized_text_lines(&text);
    assert!(hard_wrap_width(&lines, &vec![None; lines.len()]).is_some());

    let (chunks, _) = text_document_parts(&text, true);
    assert_eq!(
        chunks.iter().map(|chunk| chunk.blocks.len()).sum::<usize>(),
        4
    );
}

#[test]
fn text_parser_preserves_bullet_and_numbered_lists() {
    let bullet_list = (0..12)
        .map(|index| format!("- list item {index:02} keeps its deliberate line boundary"))
        .collect::<Vec<_>>()
        .join("\n");
    let numbered_list = (1..=12)
        .map(|index| format!("{index}. list item keeps its deliberate line boundary"))
        .collect::<Vec<_>>()
        .join("\n");
    let alpha_list = (b'A'..=b'L')
        .map(|marker| {
            format!(
                "{}) list item keeps its deliberate line boundary",
                char::from(marker)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let roman_list = [
        "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII",
    ]
    .into_iter()
    .map(|marker| format!("{marker}. list item keeps its deliberate line boundary"))
    .collect::<Vec<_>>()
    .join("\n");
    let task_list = (0..12)
        .map(|index| format!("[ ] task {index:02} keeps its deliberate line boundary"))
        .collect::<Vec<_>>()
        .join("\n");

    for text in [
        bullet_list,
        numbered_list,
        alpha_list,
        roman_list,
        task_list,
    ] {
        let lines = normalized_text_lines(&text);
        assert_eq!(hard_wrap_width(&lines, &vec![None; lines.len()]), None);

        let (chunks, _) = text_document_parts(&text, true);
        assert_eq!(
            chunks.iter().map(|chunk| chunk.blocks.len()).sum::<usize>(),
            12
        );
    }
}

#[test]
fn text_parser_preserves_repeated_capitalized_verse_lines() {
    let text = (0..12)
        .map(|index| format!("Silver light crosses the quiet water in verse {index:02}"))
        .collect::<Vec<_>>()
        .join("\n");
    let lines = normalized_text_lines(&text);

    assert_eq!(hard_wrap_width(&lines, &vec![None; lines.len()]), None);
    let (chunks, _) = text_document_parts(&text, true);
    assert_eq!(
        chunks.iter().map(|chunk| chunk.blocks.len()).sum::<usize>(),
        12
    );
}

#[test]
fn text_parser_preserves_repeated_lowercase_verse_lines() {
    let text = (0..12)
        .map(|index| format!("silver light crosses the quiet water in verse {index:02}"))
        .collect::<Vec<_>>()
        .join("\n");
    let lines = normalized_text_lines(&text);

    assert!(hard_wrap_width(&lines, &vec![None; lines.len()]).is_some());
    let (chunks, _) = text_document_parts(&text, true);
    assert_eq!(
        chunks.iter().map(|chunk| chunk.blocks.len()).sum::<usize>(),
        12
    );
}

#[test]
fn text_parser_preserves_an_embedded_lowercase_verse_stanza() {
    let first = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    let second = "lambda mu nu xi omicron pi rho sigma tau upsilon omega";
    let mut groups = (0..4)
        .map(|index| format!("{first}\n{second}\nparagraph {index} ends."))
        .collect::<Vec<_>>();
    let verse = [
        "silver light crosses the quiet water below",
        "wind leans softly through the winter reeds",
        "footsteps fade beyond the sleeping shore",
        "night keeps every word we could not say",
    ];
    groups.push(verse.join("\n"));
    let text = groups.join("\n\n");
    let lines = normalized_text_lines(&text);
    assert!(hard_wrap_width(&lines, &vec![None; lines.len()]).is_some());

    let (chunks, _) = text_document_parts(&text, true);
    let blocks = chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>();
    assert_eq!(blocks.len(), 8);
    assert_eq!(&blocks[4..], verse);
}

#[test]
fn text_parser_keeps_prose_after_an_indented_line_separate() {
    let first = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    let second = "lambda mu nu xi omicron pi rho sigma tau upsilon omega";
    let mut groups = (0..4)
        .map(|index| format!("{first}\n{second}\nparagraph {index} ends."))
        .collect::<Vec<_>>();
    groups.push(
        "    indented quotation keeps its deliberate boundary here\nfollowing prose remains separate from the indented quotation"
            .to_string(),
    );
    let text = groups.join("\n\n");
    let lines = normalized_text_lines(&text);
    assert!(hard_wrap_width(&lines, &vec![None; lines.len()]).is_some());

    let (chunks, _) = text_document_parts(&text, true);
    let blocks = chunks
        .iter()
        .flat_map(|chunk| &chunk.blocks)
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>();
    assert!(blocks.contains(&"indented quotation keeps its deliberate boundary here"));
    assert!(blocks.contains(&"following prose remains separate from the indented quotation"));
}

#[test]
fn text_reflow_uses_script_appropriate_separators() {
    let cjk_lines = normalized_text_lines("中文换行\n继续阅读");
    let mut cjk = block_from_line(&cjk_lines[0], TextBookBlockKind::Paragraph, None, false);
    append_reflowed_line(&mut cjk, &cjk_lines[1]);
    assert_eq!(cjk.text, "中文换行继续阅读");

    let hyphen_lines = normalized_text_lines("well-\nknown");
    let mut hyphen = block_from_line(&hyphen_lines[0], TextBookBlockKind::Paragraph, None, false);
    append_reflowed_line(&mut hyphen, &hyphen_lines[1]);
    assert_eq!(hyphen.text, "well-known");
}

#[test]
fn text_parser_keeps_complete_lines_as_separate_paragraphs() {
    let text = (0..12)
        .map(|index| {
            format!("This is complete paragraph number {index}, with a natural sentence ending.")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let lines = normalized_text_lines(&text);
    assert_eq!(hard_wrap_width(&lines, &vec![None; lines.len()]), None);
    let (chunks, _) = text_document_parts(&text, true);
    assert_eq!(
        chunks.iter().map(|chunk| chunk.blocks.len()).sum::<usize>(),
        12
    );
}

#[test]
fn text_preparation_joins_markdown_soft_breaks_into_one_paragraph() {
    // Markdown wraps prose at a fixed width; a single newline is only that
    // wrap, so twelve source lines of one paragraph are one paragraph, not
    // twelve.
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("lines.md");
    let markdown = (0..12)
        .map(|index| format!("soft wrapped markdown line {index} without terminal punctuation"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&path, markdown).unwrap();

    let document = prepare_text_document(&path, "markdown", None).unwrap();
    let blocks = document
        .chunks
        .iter()
        .flat_map(|chunk| chunk.blocks.iter())
        .collect::<Vec<_>>();
    assert_eq!(blocks.len(), 1);
}

#[test]
fn markdown_text_keeps_blank_line_paragraphs_and_hard_breaks() {
    let text =
        markdown_to_text("First line\nstill first.\n\nSecond paragraph,  \nafter a hard break.\n");
    assert_eq!(
        text,
        "First line still first.\nSecond paragraph,\nafter a hard break.\n"
    );
}

#[test]
fn text_offsets_use_utf16_for_line_boundaries() {
    let emoji_lines = normalized_text_lines("A😀B\nNext");
    assert_eq!(emoji_lines[0].source_start, 0);
    assert_eq!(emoji_lines[0].source_end, 4);
    assert_eq!(emoji_lines[1].source_start, 5);
}

fn sample_text_document(source_sha256: &str) -> TextBookDocument {
    TextBookDocument {
        version: TEXT_DOCUMENT_VERSION,
        source_sha256: Some(source_sha256.to_string()),
        coordinate_space: "normalized_utf16".to_string(),
        chunks: vec![TextBookChunk {
            blocks: vec![TextBookBlock {
                kind: TextBookBlockKind::Paragraph,
                text: "A paragraph".to_string(),
                source_start: 0,
                source_end: 11,
                source_spans: vec![TextBookSourceSpan {
                    rendered_start: 0,
                    source_start: 0,
                    length: 11,
                }],
                depth: None,
                starts_page: false,
            }],
        }],
        toc: vec![TextBookTocEntry {
            title: "Reading".to_string(),
            depth: 0,
            source_offset: 0,
        }],
    }
}

#[test]
fn prepared_document_write_is_readable() {
    let dir = TempDir::new().unwrap();
    let document = sample_text_document("abc");
    let path = prepared_document_path(dir.path(), "book-id");
    write_prepared_document(&path, &document).unwrap();
    let mut replacement = document.clone();
    replacement.chunks[0].blocks[0].text = "Replacement".to_string();
    write_prepared_document(&path, &replacement).unwrap();

    let restored: TextBookDocument = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(restored.chunks[0].blocks[0].text, "Replacement");
    assert!(path.ends_with("book-id.v3.json"));

    let backup_path = prepared_document_backup_path(&path).unwrap();
    assert!(!backup_path.exists());
    fs::rename(&path, &backup_path).unwrap();
    let recovered = load_prepared_document(&path, Some("abc")).unwrap();
    assert_eq!(recovered.chunks[0].blocks[0].text, "Replacement");
    assert!(path.exists());
    assert!(!backup_path.exists());

    let temporary_path = prepared_document_temporary_path(&path).unwrap();
    fs::remove_file(&path).unwrap();
    fs::write(&temporary_path, serde_json::to_vec(&replacement).unwrap()).unwrap();
    let recovered = load_prepared_document(&path, Some("abc")).unwrap();
    assert_eq!(recovered.chunks[0].blocks[0].text, "Replacement");
    assert!(path.exists());
    assert!(!temporary_path.exists());
}

#[test]
fn prepared_document_recovery_fails_when_sidecar_cannot_be_published() {
    let dir = TempDir::new().unwrap();
    let document = sample_text_document("abc");
    let path = prepared_document_path(dir.path(), "book-id");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("occupied"), b"keep target non-empty").unwrap();

    let temporary_path = prepared_document_temporary_path(&path).unwrap();
    fs::write(&temporary_path, serde_json::to_vec(&document).unwrap()).unwrap();

    assert!(load_prepared_document(&path, Some("abc")).is_none());
    assert!(path.is_dir());
    assert!(temporary_path.is_file());
}

fn setup() -> (TempDir, Db) {
    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    (dir, db)
}

fn insert_book(db: &Db, id: &str, format: &str) {
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
         VALUES (?1, 'Test', 'Author', 'books/test.epub', ?2, 'reading', 0, ?3, ?3)",
        params![id, format, now],
    ).unwrap();
}

fn insert_text_preparation_book(db: &Db, id: &str, state: &str, source_sha256: &str) {
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO books
         (id, title, author, file_path, format, source_format, render_format,
          source_file_path, source_sha256, conversion_version, preparation_state,
          preparation_error, status, progress, created_at, updated_at)
         VALUES (?1, 'Text', 'Author', ?2, 'txt', 'txt', 'text', ?2, ?3, ?4, ?5,
                 'existing error', 'reading', 0, ?6, ?6)",
        params![
            id,
            format!("sources/{id}.txt"),
            source_sha256,
            TEXT_DOCUMENT_VERSION,
            state,
            now,
        ],
    )
    .unwrap();
}

fn text_preparation_source(id: &str, source_sha256: &str) -> TextPreparationSource {
    TextPreparationSource {
        file_path: Some(format!("sources/{id}.txt")),
        format: Some("txt".to_string()),
        sha256: Some(source_sha256.to_string()),
        conversion_version: TEXT_DOCUMENT_VERSION,
    }
}

#[test]
fn repeated_pending_scan_does_not_reset_an_active_preparation() {
    let (_dir, db) = setup();
    insert_text_preparation_book(&db, "active", "preparing", "active-hash");
    insert_text_preparation_book(&db, "queued", "pending", "queued-hash");

    assert_eq!(pending_text_book_ids(&db, false).unwrap(), ["queued"]);
    let active: (String, Option<String>) = db
        .reader()
        .query_row(
            "SELECT preparation_state, preparation_error FROM books WHERE id = 'active'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        active,
        ("preparing".to_string(), Some("existing error".to_string()))
    );

    assert_eq!(
        pending_text_book_ids(&db, true).unwrap(),
        ["active", "queued"]
    );
    let active: (String, Option<String>) = db
        .reader()
        .query_row(
            "SELECT preparation_state, preparation_error FROM books WHERE id = 'active'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(active, ("pending".to_string(), None));
}

#[test]
fn text_preparation_state_transitions_are_compare_and_set() {
    let (_dir, db) = setup();
    insert_text_preparation_book(&db, "retry", "failed", "hash");

    assert!(transition_text_preparation_state(&db, "retry", "failed", "pending", None,).unwrap());
    assert!(!transition_text_preparation_state(&db, "retry", "failed", "pending", None,).unwrap());
    assert!(!transition_text_preparation_state(&db, "retry", "ready", "pending", None,).unwrap());

    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books SET preparation_state = 'ready' WHERE id = 'retry'",
            [],
        )
        .unwrap();
    assert!(transition_text_preparation_state(&db, "retry", "ready", "pending", None,).unwrap());
    assert!(!transition_text_preparation_state(&db, "retry", "ready", "pending", None,).unwrap());
}

#[test]
fn preparation_publish_requires_current_source_and_surviving_book() {
    let (dir, db) = setup();
    let document = sample_text_document("hash");

    insert_text_preparation_book(&db, "current", "preparing", "hash");
    let current_path = prepared_document_path(dir.path(), "current");
    assert!(publish_current_text_preparation_job(
        &db,
        "current",
        &text_preparation_source("current", "hash"),
        &current_path,
        &document,
        1,
    )
    .unwrap());
    assert!(current_path.exists());
    let current_state: (String, i32) = db
        .reader()
        .query_row(
            "SELECT preparation_state, pages FROM books WHERE id = 'current'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(current_state, ("ready".to_string(), 1));

    insert_text_preparation_book(&db, "changed", "preparing", "new-hash");
    let changed_path = prepared_document_path(dir.path(), "changed");
    assert!(!publish_current_text_preparation_job(
        &db,
        "changed",
        &text_preparation_source("changed", "old-hash"),
        &changed_path,
        &document,
        1,
    )
    .unwrap());
    assert!(!changed_path.exists());

    insert_text_preparation_book(&db, "deleted", "preparing", "hash");
    db.conn
        .lock()
        .unwrap()
        .execute("DELETE FROM books WHERE id = 'deleted'", [])
        .unwrap();
    let deleted_path = prepared_document_path(dir.path(), "deleted");
    assert!(!publish_current_text_preparation_job(
        &db,
        "deleted",
        &text_preparation_source("deleted", "hash"),
        &deleted_path,
        &document,
        1,
    )
    .unwrap());
    assert!(!deleted_path.exists());
}

#[test]
fn test_format_defaults_to_epub() {
    let (_dir, db) = setup();
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
         VALUES ('b1', 'Test', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
        params![now],
    )
    .unwrap();

    let format: String = conn
        .query_row("SELECT format FROM books WHERE id = 'b1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(format, "epub");
}

#[test]
fn test_format_pdf() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "pdf");

    let conn = db.conn.lock().unwrap();
    let format: String = conn
        .query_row("SELECT format FROM books WHERE id = 'b1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(format, "pdf");
}

#[test]
fn test_import_pdf_inserts_with_correct_format() {
    let (dir, db) = setup();

    let src_path = dir.path().join("test.pdf");
    fs::write(&src_path, b"%PDF-1.4 fake content").unwrap();

    let conn = db.conn.lock().unwrap();
    let book_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let rel_file_path = format!("books/{}.pdf", book_id);

    let dest = dir.path().join("books").join(format!("{}.pdf", book_id));
    fs::copy(&src_path, &dest).unwrap();

    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, pages, created_at, updated_at)
         VALUES (?1, 'My PDF', 'PDF Author', ?2, 'pdf', 'unread', 0, 42, ?3, ?3)",
        params![book_id, rel_file_path, now],
    ).unwrap();

    let (title, format, pages): (String, String, i32) = conn
        .query_row(
            "SELECT title, format, pages FROM books WHERE id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();

    assert_eq!(title, "My PDF");
    assert_eq!(format, "pdf");
    assert_eq!(pages, 42);
    assert!(dest.exists());
}

#[test]
fn test_import_pdf_with_cover() {
    let (_dir, db) = setup();
    let book_id = "cover-test";
    let cover_bytes = b"\x89PNG fake png data";

    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();

    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, cover_data, status, progress, created_at, updated_at)
         VALUES (?1, 'PDF With Cover', 'Author', 'books/test.pdf', 'pdf', ?2, 'unread', 0, ?3, ?3)",
        params![book_id, cover_bytes.as_slice(), now],
    ).unwrap();

    let db_cover: Option<Vec<u8>> = conn
        .query_row(
            "SELECT cover_data FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .unwrap();

    assert_eq!(db_cover.as_deref(), Some(cover_bytes.as_slice()));
}

#[test]
fn test_list_books_returns_format() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    insert_book(&db, "b2", "pdf");

    let conn = db.conn.lock().unwrap();
    let mut stmt = conn.prepare(
    "SELECT id, title, author, description, cover_path, file_path, format, source_format, render_format, source_file_path, source_sha256, conversion_version, genre, pages, status, progress, current_cfi, created_at, updated_at, preparation_state, preparation_error FROM books ORDER BY id",
    ).unwrap();
    let books: Vec<Book> = stmt
        .query_map([], |row| {
            Ok(Book {
                id: row.get(0)?,
                title: row.get(1)?,
                author: row.get(2)?,
                description: row.get(3)?,
                cover_path: row.get(4)?,
                file_path: row.get(5)?,
                format: row.get(6)?,
                source_format: row.get(7)?,
                render_format: row.get(8)?,
                source_file_path: row.get(9)?,
                source_sha256: row.get(10)?,
                conversion_version: row.get::<_, Option<i32>>(11)?.unwrap_or(0),
                preparation_state: row.get(19)?,
                preparation_error: row.get(20)?,
                genre: row.get(12)?,
                pages: row.get(13)?,
                status: row.get(14)?,
                progress: row.get(15)?,
                current_cfi: row.get(16)?,
                created_at: row.get(17)?,
                updated_at: row.get(18)?,
                available: true,
                file_missing: false,
                has_cover: false,
                cover_thumb: None,
                cover_data: None,
            })
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();

    assert_eq!(books.len(), 2);
    assert_eq!(books[0].format, "epub");
    assert_eq!(books[1].format, "pdf");
}

#[test]
fn test_import_pdf_none_author_defaults() {
    let (_dir, db) = setup();
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();

    // Simulate import_pdf with author = None — exercise the same fallback
    // expression the command uses without literally writing
    // `None.unwrap_or_else(...)`, which clippy now flags.
    fn resolve(author: Option<String>) -> String {
        author.unwrap_or_else(|| "Unknown Author".to_string())
    }
    let resolved_author = resolve(None);

    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
         VALUES ('b1', 'No Author PDF', ?1, 'books/test.pdf', 'pdf', 'unread', 0, ?2, ?2)",
        params![resolved_author, now],
    ).unwrap();

    let author_val: String = conn
        .query_row("SELECT author FROM books WHERE id = 'b1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(author_val, "Unknown Author");
}

#[test]
fn test_import_pdf_with_all_metadata() {
    let (dir, db) = setup();

    let src = dir.path().join("academic-paper.pdf");
    fs::write(&src, b"%PDF-1.7 fake").unwrap();

    let book_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let rel_path = format!("books/{}.pdf", book_id);
    let cover_bytes = b"\x89PNG fake cover";

    let dest = dir.path().join("books").join(format!("{}.pdf", book_id));
    fs::copy(&src, &dest).unwrap();

    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO books (id, title, author, description, file_path, format, pages, status, progress, created_at, updated_at, cover_data)
         VALUES (?1, 'Deep Learning', 'Ian Goodfellow, Yoshua Bengio', 'A comprehensive textbook', ?2, 'pdf', 800, 'unread', 0, ?3, ?3, ?4)",
        params![book_id, rel_path, now, cover_bytes.as_slice()],
    ).unwrap();

    let (title, author, desc, format, pages, has_cover): (String, String, Option<String>, String, Option<i32>, bool) = conn.query_row(
        "SELECT title, author, description, format, pages, (cover_data IS NOT NULL) FROM books WHERE id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
    ).unwrap();

    assert_eq!(title, "Deep Learning");
    assert_eq!(author, "Ian Goodfellow, Yoshua Bengio");
    assert_eq!(desc, Some("A comprehensive textbook".to_string()));
    assert_eq!(format, "pdf");
    assert_eq!(pages, Some(800));
    assert!(has_cover);
    assert!(dest.exists());
}

#[test]
fn test_update_metadata_title_and_author() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");

    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "UPDATE books SET title = ?1, author = ?2, updated_at = ?3 WHERE id = ?4",
        params!["New Title", "New Author", now, "b1"],
    )
    .unwrap();

    let (title, author): (String, String) = conn
        .query_row("SELECT title, author FROM books WHERE id = 'b1'", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(title, "New Title");
    assert_eq!(author, "New Author");
}

#[test]
fn test_update_metadata_title_only() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");

    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "UPDATE books SET title = ?1, author = ?2, updated_at = ?3 WHERE id = ?4",
        params!["Changed Title", "Author", now, "b1"],
    )
    .unwrap();

    let (title, author): (String, String) = conn
        .query_row("SELECT title, author FROM books WHERE id = 'b1'", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(title, "Changed Title");
    assert_eq!(author, "Author"); // unchanged (same value passed)
}

#[test]
fn test_update_metadata_updates_timestamp() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");

    let conn = db.conn.lock().unwrap();
    let before: i64 = conn
        .query_row("SELECT updated_at FROM books WHERE id = 'b1'", [], |r| {
            r.get(0)
        })
        .unwrap();

    std::thread::sleep(std::time::Duration::from_millis(10));
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "UPDATE books SET title = ?1, author = ?2, updated_at = ?3 WHERE id = ?4",
        params!["New", "New", now, "b1"],
    )
    .unwrap();

    let after: i64 = conn
        .query_row("SELECT updated_at FROM books WHERE id = 'b1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_ne!(before, after);
}

#[test]
fn test_update_metadata_nonexistent_book() {
    let (_dir, db) = setup();

    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    let rows = conn
        .execute(
            "UPDATE books SET title = ?1, author = ?2, updated_at = ?3 WHERE id = ?4",
            params!["Title", "Author", now, "nonexistent"],
        )
        .unwrap();
    assert_eq!(rows, 0); // no rows affected
}

#[test]
fn test_get_book_returns_format() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "pdf");

    let conn = db.conn.lock().unwrap();
    let book: Book = conn.query_row(
        "SELECT id, title, author, description, cover_path, file_path, format, source_format, render_format, source_file_path, source_sha256, conversion_version, genre, pages, status, progress, current_cfi, created_at, updated_at, preparation_state, preparation_error FROM books WHERE id = 'b1'",
        [],
        |row| Ok(Book {
            id: row.get(0)?, title: row.get(1)?, author: row.get(2)?,
            description: row.get(3)?, cover_path: row.get(4)?, file_path: row.get(5)?,
            format: row.get(6)?, source_format: row.get(7)?, render_format: row.get(8)?,
            source_file_path: row.get(9)?, source_sha256: row.get(10)?, conversion_version: row.get::<_, Option<i32>>(11)?.unwrap_or(0),
            preparation_state: row.get(19)?, preparation_error: row.get(20)?,
            genre: row.get(12)?, pages: row.get(13)?, status: row.get(14)?, progress: row.get(15)?, current_cfi: row.get(16)?,
            created_at: row.get(17)?, updated_at: row.get(18)?, available: true, file_missing: false, has_cover: false, cover_thumb: None, cover_data: None,
        }),
    ).unwrap();

    assert_eq!(book.format, "pdf");
    assert_eq!(book.id, "b1");
}

fn converted_book(id: &str, state: &str) -> Book {
    Book {
        id: id.to_string(),
        title: "Book".into(),
        author: "Author".into(),
        description: None,
        cover_path: None,
        file_path: format!("books/{id}.azw3"),
        format: "mobi".into(),
        source_format: Some("mobi".into()),
        render_format: Some("epub".into()),
        source_file_path: Some(format!("books/{id}.azw3")),
        source_sha256: Some("hash".into()),
        conversion_version: super::CONVERSION_VERSION,
        preparation_state: state.into(),
        preparation_error: None,
        genre: None,
        pages: None,
        status: "reading".into(),
        progress: 0,
        current_cfi: None,
        created_at: 1,
        updated_at: 1,
        available: false,
        file_missing: false,
        has_cover: false,
        cover_thumb: None,
        cover_data: None,
    }
}

#[test]
fn resolve_paths_redirects_ready_converted_book_to_local_artifact() {
    let (_dir, db) = setup();
    // Write the local converted artifact where the machine would place it.
    let local_dir = db.local_data_dir().unwrap();
    let artifact = super::convert_prepare::converted_document_path(&local_dir, "cv1");
    std::fs::create_dir_all(artifact.parent().unwrap()).unwrap();
    std::fs::write(&artifact, b"PK\x03\x04epub").unwrap();

    let mut book = converted_book("cv1", "ready");
    super::query::resolve_book_paths(&mut book, &db, None).unwrap();

    assert_eq!(book.file_path, artifact.to_string_lossy());
    assert!(
        book.available,
        "local converted artifact is always available"
    );
}

/// One book whose stored path can't be resolved used to fail `list_books` as
/// a whole, so the library showed nothing at all.
#[test]
fn listing_marks_a_book_whose_path_cannot_be_resolved_instead_of_failing() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "good", "reading", 1000);
    insert_book_with_ts(&db, "broken", "reading", 2000);
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books SET file_path = '/Users/someone/Old Library/book.epub' WHERE id = 'broken'",
            [],
        )
        .unwrap();

    let mut page = query_books(&db, None, None, None, None, 10).unwrap();
    super::query::resolve_listed_books(&mut page.books, &db, None);

    let ids: Vec<&str> = page.books.iter().map(|book| book.id.as_str()).collect();
    assert_eq!(ids, ["broken", "good"]);
    let broken = &page.books[0];
    assert!(broken.file_missing);
    assert!(
        broken.available,
        "a missing file is not an iCloud placeholder to wait for"
    );
    assert!(!page.books[1].file_missing);
}

#[test]
fn resolve_paths_repends_ready_converted_book_with_missing_artifact() {
    let (_dir, db) = setup();
    // DB row says ready, but no artifact exists on disk (cache cleared or a
    // CONVERSION_VERSION bump moved the expected path).
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format,
              source_file_path, source_sha256, conversion_version, preparation_state,
              status, progress, created_at, updated_at)
             VALUES ('cv3', 'B', 'A', 'books/cv3.azw3', 'mobi', 'mobi', 'epub',
                     'books/cv3.azw3', 'hash', ?1, 'ready', 'reading', 0, 1, 1)",
            params![super::CONVERSION_VERSION],
        )
        .unwrap();
    }

    let mut book = converted_book("cv3", "ready");
    super::query::resolve_book_paths(&mut book, &db, None).unwrap();

    // Reported and persisted state both self-heal to pending; the reader is
    // never pointed at raw source bytes labelled as EPUB.
    assert_eq!(book.preparation_state, "pending");
    let persisted: String = db
        .reader()
        .query_row(
            "SELECT preparation_state FROM books WHERE id = 'cv3'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(persisted, "pending");
}

#[test]
fn resolve_paths_does_not_redirect_before_ready() {
    let (_dir, db) = setup();
    let local_dir = db.local_data_dir().unwrap();
    let artifact = super::convert_prepare::converted_document_path(&local_dir, "cv2");
    std::fs::create_dir_all(artifact.parent().unwrap()).unwrap();
    std::fs::write(&artifact, b"PK\x03\x04epub").unwrap();

    // Still preparing: reader must not point at the artifact yet; it resolves
    // to the (source) blob path instead.
    let mut book = converted_book("cv2", "preparing");
    super::query::resolve_book_paths(&mut book, &db, None).unwrap();
    assert_ne!(book.file_path, artifact.to_string_lossy());
    assert!(book.file_path.ends_with("cv2.azw3"));
}

#[test]
fn resolve_paths_redirects_pdf_to_latest_verified_ocr_asset() {
    let (dir, db) = setup();
    insert_book(&db, "pdf-ocr", "pdf");
    let source = dir.path().join("books/pdf-ocr.pdf");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, b"source").unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE books SET source_format = 'pdf', source_file_path = file_path,
                 source_sha256 = 'source-hash' WHERE id = 'pdf-ocr'",
            [],
        )
        .unwrap();
        let relative = crate::commands::ocr::assets::expected_relative_path("pdf-ocr", "asset-1");
        crate::commands::ocr::assets::insert_asset(
            &conn,
            crate::commands::ocr::assets::NewBookAsset {
                id: "asset-1",
                book_id: "pdf-ocr",
                relative_path: &relative,
                content_sha256: "asset-hash",
                byte_size: 4,
                source_sha256: "source-hash",
                pipeline_version: Some("test"),
                language_profile: "chi_sim+eng",
                quality_profile: "fast",
                page_count: 1,
                supersedes_asset_id: None,
                created_at: 2,
                updated_at: 2,
                updated_by_device: "dev-a",
            },
        )
        .unwrap();
        crate::commands::ocr::assets::set_local_state(
            &conn,
            "asset-1",
            "available_verified",
            Some(3),
            None,
            3,
        )
        .unwrap();
        std::fs::write(dir.path().join(&relative), b"data").unwrap();
    }

    let mut book = super::query::query_book(&db, "pdf-ocr").unwrap();
    super::query::resolve_book_paths(&mut book, &db, None).unwrap();
    assert!(book.file_path.ends_with("pdf-ocr.ocr.asset-1.pdf"));
    assert!(book.available);

    // The availability probe must agree with the resolver. Here the source PDF
    // is gone but the verified OCR asset is on disk, so the book opens fine —
    // probing the row's raw `file_path` would report a missing file instead.
    std::fs::remove_file(&source).unwrap();
    let mut reresolved = super::query::query_book(&db, "pdf-ocr").unwrap();
    super::query::resolve_book_paths(&mut reresolved, &db, None).unwrap();
    assert!(reresolved.available, "asset still resolves the book open");

    let probe =
        super::query::probe_book_availability(&db, "pdf-ocr", None, super::query::Probe::Stat)
            .unwrap();
    assert!(probe.available);
    assert_eq!(probe.status, "available");
}

// -----------------------------------------------------------------------
// Pagination
// -----------------------------------------------------------------------

fn insert_book_with_ts(db: &Db, id: &str, status: &str, updated_at: i64) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
         VALUES (?1, ?2, 'Author', 'books/test.epub', 'epub', ?3, 0, ?4, ?4)",
        params![id, format!("Book {id}"), status, updated_at],
    ).unwrap();
}

fn insert_titled_book(db: &Db, id: &str, title: &str, updated_at: i64) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
         VALUES (?1, ?2, 'Author', 'books/test.epub', 'epub', 'reading', 0, ?3, ?3)",
        params![id, title, updated_at],
    ).unwrap();
}

#[test]
fn pagination_returns_first_page() {
    let (_dir, db) = setup();
    for i in 0..5 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    let page = query_books(&db, None, None, None, None, 3).unwrap();
    assert_eq!(page.books.len(), 3);
    assert_eq!(page.total, 5);
    assert!(page.next_cursor.is_some());
}

#[test]
fn pagination_survives_zero_and_huge_limits() {
    let (_dir, db) = setup();
    for i in 0..3 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    let page = query_books(&db, None, None, None, None, 0).unwrap();
    assert_eq!(page.books.len(), 1);
    assert!(page.next_cursor.is_some());
    let page = query_books(&db, None, None, None, None, usize::MAX).unwrap();
    assert_eq!(page.books.len(), 3);
    assert!(page.next_cursor.is_none());
}

#[test]
fn pagination_cursor_returns_next_page() {
    let (_dir, db) = setup();
    for i in 0..5 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    let page1 = query_books(&db, None, None, None, None, 3).unwrap();
    let page2 = query_books(&db, None, None, None, page1.next_cursor.as_deref(), 3).unwrap();
    assert_eq!(page2.books.len(), 2);
    assert_eq!(page2.total, 5);
    assert!(page2.next_cursor.is_none());
}

#[test]
fn manual_order_persists_across_pages_and_leaves_recent_order_untouched() {
    let (_dir, db) = setup();
    for i in 0..5 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    super::query::move_book_in_manual_order(&db, "b0", "b3", false, false).unwrap();
    let page1 =
        super::query::query_books_sorted(&db, None, None, None, None, 3, true, false).unwrap();
    let page2 = super::query::query_books_sorted(
        &db,
        None,
        None,
        None,
        page1.next_cursor.as_deref(),
        3,
        true,
        false,
    )
    .unwrap();
    let ids: Vec<&str> = page1
        .books
        .iter()
        .chain(&page2.books)
        .map(|book| book.id.as_str())
        .collect();
    assert_eq!(ids, ["b4", "b0", "b3", "b2", "b1"]);
    assert_eq!(page1.next_cursor.as_deref(), Some("manual:3"));
    let recent = query_books(&db, None, None, None, None, 5).unwrap();
    assert_eq!(
        recent
            .books
            .iter()
            .map(|book| book.id.as_str())
            .collect::<Vec<_>>(),
        ["b4", "b3", "b2", "b1", "b0"]
    );
    insert_book_with_ts(&db, "new", "reading", 2000);
    let ordered =
        super::query::query_books_sorted(&db, None, None, None, None, 10, true, false).unwrap();
    assert_eq!(ordered.books.last().unwrap().id, "new");
}

#[test]
fn moving_from_recent_uses_the_visible_order_even_when_manual_order_exists() {
    let (_dir, db) = setup();
    for i in 0..5 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    super::query::move_book_in_manual_order(&db, "b0", "b3", false, false).unwrap();
    super::query::move_book_in_manual_order(&db, "b1", "b4", false, true).unwrap();

    let manual =
        super::query::query_books_sorted(&db, None, None, None, None, 10, true, false).unwrap();
    assert_eq!(
        manual
            .books
            .iter()
            .map(|book| book.id.as_str())
            .collect::<Vec<_>>(),
        ["b1", "b4", "b3", "b2", "b0"]
    );
    let recent = query_books(&db, None, None, None, None, 10).unwrap();
    assert_eq!(
        recent
            .books
            .iter()
            .map(|book| book.id.as_str())
            .collect::<Vec<_>>(),
        ["b4", "b3", "b2", "b1", "b0"]
    );
}

#[test]
fn manual_move_rejects_missing_target_without_changing_order() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    insert_book_with_ts(&db, "b2", "reading", 1001);
    assert!(super::query::move_book_in_manual_order(&db, "b1", "missing", true, false).is_err());
    let count: i64 = db
        .reader()
        .query_row("SELECT COUNT(*) FROM book_manual_order", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn manual_move_writes_only_the_rows_whose_position_changes() {
    let (_dir, db) = setup();
    for i in 0..200 {
        insert_book_with_ts(&db, &format!("b{i:03}"), "reading", 1000 + i);
    }
    // First move gives every book a stored position.
    super::query::move_book_in_manual_order(&db, "b000", "b199", false, false).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TEMP TABLE order_writes (n INTEGER);
             CREATE TEMP TRIGGER count_order_updates AFTER UPDATE ON book_manual_order
             BEGIN INSERT INTO order_writes VALUES (1); END;
             CREATE TEMP TRIGGER count_order_inserts AFTER INSERT ON book_manual_order
             BEGIN INSERT INTO order_writes VALUES (1); END;",
        )
        .unwrap();
    // Swap two neighbours in the middle of the shelf: two rows change.
    super::query::move_book_in_manual_order(&db, "b100", "b101", false, false).unwrap();
    let writes: i64 = db
        .conn
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM order_writes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(writes, 2);
    let ordered =
        super::query::query_books_sorted(&db, None, None, None, None, 200, true, false).unwrap();
    let ids: Vec<&str> = ordered.books.iter().map(|book| book.id.as_str()).collect();
    // Shelf runs newest first (…, b101, b100, …); b100 now sits before b101.
    let at = ids.iter().position(|id| *id == "b100").unwrap();
    assert_eq!(&ids[at..at + 2], ["b100", "b101"]);
    assert_eq!(ids.len(), 200);
}

#[test]
fn pagination_no_more_pages() {
    let (_dir, db) = setup();
    for i in 0..3 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    let page = query_books(&db, None, None, None, None, 5).unwrap();
    assert_eq!(page.books.len(), 3);
    assert!(page.next_cursor.is_none());
}

#[test]
fn pagination_filter_by_status() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    insert_book_with_ts(&db, "b2", "finished", 1001);
    insert_book_with_ts(&db, "b3", "reading", 1002);
    let page = query_books(&db, Some("reading"), None, None, None, 10).unwrap();
    assert_eq!(page.books.len(), 2);
    assert_eq!(page.total, 2);
}

#[test]
fn search_finds_non_ascii_title_in_any_case() {
    let (_dir, db) = setup();
    insert_titled_book(&db, "fr", "Émile ou De l'éducation", 1000);
    insert_titled_book(&db, "ru", "Анна Каренина", 1001);

    for query in ["émile", "ÉMILE", "Émile"] {
        let page = query_books(&db, None, Some(query), None, None, 10).unwrap();
        assert_eq!(page.books.len(), 1, "query {query:?} should match one book");
        assert_eq!(page.books[0].id, "fr");
        assert_eq!(page.total, 1, "query {query:?} count");
    }

    for query in ["анна", "АННА", "Анна"] {
        let page = query_books(&db, None, Some(query), None, None, 10).unwrap();
        assert_eq!(page.books.len(), 1, "query {query:?} should match one book");
        assert_eq!(page.books[0].id, "ru");
    }
}

#[test]
fn search_still_folds_ascii_and_escapes_like_wildcards() {
    let (_dir, db) = setup();
    insert_titled_book(&db, "plain", "The Quiet American", 1000);
    insert_titled_book(&db, "pct", "100% Ready", 1001);
    insert_titled_book(&db, "underscore", "snake_case notes", 1002);

    // ASCII case-insensitivity is unchanged.
    let page = query_books(&db, None, Some("QUIET american"), None, None, 10).unwrap();
    assert_eq!(page.books.len(), 1);
    assert_eq!(page.books[0].id, "plain");

    // `%` and `_` stay literal instead of becoming LIKE wildcards.
    let page = query_books(&db, None, Some("100%"), None, None, 10).unwrap();
    assert_eq!(page.books.len(), 1);
    assert_eq!(page.books[0].id, "pct");
    let page = query_books(&db, None, Some("100_"), None, None, 10).unwrap();
    assert!(page.books.is_empty(), "`_` must not act as a wildcard");
    let page = query_books(&db, None, Some("snake_case"), None, None, 10).unwrap();
    assert_eq!(page.books.len(), 1);
    assert_eq!(page.books[0].id, "underscore");
    let page = query_books(&db, None, Some("snakeYcase"), None, None, 10).unwrap();
    assert!(page.books.is_empty(), "`_` must not act as a wildcard");
}

#[test]
fn pagination_search() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    insert_book_with_ts(&db, "b2", "reading", 1001);
    let page = query_books(&db, None, Some("Book b1"), None, None, 10).unwrap();
    assert_eq!(page.books.len(), 1);
    assert_eq!(page.books[0].id, "b1");
}

#[test]
fn pagination_collection_filter() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    insert_book_with_ts(&db, "b2", "reading", 1001);
    insert_book_with_ts(&db, "b3", "reading", 1002);
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO collections (id, name, sort_order, created_at, updated_at, updated_by_device)
         VALUES ('c1', 'Fiction', 0, ?1, ?1, 'dev')",
        params![now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO collection_books (collection_id, book_id, created_at, updated_at, updated_by_device)
         VALUES ('c1', 'b1', ?1, ?1, 'dev')",
        params![now],
    ).unwrap();
    conn.execute(
        "INSERT INTO collection_books (collection_id, book_id, created_at, updated_at, updated_by_device)
         VALUES ('c1', 'b3', ?1, ?1, 'dev')",
        params![now],
    ).unwrap();
    drop(conn);
    let page = query_books(&db, None, None, Some("c1"), None, 10).unwrap();
    assert_eq!(page.books.len(), 2);
    assert_eq!(page.total, 2);
}

#[test]
fn pagination_collection_with_cursor() {
    let (_dir, db) = setup();
    for i in 0..5 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    let conn = db.conn.lock().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO collections (id, name, sort_order, created_at, updated_at, updated_by_device)
         VALUES ('c1', 'All Five', 0, ?1, ?1, 'dev')",
        params![now],
    )
    .unwrap();
    for i in 0..5 {
        conn.execute(
            "INSERT INTO collection_books (collection_id, book_id, created_at, updated_at, updated_by_device)
             VALUES ('c1', ?1, ?2, ?2, 'dev')",
            params![format!("b{i}"), now],
        ).unwrap();
    }
    drop(conn);
    let page1 = query_books(&db, None, None, Some("c1"), None, 3).unwrap();
    assert_eq!(page1.books.len(), 3);
    assert_eq!(page1.total, 5);
    assert!(page1.next_cursor.is_some());
    let page2 = query_books(&db, None, None, Some("c1"), page1.next_cursor.as_deref(), 3).unwrap();
    assert_eq!(page2.books.len(), 2);
    assert!(page2.next_cursor.is_none());
}

/// Build a minimal one-page PDF on disk. The page has a single
/// filled rectangle so pdfium has something visible to rasterize —
/// otherwise an empty page is technically valid but bitmap output
/// could be all-white in a way that depends on background fill
/// semantics we don't want to depend on.
pub(super) fn write_fixture_pdf(path: &std::path::Path) {
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let content = Content {
        operations: vec![
            Operation::new("q", vec![]),
            Operation::new("rg", vec![0.2.into(), 0.4.into(), 0.8.into()]),
            Operation::new("re", vec![100.into(), 100.into(), 200.into(), 300.into()]),
            Operation::new("f", vec![]),
            Operation::new("Q", vec![]),
        ],
    };
    let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "Contents" => content_id,
    });
    let pages = dictionary! {
        "Type" => "Pages",
        "Kids" => vec![page_id.into()],
        "Count" => 1,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {},
    };
    doc.objects.insert(pages_id, Object::Dictionary(pages));
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    doc.save(path).unwrap();
}

#[test]
fn extract_pdf_renders_cover_for_valid_pdf() {
    let dir = TempDir::new().unwrap();
    let pdf = dir.path().join("fixture.pdf");
    write_fixture_pdf(&pdf);

    let out = extract_pdf(&pdf, "fallback");
    let cover = out.cover.expect("cover should be populated");
    // JPEG magic: FF D8 FF
    assert_eq!(&cover[..3], &[0xFF, 0xD8, 0xFF]);
    let decoded = image::load_from_memory(&cover).expect("output decodes as image");
    assert!(decoded.width() > 100 && decoded.height() > 100);
    assert_eq!(out.pages, 1);
}

#[test]
fn extract_pdf_returns_fallback_for_corrupt_pdf() {
    let dir = TempDir::new().unwrap();
    let bogus = dir.path().join("bogus.pdf");
    std::fs::write(&bogus, b"this is not a PDF").unwrap();
    let out = extract_pdf(&bogus, "myfile");
    assert_eq!(out.title, "myfile");
    assert_eq!(out.author, "Unknown Author");
    assert_eq!(out.pages, 0);
    assert!(out.cover.is_none());
}

#[test]
fn extract_pdf_returns_fallback_for_missing_file() {
    let dir = TempDir::new().unwrap();
    let missing = dir.path().join("nope.pdf");
    let out = extract_pdf(&missing, "myfile");
    assert_eq!(out.title, "myfile");
    assert!(out.cover.is_none());
}

#[test]
fn do_import_pdf_populates_cover_data() {
    let (dir, db) = setup();
    let pdf = dir.path().join("fixture.pdf");
    write_fixture_pdf(&pdf);

    let sync = SyncWriter::new("dev-A".into());
    let book = do_import_pdf(pdf.to_str().unwrap(), &db, &sync).unwrap();
    assert_eq!(book.format, "pdf");
    assert!(
        book.has_cover && book.cover_thumb.is_some(),
        "cover stored with a thumbnail"
    );

    let conn = db.conn.lock().unwrap();
    let stored: Option<Vec<u8>> = conn
        .query_row(
            "SELECT cover_data FROM books WHERE id = ?1",
            params![book.id],
            |r| r.get(0),
        )
        .unwrap();
    let bytes = stored.expect("cover_data BLOB present");
    assert_eq!(&bytes[..3], &[0xFF, 0xD8, 0xFF], "stored bytes are JPEG");
}

#[test]
fn pdf_with_reported_long_cjk_name_finishes_import_and_indexing() {
    let (dir, db) = setup();
    let title = "被讨厌的勇气：“自我启发之父”阿德勒的哲学课 = 嫌われる勇気：自己啓発の源流「アドラー」の教え ([曰] 岸见一郎，[日] 古贺史健 著；渠海霞 译) (z-library.sk, 1lib.sk, z-lib.sk)(1)";
    let pdf = dir.path().join(format!("{title}.pdf"));
    write_fixture_pdf(&pdf);

    let sync = SyncWriter::new("dev-A".into());
    let Imported::New(book) = do_import_from_path(pdf.to_str().unwrap(), &db, &sync).unwrap()
    else {
        panic!("a new file came in as a book already on the shelf");
    };

    assert_eq!(book.title, title);
    assert_eq!(book.pages, Some(1));
    assert!(db.resolve_path(&book.file_path).unwrap().is_file());
    assert_eq!(
        crate::ai::grounding::index::ensure_index(&db, &book.id).unwrap(),
        crate::ai::grounding::index::IndexStatus::Ready,
    );
}

#[test]
fn delete_book_removes_book_notes_and_markers_but_detaches_global_notes() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    let marker_id = crate::sync::events::word_mark_rule_id("b1", "term", "exact");
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
              content, content_format, created_at, updated_at)
             VALUES ('note-book', 'b1', 'word', 'term', 'book', NULL, 'term',
                     'book note', 'plain_text', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
              content, content_format, created_at, updated_at)
             VALUES ('note-global', 'b1', 'word', 'term', 'global', NULL, 'term',
                     'global note', 'plain_text', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO word_mark_rules
             (id, book_id, normalized_word, display_word, match_mode, color, enabled,
              created_at, updated_at)
             VALUES (?1, 'b1', 'term', 'Term', 'exact', 'lookup', 1, ?2, ?2)",
            params![marker_id, now],
        )
        .unwrap();
    }

    let sync = SyncWriter::new("dev-A".into());
    do_delete_book_with_note_policy("b1", false, &db, &sync).unwrap();

    let conn = db.conn.lock().unwrap();
    let notes: Vec<(String, Option<String>)> = conn
        .prepare("SELECT id, book_id FROM notes ORDER BY id")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(notes, vec![("note-global".into(), None)]);
    let marker_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM word_mark_rules", [], |row| row.get(0))
        .unwrap();
    assert_eq!(marker_count, 0);
}

#[test]
fn delete_book_can_preserve_book_notes_as_detached_material() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
              content, content_format, created_at, updated_at)
             VALUES ('note-book', 'b1', 'selection', NULL, 'book', 'epubcfi(/6/4!)',
                     'quoted passage', 'my note', 'plain_text', ?1, ?1)",
            params![now],
        )
        .unwrap();
    }

    let sync = SyncWriter::new("dev-A".into());
    do_delete_book_with_note_policy("b1", true, &db, &sync).unwrap();

    let conn = db.conn.lock().unwrap();
    let note: (Option<String>, String, Option<String>, String) = conn
        .query_row(
            "SELECT book_id, scope, location, selected_text FROM notes WHERE id = 'note-book'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        note,
        (None, "detached".into(), None, "quoted passage".into())
    );
}

/// A peer runs `validate_event` on every `note.upsert` it replays, so the
/// payload a local delete publishes has to pass the same check — a note the
/// author's own device can read and nobody else can is a sync that silently
/// stops. `position` is pinned to `scope = 'book'` with a location, which a
/// detached row cannot honour once its book is gone.
#[test]
fn bookmark_with_text_survives_book_delete_as_a_detached_note() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
              content, content_format, created_at, updated_at)
             VALUES ('note-place', 'b1', 'position', NULL, 'book', 'epubcfi(/6/4!/2)',
                     NULL, '  a thought worth keeping  ', 'plain_text', ?1, ?1)",
            params![now],
        )
        .unwrap();
    }

    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);
    do_delete_book_with_note_policy("b1", true, &db, &sync).unwrap();

    let stored: (
        Option<String>,
        String,
        String,
        Option<String>,
        Option<String>,
        String,
    ) = db
        .reader()
        .query_row(
            "SELECT book_id, anchor_kind, scope, location, selected_text, content
             FROM notes WHERE id = 'note-place'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(stored.0, None, "a detached note has no book");
    assert_eq!(
        stored.1, "selection",
        "the kept text is plain detached text now"
    );
    assert_eq!(stored.2, "detached");
    assert_eq!(stored.3, None);
    assert_eq!(
        stored.5, "  a thought worth keeping  ",
        "the reader's words carry over verbatim — trim only decides whether it is kept"
    );

    let events = queued_events(&db);
    let published: Vec<&serde_json::Value> = events
        .iter()
        .filter(|(kind, _)| kind == "note.upsert")
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(
        published.len(),
        1,
        "the kept bookmark owes peers exactly one note.upsert, got {events:?}"
    );
    let payload: NotePayload = serde_json::from_value(published[0].clone()).unwrap();
    assert_eq!(payload.anchor_kind, "selection");
    assert_eq!(payload.scope, "detached");
    assert_eq!(payload.book_id, None);
    assert_eq!(payload.location, None);
    let event = crate::sync::events::Event {
        id: ulid::Ulid::new().to_string(),
        ts: now,
        device: "dev-A".into(),
        v: crate::sync::events::EVENT_SCHEMA_VERSION,
        body: EventBody::NoteUpsert(payload),
        extra: serde_json::Map::new(),
    };
    crate::sync::validation::validate_event(&event, "dev-A")
        .expect("a peer must accept the note this delete publishes");
}

/// The other half of the product decision: a kept place with nothing written on
/// it has no text to keep, so it goes with its book instead of littering the
/// detached list with empty rows. Whitespace is not text.
#[test]
fn empty_bookmark_is_deleted_with_its_book() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        for (id, content) in [("note-blank", ""), ("note-spaces", " \n\t ")] {
            conn.execute(
                "INSERT INTO notes
                 (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
                  content, content_format, created_at, updated_at)
                 VALUES (?1, 'b1', 'position', NULL, 'book', 'epubcfi(/6/4!/2)',
                         NULL, ?2, 'plain_text', ?3, ?3)",
                params![id, content, now],
            )
            .unwrap();
        }
    }

    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);
    do_delete_book_with_note_policy("b1", true, &db, &sync).unwrap();

    let remaining: i64 = db
        .reader()
        .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(remaining, 0, "an empty bookmark is not worth keeping");
    let published = queued_events(&db)
        .into_iter()
        .filter(|(kind, _)| kind == "note.upsert")
        .count();
    assert_eq!(published, 0, "nothing kept means nothing published");
}

/// Preserving notes must not change what a passage note already did: it is
/// detached with its quote intact, and that payload is still one a peer takes.
#[test]
fn passage_note_is_detached_exactly_as_before() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, normalized_word, scope, location, selected_text,
              content, content_format, created_at, updated_at)
             VALUES ('note-passage', 'b1', 'selection', NULL, 'book', 'epubcfi(/6/4!)',
                     'quoted passage', 'my note', 'plain_text', ?1, ?1)",
            params![now],
        )
        .unwrap();
    }

    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);
    do_delete_book_with_note_policy("b1", true, &db, &sync).unwrap();

    let stored: (Option<String>, String, String, Option<String>) = db
        .reader()
        .query_row(
            "SELECT book_id, anchor_kind, scope, selected_text
             FROM notes WHERE id = 'note-passage'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        stored,
        (
            None,
            "selection".into(),
            "detached".into(),
            Some("quoted passage".into())
        )
    );

    let events = queued_events(&db);
    let payload: Vec<&serde_json::Value> = events
        .iter()
        .filter(|(kind, _)| kind == "note.upsert")
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(payload.len(), 1, "got {events:?}");
    let payload: NotePayload = serde_json::from_value(payload[0].clone()).unwrap();
    assert_eq!(payload.anchor_kind, "selection");
    assert_eq!(payload.selected_text.as_deref(), Some("quoted passage"));
    let event = crate::sync::events::Event {
        id: ulid::Ulid::new().to_string(),
        ts: now,
        device: "dev-A".into(),
        v: crate::sync::events::EVENT_SCHEMA_VERSION,
        body: EventBody::NoteUpsert(payload),
        extra: serde_json::Map::new(),
    };
    crate::sync::validation::validate_event(&event, "dev-A")
        .expect("a passage note was already a valid detached note before this change");
}

/// Deleting a book must hand its pages back to the file, not merely mark them
/// reusable. In SQLite's default auto-vacuum mode the file only ever grows, so
/// a user who imports a shelf of books and deletes most of them gets no space
/// back and reads that as the delete having failed.
/// The book the library marks "file not found" has to be removable: the row
/// delete used to commit and then report a failure over the path it couldn't
/// resolve for the file cleanup.
#[test]
fn delete_book_succeeds_when_its_file_path_cannot_be_resolved() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books SET file_path = '/Users/someone/Old Library/book.epub' WHERE id = 'b1'",
            [],
        )
        .unwrap();

    let sync = SyncWriter::new("dev-A".into());
    do_delete_book_with_note_policy("b1", false, &db, &sync).unwrap();

    assert!(!super::query::query_book_exists(&db, "b1").unwrap());
}

#[test]
fn delete_book_returns_its_pages_to_the_file() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");

    let pages_with_book: i64 = {
        let conn = db.conn.lock().unwrap();
        assert_eq!(
            conn.query_row("PRAGMA auto_vacuum", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            2,
            "opening the database should leave it in incremental auto-vacuum mode"
        );
        // About a book's worth of index — enough pages that reclaiming them is
        // unambiguous rather than a rounding difference, and under the 1000-page
        // cap `do_delete_book_with_note_policy` passes so one call clears all of it.
        let filler = "x".repeat(4096);
        for index in 0..200 {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_href, section_title,
                  char_start, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'b1', ?2, 0, 'c.xhtml', 'C', 0, 4096, ?3, ?3, 1024, 0)",
                params![format!("chunk-{index}"), index, filler],
            )
            .unwrap();
        }
        conn.query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap()
    };

    let sync = SyncWriter::new("dev-A".into());
    do_delete_book_with_note_policy("b1", false, &db, &sync).unwrap();

    let conn = db.conn.lock().unwrap();
    let free_pages: i64 = conn
        .query_row("PRAGMA freelist_count", [], |row| row.get(0))
        .unwrap();
    let pages_after: i64 = conn
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        free_pages, 0,
        "delete left {free_pages} free pages stranded"
    );
    assert!(
        pages_after < pages_with_book,
        "file did not shrink: {pages_with_book} pages before delete, {pages_after} after"
    );
}

#[test]
fn delete_book_command_persists_book_and_chat_tombstones() {
    let (_dir, db) = setup();
    insert_book(&db, "b1", "epub");
    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO highlights
             (id, book_id, cfi_range, color, created_at, updated_at)
             VALUES ('h1', 'b1', 'epubcfi(/6/2!)', 'yellow', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes
             (id, book_id, anchor_kind, scope, location, content, content_format,
              created_at, updated_at, updated_by_device)
             VALUES ('bm1', 'b1', 'position', 'book', 'epubcfi(/6/2!)', '',
                     'plain_text', ?1, ?1, 'dev-A')",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vocab_words
             (id, book_id, word, definition, created_at, updated_at)
             VALUES ('v1', 'b1', 'term', 'definition', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO lookup_records
             (id, book_id, lookup_text, normalized_text, definition,
              created_at, last_looked_up_at)
             VALUES ('lookup1', 'b1', 'Term', 'term', 'definition', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO collections
             (id, name, sort_order, created_at, updated_at)
             VALUES ('c1', 'Collection', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO collection_books
             (collection_id, book_id, created_at, updated_at)
             VALUES ('c1', 'b1', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_settings (book_id, key, value)
             VALUES ('b1', 'font_size', '18')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO word_mark_rules
             (id, book_id, normalized_word, display_word, match_mode, color,
              enabled, created_at, updated_at, updated_by_device)
             VALUES ('rule1', 'b1', 'term', 'Term', 'exact', 'lookup', 1,
                     ?1, ?1, 'dev-A')",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO word_mark_exceptions
             (id, rule_id, book_id, normalized_word, location, excluded,
              created_at, updated_at, updated_by_device)
             VALUES ('exception1', 'rule1', 'b1', 'term', 'location', 1,
                     ?1, ?1, 'dev-A')",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chats
             (id, book_id, title, pinned, created_at, updated_at, updated_by_device)
             VALUES ('ch1', 'b1', 'Chat', 0, ?1, ?1, 'dev-A')",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, created_at, updated_at)
             VALUES ('m1', 'ch1', 'user', 'hello', ?1, ?1)",
            params![now],
        )
        .unwrap();
    }

    let sync = SyncWriter::new("dev-A".into());
    do_delete_book_with_note_policy("b1", false, &db, &sync).unwrap();

    let conn = db.conn.lock().unwrap();
    let tombstones: Vec<(String, String, i64)> = conn
        .prepare("SELECT entity, id, ts FROM _tombstones ORDER BY entity, id")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(tombstones.len(), 2);
    assert_eq!(&tombstones[0].0, "book");
    assert_eq!(&tombstones[0].1, "b1");
    assert_eq!(&tombstones[1].0, "chat");
    assert_eq!(&tombstones[1].1, "ch1");
    assert_eq!(
        tombstones[0].2, tombstones[1].2,
        "the cascaded chat tombstone must use the book-delete timestamp"
    );

    for table in [
        "books",
        "highlights",
        "notes",
        "vocab_words",
        "lookup_records",
        "collection_books",
        "book_settings",
        "word_mark_rules",
        "word_mark_exceptions",
        "chats",
        "chat_messages",
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0, "book deletion must clear {table}");
    }
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM collections", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1,
        "deleting a book must not delete its collection"
    );
}

// -----------------------------------------------------------------------
// Reading promotes a book onto the "reading" shelf
// -----------------------------------------------------------------------

/// Every `EventBody` the writer queued, in insertion order, as
/// `(type, payload)` pairs.
fn queued_events(db: &Db) -> Vec<(String, serde_json::Value)> {
    let conn = db.reader();
    let mut statement = conn
        .prepare("SELECT body_json FROM _pending_publish ORDER BY created_at, id")
        .unwrap();
    let rows: Vec<String> = statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    rows.into_iter()
        .map(|body| {
            let value: serde_json::Value = serde_json::from_str(&body).unwrap();
            (
                value["type"].as_str().unwrap().to_string(),
                value["payload"].clone(),
            )
        })
        .collect()
}

/// Like `queued_events`, but also surfaces `_pending_publish.ts` — the
/// column the outbox actually publishes the event under, separate from the
/// serialized `body_json` blob. Only the bug 3 replay regression needs the
/// timestamp each queued event carries, so it stays a separate helper
/// rather than changing `queued_events`'s return shape for every caller.
fn queued_events_with_ts(db: &Db) -> Vec<(String, serde_json::Value, i64)> {
    let conn = db.reader();
    let mut statement = conn
        .prepare("SELECT body_json, ts FROM _pending_publish ORDER BY created_at, id")
        .unwrap();
    let rows: Vec<(String, i64)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    rows.into_iter()
        .map(|(body, ts)| {
            let value: serde_json::Value = serde_json::from_str(&body).unwrap();
            (
                value["type"].as_str().unwrap().to_string(),
                value["payload"].clone(),
                ts,
            )
        })
        .collect()
}

fn stored_status(db: &Db, id: &str) -> String {
    db.reader()
        .query_row("SELECT status FROM books WHERE id = ?1", params![id], |r| {
            r.get(0)
        })
        .unwrap()
}

/// The shelf a book sits on should follow from reading it, not from the
/// user right-clicking to say so. First progress write promotes `unread`.
#[test]
fn reading_progress_promotes_an_unread_book_to_reading() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "unread", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    do_update_reading_progress("b1", 3, Some("epubcfi(/6/4!)"), &db, &sync).unwrap();

    assert_eq!(stored_status(&db, "b1"), "reading");
    let events = queued_events(&db);
    let status_events: Vec<_> = events
        .iter()
        .filter(|(kind, _)| kind == "book.status.set")
        .collect();
    assert_eq!(
        status_events.len(),
        1,
        "the promotion owes peers exactly one status event, got {events:?}"
    );
    assert_eq!(status_events[0].1["status"], "reading");
    assert_eq!(status_events[0].1["book"], "b1");
}

/// The promotion happens once. Later page turns in the same book find it
/// already `reading` and must not republish the transition.
#[test]
fn further_progress_does_not_republish_the_promotion() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "unread", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    do_update_reading_progress("b1", 3, Some("epubcfi(/6/4!)"), &db, &sync).unwrap();
    do_update_reading_progress("b1", 4, Some("epubcfi(/6/6!)"), &db, &sync).unwrap();

    assert_eq!(stored_status(&db, "b1"), "reading");
    let promotions = queued_events(&db)
        .into_iter()
        .filter(|(kind, _)| kind == "book.status.set")
        .count();
    assert_eq!(promotions, 1);
}

/// "Finished" is a conclusion the user drew by hand. Reopening the book to
/// look something up must not quietly undo it.
#[test]
fn reading_progress_does_not_demote_a_finished_book() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "finished", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    do_update_reading_progress("b1", 12, Some("epubcfi(/6/4!)"), &db, &sync).unwrap();

    assert_eq!(stored_status(&db, "b1"), "finished");
    let promotions = queued_events(&db)
        .into_iter()
        .filter(|(kind, _)| kind == "book.status.set")
        .count();
    assert_eq!(promotions, 0, "a finished book must stay finished");
}

/// The 2 s per-book throttle exists to coalesce noisy page turns. The
/// promotion happens once in a book's life — swallowing it would strand
/// every peer on `unread` forever, so it must ignore the throttle.
#[test]
fn promotion_is_published_even_when_the_progress_event_is_throttled() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "unread", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);
    // Consume this book's throttle window, so the progress event inside the
    // call below is suppressed while the status transition still owes an event.
    assert!(sync.should_emit_progress("b1"));

    do_update_reading_progress("b1", 3, Some("epubcfi(/6/4!)"), &db, &sync).unwrap();

    let events = queued_events(&db);
    let kinds: Vec<&str> = events.iter().map(|(kind, _)| kind.as_str()).collect();
    assert_eq!(
        kinds,
        vec!["book.status.set"],
        "the progress event is throttled away; the promotion is not"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

// -- §2.2 auto-finish gate, wired end to end --
//
// `mastery::tests` already covers the pure `should_auto_finish`/
// `finish_coverage_met` decision in isolation, and
// `reading_behavior::tests` covers `count_normal_pace_screens`'s dedup and
// `estimate_total_book_screens`'s derivation each in isolation. These
// exercise the whole path through real `reading_screen_dwells` and
// `book_difficulty` rows and a real transaction — the only place the two
// feed `do_update_reading_progress`'s gate together.
//
// Every scenario below that wants the gate to have a trustworthy
// whole-book denominator gives the book a `book_difficulty` row
// (`status = 'done'`) sized so `estimate_total_book_screens` derives a
// 100-screen book: `total_tokens = 100 * <this book's own avg word_count>`.
// A scenario with no such row exercises the "no denominator yet" skip path
// instead (`estimate_total_book_screens` returns `None`).

fn insert_dwell(
    db: &Db,
    book_id: &str,
    cfi: &str,
    started_at: i64,
    word_count: i64,
    dwell_ms: i64,
) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO reading_screen_dwells
            (id, book_id, chapter, cfi, started_at, ended_at, dwell_ms,
             operation_count, lookup_count, word_count, created_at)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, 0, 0, ?7, ?5)",
        params![
            uuid::Uuid::new_v4().to_string(),
            book_id,
            cfi,
            started_at,
            started_at + dwell_ms,
            dwell_ms,
            word_count,
        ],
    )
    .unwrap();
}

/// Gives `book_id` a `book_difficulty` row `estimate_total_book_screens` can
/// use — `status = 'done'` is the only status it trusts (`pending` /
/// `running` / `failed` / `too_short` / `unsupported` all mean "no usable
/// text-derived total yet", so the check must skip rather than guess).
fn insert_done_book_difficulty(db: &Db, book_id: &str, total_tokens: i64) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO book_difficulty (book_id, status, total_tokens) VALUES (?1, 'done', ?2)",
            params![book_id, total_tokens],
        )
        .unwrap();
}

/// (a) A normal complete read: progress crossed the 95% floor and the whole
/// book was dwelt at one steady ~200 wpm pace over 100 distinct screens, so
/// every screen counts as normal-pace and matches the book's own estimated
/// 100-screen total. The auto path must land the book exactly where a
/// manual `mark_finished` would — same status, same progress, same event
/// pair, and it must report `true` so the frontend knows to run the same
/// finished-book analysis a manual finish triggers.
#[test]
fn auto_finish_marks_a_normal_complete_read() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..100 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    // avg word_count = 200, so total_tokens = 20_000 derives a 100-screen book.
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 97, Some("epubcfi(/6/8!)"), &db, &sync).unwrap();

    assert!(
        auto_finished,
        "95% progress and 100% normal-pace coverage must clear the gate"
    );
    assert_eq!(stored_status(&db, "b1"), "finished");
    let events = queued_events(&db);
    let mut kinds: Vec<&str> = events.iter().map(|(kind, _)| kind.as_str()).collect();
    kinds.sort_unstable();
    assert_eq!(
        kinds,
        vec!["book.progress.set", "book.status.set"],
        "auto-finish must publish exactly the pair a manual mark_finished publishes — \
         no leftover event for the pre-finish progress number"
    );
    let status_event = events
        .iter()
        .find(|(kind, _)| kind == "book.status.set")
        .unwrap();
    assert_eq!(status_event.1["status"], "finished");
    let progress_event = events
        .iter()
        .find(|(kind, _)| kind == "book.progress.set")
        .unwrap();
    assert_eq!(progress_event.1["progress"], 100);
}

/// (b) Rapid flip-through to the end: every screen in the book got a dwell
/// row at a distinct cfi (progress and "screens visited" both read as
/// 100%), but all of them were skimmed far faster than this reader's own
/// established pace. None count as normal-pace, so coverage is 0% and the
/// gate must not open — "宁可漏标，不可错标".
#[test]
fn rapid_flip_through_to_the_end_does_not_auto_finish() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    // A different book establishes this reader's normal ~200 wpm baseline —
    // `reader_median_wpm` is a global, cross-book baseline by design (the
    // reader's own median, not a per-book one), and it must not be skewed
    // by the very screens being judged against it.
    insert_book_with_ts(&db, "baseline", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..400 {
        insert_dwell(
            &db,
            "baseline",
            &format!("baseline-cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    // Flipped through the whole book in ~1s per screen — ~12,000 wpm,
    // roughly 60x this reader's own median. Still 100 distinct cfis, so
    // this book's own average word_count (used for the denominator) reads
    // as 200 regardless of the pace they were read at.
    for i in 0..100 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            24_000_000 + i * 1_000,
            200,
            1_000,
        );
    }
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 100, Some("epubcfi(/6/999!)"), &db, &sync).unwrap();

    assert!(
        !auto_finished,
        "100% of screens visited but 0% at normal pace must not auto-finish"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

/// (c) Direct jump to the last page: only a handful of screens actually
/// opened got a dwell row (kept at the 5-sample floor
/// `estimate_total_book_screens` needs to trust this book's own average
/// word_count, so the denominator is genuinely book-scale rather than "no
/// denominator yet") — the untouched rest of the book was never recorded,
/// so coverage stays near zero.
#[test]
fn jumping_straight_to_the_last_page_does_not_auto_finish() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..5 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    // avg word_count = 200 from those same 5 screens, so total_tokens =
    // 20_000 still derives a 100-screen book — 5 of 100 is nowhere near 80%.
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 100, Some("epubcfi(/6/999!)"), &db, &sync).unwrap();

    assert!(
        !auto_finished,
        "5 of 100 screens is nowhere near the 80% coverage floor"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

/// (d) Cross-device insufficient coverage: this device only has local dwell
/// rows for the fraction of the book read here — the rest was read on
/// another device, whose per-screen history never synced (by design, see
/// docs/impls/archive/reading-flow-decisions-2026-08-06.md §2.2). Progress itself
/// did sync, so it can legitimately read 97%, but this device's own
/// coverage falls short and must not be worked around.
#[test]
fn cross_device_reading_leaves_local_coverage_short() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..40 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 97, Some("epubcfi(/6/8!)"), &db, &sync).unwrap();

    assert!(
        !auto_finished,
        "40 of 100 screens locally is well under the 80% floor"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

/// Already-`finished` books must never be re-evaluated — reopening a
/// finished book to look something up must not restage the finished pair a
/// second time, even when every gate would otherwise be satisfied.
#[test]
fn an_already_finished_book_is_not_re_evaluated() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "finished", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..100 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 100, Some("epubcfi(/6/999!)"), &db, &sync).unwrap();

    assert!(!auto_finished);
    let promotions = queued_events(&db)
        .into_iter()
        .filter(|(kind, _)| kind == "book.status.set")
        .count();
    assert_eq!(
        promotions, 0,
        "an already-finished book must not republish the finished transition"
    );
}

/// Bug 1 regression — "读完第一章然后拖到末尾": chapter 1 was read properly
/// (20 distinct screens at normal pace), then the reader dragged the
/// progress bar straight to the end without opening anything else. Before
/// the fix, the denominator was `view.renderer?.pages` — foliate's
/// *current-chapter* page count, rebuilt on every chapter load — so landing
/// on a short back-chapter (e.g. a 3-page "about the author" section) after
/// the drag made 20 normal-pace screens clear `3 * 0.8 = 2.4` and wrongly
/// auto-finish. `estimate_total_book_screens` derives a whole-book total
/// instead (a 300-screen book here), so 20 of 300 (~6.7%) must not clear
/// the 80% floor.
#[test]
fn finishing_chapter_one_then_dragging_to_the_end_does_not_auto_finish() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..20 {
        insert_dwell(
            &db,
            "b1",
            &format!("ch1-cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    // avg word_count = 200; total_tokens = 60_000 derives a 300-screen book —
    // the whole-book scale a chapter-scoped denominator could never see.
    insert_done_book_difficulty(&db, "b1", 60_000);

    let auto_finished =
        do_update_reading_progress("b1", 100, Some("epubcfi(/6/999!)"), &db, &sync).unwrap();

    assert!(
        !auto_finished,
        "20 of an estimated 300 whole-book screens must not clear the 80% floor, \
         even though it was every screen of the chapter last opened"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

/// Bug 2 regression — "前三章重读四遍然后跳末尾": the first 60 screens (the
/// first three chapters) were each dwelt on four times over — 240 dwell
/// rows, but only 60 distinct cfis — then the reader jumped straight to the
/// end without reading the rest. Before the fix the numerator counted
/// `reading_screen_dwells` *rows*, not distinct screens: 240 rows against
/// this same 300-screen denominator clears `300 * 0.8 = 240` exactly. The
/// fixed numerator (`count_normal_pace_screens`, deduped by cfi) reads only
/// 60, nowhere near the floor.
#[test]
fn rereading_early_chapters_four_times_then_jumping_to_the_end_does_not_auto_finish() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    let mut started_at = 1000;
    for _pass in 0..4 {
        for i in 0..60 {
            insert_dwell(&db, "b1", &format!("cfi-{i}"), started_at, 200, 60_000);
            started_at += 60_000;
        }
    }
    // 240 rows, avg word_count still 200 (every row shares the same
    // word_count) -> total_tokens = 60_000 derives the same 300-screen book.
    insert_done_book_difficulty(&db, "b1", 60_000);

    let auto_finished =
        do_update_reading_progress("b1", 100, Some("epubcfi(/6/999!)"), &db, &sync).unwrap();

    assert!(
        !auto_finished,
        "60 distinct screens reread 4x over is 240 rows but only 60 of an estimated \
         300 screens — the old row-counting numerator would have wrongly cleared \
         300 * 0.8 = 240 here"
    );
    assert_eq!(stored_status(&db, "b1"), "reading");
}

/// Bug 3 regression — the finished pair must survive a peer's replay
/// intact. `do_mark_finished` (reached here through the auto-finish path)
/// used to publish `book.status.set` and `book.progress.set` inside one
/// `with_tx` call sharing a single timestamp; a peer merging both events at
/// once could only ever apply whichever one `replay.rs`'s random same-
/// `(ts,device)` tiebreak picked first, silently dropping the other and
/// leaving `status=reading, progress=0` even though this device's own row
/// was fully correct. This replays the two queued `_pending_publish`
/// entries through the same merge path a peer would use and asserts BOTH
/// land — the fix (two sequential transactions, each stamped by its own
/// logical timestamp, taken under the write lock) removes the tie by giving the events
/// distinct, strictly increasing timestamps instead of leaving the outcome
/// to an unordered tiebreak.
#[test]
fn auto_finish_pair_survives_peer_replay() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    sync.set_should_queue(true);

    for i in 0..100 {
        insert_dwell(
            &db,
            "b1",
            &format!("cfi-{i}"),
            1000 + i * 60_000,
            200,
            60_000,
        );
    }
    insert_done_book_difficulty(&db, "b1", 20_000);

    let auto_finished =
        do_update_reading_progress("b1", 97, Some("epubcfi(/6/8!)"), &db, &sync).unwrap();
    assert!(auto_finished);

    // `queued_events` only surfaces (type, payload) — the timestamp each
    // event was stamped with lives in `_pending_publish.ts`, a separate
    // column, so it's read directly here rather than through that helper.
    let outbox = queued_events_with_ts(&db);
    let status_event = outbox
        .iter()
        .find(|(kind, _, _)| kind == "book.status.set")
        .unwrap();
    let progress_event = outbox
        .iter()
        .find(|(kind, _, _)| kind == "book.progress.set")
        .unwrap();

    // The two events must NOT share a timestamp — that shared timestamp is
    // exactly what let a peer's tiebreak drop one of them. Distinct,
    // strictly increasing timestamps are what make the merge deterministic.
    let status_ts = status_event.2;
    let progress_ts = progress_event.2;
    assert_ne!(
        status_ts, progress_ts,
        "the finished pair must carry distinct timestamps, or a peer's same-(ts,device) \
         tiebreak can drop either half of it"
    );

    assert!(
        status_ts < progress_ts,
        "do_mark_finished publishes status, then progress"
    );

    // Simulate a peer merging both events the way `replay.rs` actually
    // delivers them — `all_events.sort_by(|a, b| (a.ts, &a.device, &a.id)...)`
    // (see `sync/replay.rs`), i.e. strictly in ascending `ts` order, which is
    // exactly what distinct timestamps make well-defined. Before the fix,
    // both events shared one `ts`, so this ordering wasn't determined by
    // `ts` at all — a random UUID tiebreak on the *third* sort key decided
    // which one a peer applied first, and thanks to the shared per-row
    // `updated_at`/`updated_by_device` columns, whichever applied second
    // then read as "stale" against the row the first one had just bumped
    // forward and was silently dropped.
    let (peer_dir, peer_db) = setup();
    insert_book_with_ts(&peer_db, "b1", "reading", 1000);
    {
        let conn = peer_db.conn.lock().unwrap();
        conn.execute(
            "UPDATE books SET progress = 97, updated_at = 1000, updated_by_device = 'dev-A' \
             WHERE id = 'b1'",
            [],
        )
        .unwrap();
    }
    apply_book_status_event(&peer_db, "b1", status_ts, "dev-A", &status_event.1);
    apply_book_progress_event(&peer_db, "b1", progress_ts, "dev-A", &progress_event.1);

    let (peer_status, peer_progress): (String, i32) = peer_db
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT status, progress FROM books WHERE id = 'b1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        peer_status, "finished",
        "peer must land on 'finished', not fall back to 'reading'"
    );
    assert_eq!(
        peer_progress, 100,
        "peer must land on progress 100, not lose it to the other event"
    );
    drop(peer_dir);
}

/// The book-progress half of `sync::merge`'s real LWW apply
/// (`apply_book_progress` in `sync/merge.rs`), copied verbatim rather than
/// reimplemented — the exact WHERE clause is the thing this regression
/// depends on, so it must be the production one, not a hand-derived
/// equivalent that could get the tiebreak direction backwards.
fn apply_book_progress_event(
    db: &Db,
    book_id: &str,
    ts: i64,
    device: &str,
    payload: &serde_json::Value,
) {
    let progress = payload["progress"].as_i64().unwrap();
    let cfi = payload["cfi"].as_str();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books
             SET progress = ?1, current_cfi = ?2, updated_at = ?3, updated_by_device = ?4
             WHERE id = ?5
               AND (updated_at < ?3 OR (updated_at = ?3 AND updated_by_device < ?4))",
            params![progress, cfi, ts, device, book_id],
        )
        .unwrap();
}

/// See `apply_book_progress_event` — the `status` half, copied from
/// `apply_book_status` in `sync/merge.rs`.
fn apply_book_status_event(
    db: &Db,
    book_id: &str,
    ts: i64,
    device: &str,
    payload: &serde_json::Value,
) {
    let status = payload["status"].as_str().unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE books
             SET status = ?1, updated_at = ?2, updated_by_device = ?3
             WHERE id = ?4
               AND (updated_at < ?2 OR (updated_at = ?2 AND updated_by_device < ?3))",
            params![status, ts, device, book_id],
        )
        .unwrap();
}
/// Deleting a book must remove every file it owns. A converted book (MOBI in,
/// EPUB out) keeps its reader artifact under `local/prepared/` — the text
/// pipeline's files are already cleaned up by `delete_book`, and the converted
/// EPUB was the one left behind.
#[test]
fn delete_book_removes_the_converted_epub_artifact() {
    let (dir, db) = setup();
    insert_book(&db, "cv-del", "mobi");
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE books SET source_format = 'mobi', render_format = 'epub',
                 source_file_path = file_path, source_sha256 = 'hash',
                 conversion_version = ?1, preparation_state = 'ready'
             WHERE id = 'cv-del'",
            params![CONVERSION_VERSION],
        )
        .unwrap();
    }
    let local_dir = db.local_data_dir().unwrap();
    let artifact = super::convert_prepare::converted_document_path(&local_dir, "cv-del");
    std::fs::create_dir_all(artifact.parent().unwrap()).unwrap();
    std::fs::write(&artifact, b"PK\x03\x04epub").unwrap();

    let app = tauri::test::mock_app();
    assert!(app.manage(db));
    assert!(app.manage(SyncWriter::new("dev-A".into())));
    assert!(app.manage(crate::LocalDir(local_dir.clone())));

    super::mutate::delete_book(
        "cv-del".into(),
        None,
        app.state::<Db>(),
        app.state::<SyncWriter>(),
        app.state::<crate::LocalDir>(),
        app.handle().clone(),
    )
    .unwrap();

    assert!(
        !artifact.exists(),
        "converted EPUB left on disk after deleting the book: {}",
        artifact.display()
    );
    let _ = dir;
}

/// A page turn far from the end must not pay for the auto-finish coverage
/// queries (a full scan of every dwell row the reader ever recorded). With
/// the dwell table gone, a save at 50% must still succeed because it never
/// touches it; at 97% the same save reaches the queries and fails.
#[test]
fn progress_save_below_finish_floor_skips_coverage_queries() {
    let (_dir, db) = setup();
    insert_book_with_ts(&db, "b1", "reading", 1000);
    let sync = SyncWriter::new("dev-A".into());
    insert_done_book_difficulty(&db, "b1", 20_000);
    db.conn
        .lock()
        .unwrap()
        .execute("DROP TABLE reading_screen_dwells", [])
        .unwrap();

    let finished = do_update_reading_progress("b1", 50, Some("epubcfi(/6/8!)"), &db, &sync)
        .expect("a mid-book save must not touch reading_screen_dwells");
    assert!(!finished);
    let progress: i32 = db
        .reader()
        .query_row("SELECT progress FROM books WHERE id = 'b1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(progress, 50);

    assert!(
        do_update_reading_progress("b1", 97, Some("epubcfi(/6/9!)"), &db, &sync).is_err(),
        "at the finish floor the coverage check still runs"
    );
}

/// What a library page costs with and without inline covers, and what one
/// manual-order drag costs on a large library.
/// Run with `cargo test --release library_list_cost -- --ignored --nocapture`.
#[test]
#[ignore = "benchmark"]
fn library_list_cost_benchmark() {
    let (_dir, db) = setup();
    for i in 0..2_000 {
        insert_book_with_ts(&db, &format!("b{i}"), "reading", 1000 + i);
    }
    {
        let conn = db.conn.lock().unwrap();
        let cover: Vec<u8> = (0..300_000).map(|b| (b * 7) as u8).collect();
        conn.execute("UPDATE books SET cover_data = ?1", params![cover])
            .unwrap();
    }
    let time = |f: &mut dyn FnMut()| {
        let started = std::time::Instant::now();
        for _ in 0..10 {
            f();
        }
        started.elapsed().as_secs_f64() * 1e3 / 10.0
    };
    let mut bytes = 0;
    let with_covers = time(&mut || {
        let page = super::query::query_books(&db, None, None, None, None, 20).unwrap();
        bytes = serde_json::to_string(&page).unwrap().len();
    });
    let lite = time(&mut || {
        let books = super::query::query_books_lite(&db, None, None, None, 20).unwrap();
        serde_json::to_string(&books).unwrap();
    });
    let drag = time(&mut || {
        super::query::move_book_in_manual_order(&db, "b5", "b1500", false, false).unwrap();
    });
    eprintln!(
        "library: 20-book page with covers {with_covers:.1} ms ({} KB JSON), without {lite:.2} ms; manual-order drag over 2000 books {drag:.1} ms",
        bytes / 1024
    );
}

/// A MOBI and an AZW3 made by Calibre from a public EPUB come in under the
/// title, author and cover they carry, not their file name, "Unknown Author"
/// and no cover (2026-12-05). With Calibre present the import is a
/// conversion book; the metadata comes from the MOBI either way. The sample's
/// own cover is an SVG, which Calibre does not make a MOBI cover of, so the
/// test hands it a JPEG one (`--cover`), as a Kindle book has.
///
/// Needs Calibre's `ebook-convert` where Lantern looks for it, and
/// `LANTERN_TEST_EPUB`:
/// `LANTERN_TEST_EPUB=… cargo test --lib calibre_ -- --ignored --nocapture`
#[test]
#[ignore = "needs Calibre's ebook-convert and LANTERN_TEST_EPUB"]
fn calibre_mobi_and_azw3_import_with_their_own_title_author_and_cover() {
    let source_epub = std::path::PathBuf::from(
        std::env::var("LANTERN_TEST_EPUB").expect("LANTERN_TEST_EPUB names a public EPUB"),
    );
    let calibre = super::convert_prepare::detect_ebook_convert()
        .expect("Calibre's ebook-convert is installed");
    let expected = crate::epub::extract_metadata(&source_epub).unwrap();
    let work = TempDir::new().unwrap();
    let cover_jpeg = work.path().join("cover.jpg");
    image::RgbImage::from_pixel(300, 450, image::Rgb([120, 160, 200]))
        .save_with_format(&cover_jpeg, image::ImageFormat::Jpeg)
        .unwrap();
    for name in ["some file name.mobi", "another file name.azw3"] {
        let made = work.path().join(name);
        let status = std::process::Command::new(&calibre)
            .arg(&source_epub)
            .arg(&made)
            .arg("--cover")
            .arg(&cover_jpeg)
            .stdout(std::process::Stdio::null())
            .status()
            .expect("Calibre's ebook-convert starts");
        assert!(status.success(), "EPUB to {name}");

        let meta = super::mobi_meta::extract_metadata(&made).expect("Calibre's output is readable");
        assert_eq!(meta.title.as_deref(), Some(expected.title.as_str()), "{name}");
        assert_eq!(meta.author.as_deref(), Some(expected.author.as_str()), "{name}");
        let cover = meta.cover_data.expect("Calibre writes the cover");
        assert!(cover.starts_with(&[0xFF, 0xD8, 0xFF]), "{name}: a JPEG cover");

        let (_dir, db) = setup();
        let sync = SyncWriter::new("dev-A".into());
        let Imported::New(book) = do_import_from_path(made.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("{name}: a new file came in as a book already on the shelf");
        };
        assert_eq!(book.title, expected.title, "{name}");
        assert_eq!(book.author, expected.author, "{name}");
        assert!(book.has_cover, "{name}: the cover is stored");
    }
}
