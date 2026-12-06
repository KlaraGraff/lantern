# Index MOBI / AZW3 books from their converted EPUB

Status: shipped behind a switch, **off by default** (2026-12). Owes one decision:
whether to turn it on by default, after the checks in [Before it goes on by
default](#before-it-goes-on-by-default).

From the 2026-12-05 audit, item 13. A MOBI-family book imported on a computer
with Calibre is converted to EPUB and read as that EPUB, but the grounding index
kept reading the original MOBI and recorded the book `unsupported`. Discussion,
X-Ray and spoiler protection therefore saw only the page on screen, and the index
manager said the format could not be indexed. The conversion had always queued
an index build (`convert_prepare.rs`), which then refused the book.

## What changes

- **The switch.** `ai_index_converted_books` in the `settings` table, `"true"` to
  turn it on; anything else, or no row, is off. Device-local on purpose (not in
  `sync::events::is_syncable_setting`): the file it reads is a per-device
  conversion, and a device without Calibre has nothing to index. The row is
  *Index MOBI / AZW3 books too* in Settings › Advanced › Search model, desktop
  only (`platform.hasFormatConvert`), and only where Calibre's `ebook-convert`
  is found (`book_conversion_available`, the same places a conversion looks,
  `platform/calibre.rs`) or the switch is already on, so it can be turned off.
- **The source.** `grounding::source::resolve_grounding_source` is the one place
  the index asks where a book's text is: `resolve_readable_source` with the switch
  on (a conversion book is read from `local/prepared/<id>.converted.v<N>.epub`),
  `resolve_book_source` with it off (unchanged). `ensure_index` builds from it and
  `index::current_source_sha256` checks a built index against it, so a conversion
  book's index is recorded under, and compared with, the converted EPUB's own
  hash. Taking those from two places would make every index look stale and
  schedule a rebuild on every question.
- **Flipping it.** The settings row saves the value, then calls
  `ai_reindex_converted_books`, which runs `ensure_index` for every conversion
  book. Without that the switch would never reach books already in the library:
  their `unsupported` rows are final to both the library-wide run and a
  discussion turn. Local work only, no model call.
- **Turning it off** puts the books back to `unsupported` and deletes their chunks
  (vectors are parked for reuse, as on any rebuild), so the library-wide quote
  search (`quotes::matching_chunks_all_books`, which does not look at the state
  row) stops finding them. With the switch off the behaviour is what it was.
- **Spoiler protection** needs nothing new: the reader renders the same converted
  EPUB, so the saved CFI's spine step and the index's `section_index` count the
  same spine.
- The open-book card's sentence for an unreadable format no longer claims MOBI
  needs converting before it can be measured (difficulty has read the converted
  EPUB since `resolve_readable_source` was added).

## Verified

- Unit tests: `source.rs` (the switch picks the source, needs the conversion to
  exist on this device, leaves readable formats alone), `index.rs` (off is
  unsupported; on builds from the EPUB, reads as current, and a second pass does
  nothing; off again empties the index), `convert_prepare.rs` (which books count
  as conversion books).
- Against a real Calibre (7.6, Linux), `cargo test --lib calibre_ -- --ignored`
  with `LANTERN_TEST_EPUB` set to Pride and Prejudice from the release
  `test-assets-v1`: the EPUB is made into a MOBI, imported, converted by the
  production converter, and indexed by the conversion's own follow-up —
  `unsupported` with the switch off; with it on, 613 chunks over 67 sections,
  ready under the converted file's hash; a whole-book question retrieved at the
  discussion budget reaches the last chapter; with spoiler protection on and the
  reading position in the fourth spine item nothing later comes back; off again,
  `unsupported` with no chunks.

## Before it goes on by default

- Try it on real MOBI and AZW3 files (KF8, older Mobipocket, books with many
  small spine files) and look at chunk counts and section titles in the index
  manager.
- Section and book summaries are synced and keyed by the index's source hash.
  Calibre's output is not byte-identical between machines (or Calibre versions),
  so a summary written on one Mac reads as stale on another and is written again
  there if summaries are generated on both. Decide whether that is acceptable or
  whether conversion books should key summaries by something every device
  shares.
- The open card and the index manager still treat a MOBI read without Calibre as
  unreadable; nothing here changes that.
