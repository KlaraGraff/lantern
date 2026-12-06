/**
 * Whether the book's summaries are written on their own. Dependency-free so
 * the chat hook can read it without pulling in the event plumbing; the switch
 * itself is flipped through `auto-analysis-switch.ts` like every other job's.
 */

/** `ai::grounding::summarize::BOOK_SUMMARY_JOB_ID`. */
export const BOOK_SUMMARY_JOB_ID = "book_summary";

/** The switch the summaries had before they joined the job list (until 4.0). */
export const LEGACY_SUMMARIES_AUTO_KEY = "ai_summaries_auto";

/**
 * Whether the first discussion in a book writes its summaries on its own —
 * `is_enabled` in `commands/auto_analysis.rs` for `book_summary`, read from a
 * settings snapshot: the job's own switch when written, else the old setting,
 * else on.
 */
export function bookSummaryAutoEnabled(settings: Record<string, string | undefined>): boolean {
  const own = settings[`auto_analysis_enabled_${BOOK_SUMMARY_JOB_ID}`];
  if (own === "true") return true;
  if (own === "false") return false;
  return settings[LEGACY_SUMMARIES_AUTO_KEY] !== "false";
}
