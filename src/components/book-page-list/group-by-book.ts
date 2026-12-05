/**
 * The 笔记 and 讨论 pages read like a reader's own pages in each book: entries
 * gathered under the book they were made in, rather than one stream ordered
 * by date (`docs/impls` L1, the 「书页」 list).
 *
 * Groups keep the order of the list they are made from. Both pages read their
 * entries newest first, so a book's place is set by the last thing written in
 * it, and inside a book the newest entry comes first too — the same order the
 * pages paginate in, so "load more" only ever adds to the bottom of a group or
 * appends new groups, never reshuffles what is already on screen.
 *
 * Entries with no book (a discussion started outside any book, a passage kept
 * from a deleted book) go together in one group at the end.
 */
export interface BookGroup<T> {
  /** `null` is the group of entries with no book. */
  bookId: string | null;
  /** The book's title as the entries carry it; empty when none does. */
  title: string;
  items: T[];
}

export function groupByBook<T>(
  items: readonly T[],
  bookOf: (item: T) => { id: string | null | undefined; title: string | null | undefined },
): BookGroup<T>[] {
  const groups = new Map<string, BookGroup<T>>();
  let outside: BookGroup<T> | null = null;
  for (const item of items) {
    const { id, title } = bookOf(item);
    if (!id) {
      outside ??= { bookId: null, title: "", items: [] };
      outside.items.push(item);
      continue;
    }
    let group = groups.get(id);
    if (!group) {
      group = { bookId: id, title: title ?? "", items: [] };
      groups.set(id, group);
    } else if (!group.title && title) {
      group.title = title;
    }
    group.items.push(item);
  }
  const ordered = Array.from(groups.values());
  if (outside) ordered.push(outside);
  return ordered;
}
