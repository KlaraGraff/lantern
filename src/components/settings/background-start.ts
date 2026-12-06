import { knownModel } from "./ai-prices.ts";
import { BOOK_JOB_USE, bookCostYuan } from "./auto-analysis-cost.ts";

interface ProfileLike {
  id: string;
  model: string;
  enabled: boolean;
}

const ALL_JOBS = Object.keys(BOOK_JOB_USE);

/**
 * Which model the card offers first: the one already writing this reader's
 * summaries (H1a leaves it in place), else Luna if it is in the list, else
 * the cheapest model Lantern knows the price of, else the first.
 */
export function preselectBackground(profiles: ProfileLike[], summaryProfileId: string | undefined): string | null {
  const usable = profiles.filter((profile) => profile.enabled);
  if (summaryProfileId && usable.some((profile) => profile.id === summaryProfileId)) return summaryProfileId;
  const luna = usable.find((profile) => knownModel(profile.model)?.id === "gpt-6-luna");
  if (luna) return luna.id;
  const priced = usable
    .map((profile) => ({ profile, yuan: bookCostYuan(profile.model, ALL_JOBS) }))
    .filter((entry): entry is { profile: ProfileLike; yuan: number } => entry.yuan !== null)
    .sort((a, b) => a.yuan - b.yuan);
  return priced[0]?.profile.id ?? usable[0]?.id ?? null;
}
