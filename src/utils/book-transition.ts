import type { CSSProperties } from "react";

/**
 * The cover ↔ reader transitions (design v2 §6: 「封面长成阅读页」, and the
 * page shrinking back into its cover on the way out), both on
 * `view-transition-name: book`. The transitions themselves are started by the
 * router's history (`route-history.ts`, `route-motion.ts`); this file names
 * the two ends and reports when the reader route has painted.
 */
export const BOOK_TRANSITION_NAME = "book";

/** Worn by whatever the reader route paints first: the lazy-chunk fallback, then its loading screen. */
export const BOOK_TRANSITION_TARGET: CSSProperties = { viewTransitionName: BOOK_TRANSITION_NAME };

let namedCover: HTMLElement | null = null;

/**
 * Marks the cover the next transition grows out of. Only one element may carry
 * the name at a time — two abort the transition — so naming one clears the last.
 */
export function nameBookCover(cover: HTMLElement | null): void {
  if (namedCover && namedCover !== cover) namedCover.style.viewTransitionName = "";
  namedCover = cover;
  if (cover) cover.style.viewTransitionName = BOOK_TRANSITION_NAME;
}

/**
 * Name the reader for `book-close`: the page about to shrink back into its
 * cover. The reader's shell carries `data-reader-shell`.
 */
export function nameReaderPage(): void {
  nameBookCover(document.querySelector<HTMLElement>("[data-reader-shell]"));
}

/**
 * Name the cover of `bookId` that is on screen now, for `book-close` to land
 * on. Returns whether one was found: a shelf that has scrolled the book out of
 * view, or a workspace without covers, leaves the page nothing to shrink into.
 */
export function nameCoverOf(bookId: string): boolean {
  const covers = document.querySelectorAll<HTMLElement>(`[data-book-cover="${CSS.escape(bookId)}"]`);
  for (const cover of covers) {
    const box = cover.getBoundingClientRect();
    if (box.width > 0 && box.bottom > 0 && box.top < window.innerHeight) {
      nameBookCover(cover);
      return true;
    }
  }
  nameBookCover(null);
  return false;
}
