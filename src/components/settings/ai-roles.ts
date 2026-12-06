/**
 * The three jobs a model is chosen for on the 模型 page (12-06, second batch
 * H1): 讨论, 查词和解释, 后台整理. Each has its own setting; the backend routes
 * by the same keys (`ai/router.rs`, `role_profile_id`).
 *
 * - 讨论 (`AiRequestPurpose::Chat`) keeps the old 「阅读时回答」 key, so an
 *   upgrade changes nothing about which model answers.
 * - 查词和解释 (`Utility`) is new. Empty means 「跟讨论一样」, which is what
 *   every existing install did before the key existed.
 * - 后台整理 (`BackgroundUtility`, `BackgroundAnalysis`) keeps its key and
 *   takes over the old 索引摘要 choice. Empty still means nothing runs.
 */
import type { TokenUse } from "./ai-prices.ts";
import { BOOK_BACKGROUND, DISCUSSION_TURN, LOOKUP } from "./ai-prices.ts";

export type AiRole = "discussion" | "lookup" | "background";

export const AI_ROLES: readonly AiRole[] = ["discussion", "lookup", "background"];

export const ROLE_SETTING_KEY: Record<AiRole, string> = {
  discussion: "ai_reading_profile_id",
  lookup: "ai_lookup_profile_id",
  background: "ai_background_profile_id",
};

/** What one role's rough sum counts: the work, and how many times. */
export const ROLE_ESTIMATE: Record<AiRole, { use: TokenUse; times: number }> = {
  discussion: { use: DISCUSSION_TURN, times: 100 },
  lookup: { use: LOOKUP, times: 1000 },
  background: { use: BOOK_BACKGROUND, times: 1 },
};

/**
 * The model a role uses as the settings stand. 查词和解释 left empty follows
 * 讨论; the other two are what they say, `""` when unset.
 */
export function roleProfileId(settings: Record<string, string | undefined>, role: AiRole): string {
  const own = settings[ROLE_SETTING_KEY[role]] ?? "";
  if (role === "lookup" && !own) return settings[ROLE_SETTING_KEY.discussion] ?? "";
  return own;
}

/** The roles a model is chosen for, in page order — the tags beside it in 我的模型. */
export function rolesOf(settings: Record<string, string | undefined>, profileId: string): AiRole[] {
  return AI_ROLES.filter((role) => roleProfileId(settings, role) === profileId);
}
