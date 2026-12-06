/**
 * What the automatic jobs cost over one whole book, and how the checklist
 * groups them.
 *
 * The figures are a measurement, not a guess: `src-tauri/src/commands/
 * book_cost_measure.rs` runs every book-sized job over *Pride and Prejudice*
 * (122 000 words, 65 sections) through the real prompts and router against a
 * fake provider (12-06, H3). Calls and input are exact; output follows the
 * stated rules in that file. Rerun it when a job's prompt or chunking changes
 * and copy the numbers here.
 *
 * Money is only ever a rough sum at a recognised model's official price
 * (`ai-prices.ts`); a model Lantern does not recognise gets token counts.
 */

import { CNY_PER_USD, knownModel } from "./ai-prices.ts";

export interface BookTokenUse {
  /** Every input token sent, cached or not. */
  input: number;
  /** The part of `input` a provider's prompt cache serves. */
  cachedInput: number;
  output: number;
}

/** One novel the size of *Pride and Prejudice*, per job, every chapter opened once. */
export const BOOK_JOB_USE: Readonly<Record<string, BookTokenUse>> = {
  grounding_context: { input: 2_320_260, cachedInput: 1_916_032, output: 24_520 },
  book_summary: { input: 191_799, cachedInput: 0, output: 13_913 },
  person_aliases: { input: 306, cachedInput: 0, output: 501 },
  pregloss: { input: 200_875, cachedInput: 0, output: 222_796 },
  sentence_gloss: { input: 203_361, cachedInput: 0, output: 112_340 },
  reading_review: { input: 141, cachedInput: 0, output: 390 },
};

/** Words in the measured book, for 「以 12 万词的小说计」. */
export const MEASURED_BOOK_WORDS = 122_428;

/**
 * The checklist's three groups, in the reader's words: what runs while
 * reading, what a discussion leans on, what is built up over time. A job id
 * this build does not list falls into the last group rather than vanishing —
 * a switch the reader cannot see is a switch they cannot turn off.
 */
export const CHECKLIST_GROUPS = [
  { id: "reading", jobs: ["pregloss", "sentence_gloss", "weave"] },
  { id: "discussion", jobs: ["book_summary", "grounding_context", "person_aliases"] },
  { id: "accumulated", jobs: ["reading_review", "followup_difficulty", "user_profile", "review_pile_curation"] },
] as const;

export type ChecklistGroupId = (typeof CHECKLIST_GROUPS)[number]["id"];

export function groupJobs<T extends { id: string }>(jobs: readonly T[]): [ChecklistGroupId, T[]][] {
  const placed = new Set<string>();
  const groups = CHECKLIST_GROUPS.map(({ id, jobs: ids }) => {
    const members = ids.flatMap((jobId) => jobs.filter((job) => job.id === jobId));
    members.forEach((job) => placed.add(job.id));
    return [id, members] as [ChecklistGroupId, T[]];
  });
  const rest = jobs.filter((job) => !placed.has(job.id));
  groups[groups.length - 1][1].push(...rest);
  return groups.filter(([, members]) => members.length > 0);
}

/** Tokens one book costs with these jobs on. */
export function bookTokens(enabledJobIds: Iterable<string>): BookTokenUse {
  const sum: BookTokenUse = { input: 0, cachedInput: 0, output: 0 };
  for (const id of enabledJobIds) {
    const use = BOOK_JOB_USE[id];
    if (!use) continue;
    sum.input += use.input;
    sum.cachedInput += use.cachedInput;
    sum.output += use.output;
  }
  return sum;
}

/**
 * Yuan one book costs with these jobs on, at `modelId`'s official peak price
 * with the measured cache hits, or `null` when Lantern does not know the model.
 */
export function bookCostYuan(modelId: string, enabledJobIds: Iterable<string>): number | null {
  const model = knownModel(modelId);
  if (!model) return null;
  const use = bookTokens(enabledJobIds);
  const fresh = use.input - use.cachedInput;
  const usd = (fresh * model.price.input + use.cachedInput * model.price.cachedInput + use.output * model.price.output) / 1_000_000;
  return usd * CNY_PER_USD;
}
