import { invoke } from "@tauri-apps/api/core";
import { toBackendQuery } from "../reading-stats/tauri-adapter";

/** What the page can say about how long this book has been read for, and how
 *  much has been written on it. Both are side facts; neither blocks a render. */
export interface BookSideFacts {
  activeSeconds: number;
  marks: number;
}

/**
 * Two independent reads, each allowed to come back empty: a metric that
 * cannot be sourced shows as zero, and neither is a reason to fail the page.
 *
 * `marks` is one read of the same union the 划线笔记 page lists (`kind:
 * "mark"`, everything but looked-up words). That union already holds every
 * note — a note written on a highlight is folded into the highlight's row —
 * so it is never added to a separate note count.
 */
export async function loadBookSideFacts(bookId: string): Promise<BookSideFacts> {
  const [activeSeconds, marks] = await Promise.all([
    invoke<{ overview: { totalActiveSeconds: number } }>("get_reading_stats_dashboard", {
      query: toBackendQuery({ range: "all", bookId }),
    }).then((value) => value.overview.totalActiveSeconds).catch(() => 0),
    invoke<{ total: number }>("list_annotations", { bookId, kind: "mark", limit: 1 })
      .then((value) => value.total).catch(() => 0),
  ]);
  return { activeSeconds, marks };
}
