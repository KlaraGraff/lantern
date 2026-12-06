/**
 * The saved reading position the reader may restore, or `undefined` when it
 * no longer points into this book.
 *
 * A position outlives the file it was saved against: a CFI synced from
 * another device's conversion of the same MOBI, or from another edition.
 * foliate turns the section part into a spine index and, when that index is
 * past either end, its renderer silently does nothing, so the reader stayed
 * on a blank page with no error and no way back (2026-12-05). Checking the
 * section before restoring lets the reader open at the start instead; a bad
 * path inside a valid section only shows up while foliate restores it, and
 * the reader's open sequence retries from the start for that.
 */
export function restorableLocation(
  location: string | null | undefined,
  resolve: (target: string) => { index?: unknown } | null | undefined,
  sectionCount: number,
): string | undefined {
  if (!location) return undefined;
  let index: unknown;
  try {
    index = resolve(location)?.index;
  } catch {
    return undefined;
  }
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < sectionCount
    ? location
    : undefined;
}
