import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { bookCoverSrc } from "../../utils/book-cover";

export interface BookMeta {
  title: string;
  author: string;
  cover: string | null;
}

/**
 * Author and cover for a group heading. The list rows only carry a book's id
 * and title, so each heading asks for the rest once; the answer is kept for
 * the session, because the two pages remount on every visit and a heading
 * that blinks from a letter to a cover each time would be worse than one that
 * is a visit out of date after a cover change.
 *
 * A book that is gone (deleted, or never synced to this device) answers with
 * an error; the heading then keeps its letter tile and no author line.
 */
const cache = new Map<string, Promise<BookMeta | null>>();

interface BookRow {
  title?: string | null;
  author?: string | null;
  cover_thumb?: string | null;
  cover_data?: string | null;
}

function load(bookId: string): Promise<BookMeta | null> {
  let pending = cache.get(bookId);
  if (!pending) {
    pending = invoke<BookRow>("get_book", { id: bookId })
      .then((book) => ({ title: book?.title?.trim() ?? "", author: book?.author?.trim() ?? "", cover: book ? bookCoverSrc(book) : null }))
      .catch(() => null);
    cache.set(bookId, pending);
  }
  return pending;
}

export function useBookMeta(bookId: string | null): BookMeta | null {
  const [meta, setMeta] = useState<{ id: string; meta: BookMeta | null } | null>(null);
  useEffect(() => {
    if (!bookId) return;
    let live = true;
    void load(bookId).then((value) => { if (live) setMeta({ id: bookId, meta: value }); });
    return () => { live = false; };
  }, [bookId]);
  return meta && meta.id === bookId ? meta.meta : null;
}
