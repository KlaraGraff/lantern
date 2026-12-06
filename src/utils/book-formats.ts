/**
 * The book files Lantern imports, named the way readers know them.
 *
 * The backend decides what imports: `IMPORTABLE_BOOK_EXTENSIONS` in
 * src-tauri/src/commands/books/mod.rs, which is also the file picker's filter.
 * This list groups those extensions under one name each (md and markdown are
 * both Markdown) so a screen can say what it accepts without a hand-written
 * list that drifts: the 12-05 audit found onboarding offering 「EPUB · PDF · TXT」
 * on a desktop that also takes Markdown, HTML, MOBI, AZW3, FB2 and CBZ.
 * tests/book-formats.test.ts reads mod.rs and fails when the two disagree.
 *
 * Format names are names, not words: the same in every language.
 */

export interface BookFormat {
  /** What the reader calls it: EPUB, Markdown, AZW3. */
  readonly label: string;
  /** File extensions, lower case, without the dot. */
  readonly extensions: readonly string[];
  /**
   * Readable only after Calibre's `ebook-convert` turns it into EPUB, so a
   * platform without `hasFormatConvert` (no subprocess) does not import it.
   */
  readonly needsConvert?: true;
}

export const BOOK_FORMATS: readonly BookFormat[] = [
  { label: "EPUB", extensions: ["epub"] },
  { label: "PDF", extensions: ["pdf"] },
  { label: "TXT", extensions: ["txt"] },
  { label: "Markdown", extensions: ["md", "markdown"] },
  { label: "HTML", extensions: ["html", "htm"] },
  { label: "MOBI", extensions: ["mobi"], needsConvert: true },
  { label: "AZW3", extensions: ["azw", "azw3"], needsConvert: true },
  { label: "FB2", extensions: ["fb2", "fbz"] },
  { label: "CBZ", extensions: ["cbz"] },
];

/** The formats this platform imports, in display order. */
export function importableBookFormats(canConvert: boolean): BookFormat[] {
  return BOOK_FORMATS.filter((format) => canConvert || !format.needsConvert);
}

/** 「EPUB · PDF · TXT · …」, for a drop zone or an import hint. */
export function bookFormatList(canConvert: boolean): string {
  return importableBookFormats(canConvert).map((format) => format.label).join(" · ");
}
