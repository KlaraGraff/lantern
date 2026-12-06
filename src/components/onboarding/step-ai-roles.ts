/**
 * Which model does which job when onboarding step 3 adds models (12-06,
 * second batch H2).
 *
 * - One model: it does everything. 查词和解释 is left empty, which means
 *   「跟讨论一样」, so changing the discussion model later carries lookups
 *   with it.
 * - Several: the cheapest does 查词和解释 and 后台整理 — the many small jobs —
 *   and the dearest of the rest does 讨论. The reader can change either on
 *   the spot.
 */
import { ROLE_SETTING_KEY } from "../settings/ai-roles.ts";
import { DISCUSSION_TURN, LOOKUP, cheapestModel, estimateYuan } from "../settings/ai-prices.ts";

export interface StepAiRoles {
  /** 查词和解释 and 后台整理. */
  cheap: string;
  /** 讨论. */
  discussion: string;
}

/** The starting split for `picked` (model ids, in the order shown), or `null` with fewer than two. */
export function defaultRoles(picked: readonly string[]): StepAiRoles | null {
  if (picked.length < 2) return null;
  const cheap = cheapestModel(picked, LOOKUP) ?? picked[0];
  const rest = picked.filter((id) => id !== cheap);
  let discussion = rest[0];
  let dearest = estimateYuan(discussion, DISCUSSION_TURN, 1) ?? -Infinity;
  for (const id of rest.slice(1)) {
    const yuan = estimateYuan(id, DISCUSSION_TURN, 1) ?? -Infinity;
    if (yuan > dearest) {
      discussion = id;
      dearest = yuan;
    }
  }
  return { cheap, discussion };
}

/** Keep a split valid as ticks change: a model no longer ticked gives way to the default. */
export function reconcileRoles(current: StepAiRoles | null, picked: readonly string[]): StepAiRoles | null {
  const fallback = defaultRoles(picked);
  if (!fallback) return null;
  if (!current) return fallback;
  const cheap = picked.includes(current.cheap) ? current.cheap : fallback.cheap;
  const discussion = picked.includes(current.discussion) ? current.discussion : fallback.discussion;
  return { cheap, discussion };
}

/**
 * The three role settings to write, given the profile id each model became.
 * Every key is written, so a reader who went back and redid the step does not
 * keep a choice from the first time.
 */
export function roleSettings(
  profileIdOf: (model: string) => string,
  picked: readonly string[],
  roles: StepAiRoles | null,
): Record<string, string> {
  if (picked.length === 0) return {};
  if (picked.length === 1 || !roles) {
    const only = profileIdOf(picked[0]);
    return {
      [ROLE_SETTING_KEY.discussion]: only,
      [ROLE_SETTING_KEY.lookup]: "",
      [ROLE_SETTING_KEY.background]: only,
    };
  }
  const cheap = profileIdOf(roles.cheap);
  return {
    [ROLE_SETTING_KEY.discussion]: profileIdOf(roles.discussion),
    [ROLE_SETTING_KEY.lookup]: cheap,
    [ROLE_SETTING_KEY.background]: cheap,
  };
}
