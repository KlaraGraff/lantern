/**
 * Large-title collapse: a page marks its big heading `data-large-title`, and
 * once that heading has scrolled off the top a compact title takes its place in
 * a bar pinned to the top of the window. One mechanism for every page.
 */
export const LARGE_TITLE_ATTR = "data-large-title";

/** The heading counts as collapsed only when it left through the TOP; a page
 *  that has not laid out yet (or sits below the fold) must not show a bar. */
export function isTitleCollapsed(entry: { isIntersecting: boolean; top: number; bottom: number }): boolean {
  return !entry.isIntersecting && entry.bottom <= 0;
}
