import { useCallback, useState } from "react";

/**
 * How many rows of an already-loaded list to mount, for lists long enough that
 * mounting every row makes each keystroke and click re-render thousands of
 * nodes. Starts at `step` and grows by `step` each time `showMore` runs (wire
 * it to a `LoadMoreSentinel` at the end of the list). Back to `step` whenever
 * `resetKey` changes — pass the search/filter/sort state, not the data, so an
 * edit to one row does not collapse a list the reader has scrolled far into.
 *
 * `showMore` changes identity with every step on purpose: `LoadMoreSentinel`
 * re-observes on that change, which is what keeps a tall window filling.
 */
export function useRenderLimit(resetKey: string, step = 60) {
  const [state, setState] = useState({ key: resetKey, limit: step });
  const limit = state.key === resetKey ? state.limit : step;
  const showMore = useCallback(() => setState({ key: resetKey, limit: limit + step }), [resetKey, limit, step]);
  return { limit, showMore };
}

/**
 * The first `limit` entries of a grouped list, in group order. Each group comes
 * back whole beside the entries to mount, so a group header can still show its
 * full count while only part of it is on screen.
 */
export function limitGroupedEntries<G extends { entries: readonly unknown[] }>(
  groups: readonly G[],
  limit: number,
): { shown: { group: G; entries: G["entries"] }[]; truncated: boolean } {
  const shown: { group: G; entries: G["entries"] }[] = [];
  let left = limit;
  for (const group of groups) {
    if (left <= 0) return { shown, truncated: true };
    const entries = group.entries.length <= left ? group.entries : group.entries.slice(0, left);
    shown.push({ group, entries });
    left -= entries.length;
    if (entries.length < group.entries.length) return { shown, truncated: true };
  }
  return { shown, truncated: false };
}
