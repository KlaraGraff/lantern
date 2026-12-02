import { convertFileSrc } from "@tauri-apps/api/core";

interface CoverFields {
  cover_thumb?: string | null;
  cover_data?: string | null;
}

/**
 * Where a book's cover image loads from. The shelf receives only the address
 * of a small local thumbnail (`cover_thumb`) and the webview loads it lazily;
 * `cover_data` is the inline fallback, filled only when a caller asks
 * `list_books`/`get_book` for `fullCover`. `null` means show the title.
 */
export function bookCoverSrc(book: CoverFields): string | null {
  if (book.cover_thumb) return convertFileSrc(book.cover_thumb);
  return book.cover_data ?? null;
}

/** Payload of `cover-thumbs-ready`: thumbnails a background backfill wrote. */
export interface CoverThumbReady {
  id: string;
  path: string;
}

export const COVER_THUMBS_READY_EVENT = "cover-thumbs-ready";

/** `books` with the newly written thumbnails filled in; the same array when none applies. */
export function withCoverThumbs<T extends { id: string } & CoverFields>(books: T[], ready: CoverThumbReady[]): T[] {
  const paths = new Map(ready.map((r) => [r.id, r.path]));
  if (!books.some((book) => paths.has(book.id))) return books;
  return books.map((book) => (paths.has(book.id) ? { ...book, cover_thumb: paths.get(book.id) } : book));
}
