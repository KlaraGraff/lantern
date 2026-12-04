/**
 * Large-title collapse: a page marks its big heading `data-large-title`, and
 * once that heading has scrolled off the top a compact title takes its place in
 * a bar pinned to the top of the window. One mechanism for every page.
 */
export const LARGE_TITLE_ATTR = "data-large-title";

/** The heading counts as collapsed only when it left through the TOP; a page
 *  that has not laid out yet (or sits below the fold) must not show a bar.
 *  Nor must one that is not rendered at all: a hidden workspace's heading
 *  measures 0×0 at the origin, which otherwise reads as "scrolled off". */
export function isTitleCollapsed(entry: { isIntersecting: boolean; top: number; bottom: number }): boolean {
  return !entry.isIntersecting && entry.bottom <= 0 && entry.bottom > entry.top;
}

/** The page's heading: the first marked one that is actually rendered. Every
 *  visited workspace stays mounted behind `<Activity mode="hidden">`
 *  (display: none), so the first in document order can be a hidden one. */
export function findLargeTitle(root: ParentNode): Element | null {
  for (const el of root.querySelectorAll(`[${LARGE_TITLE_ATTR}]`)) {
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}
