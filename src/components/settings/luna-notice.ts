/**
 * When to suggest GPT-6 Luna for 后台整理 (maple, 12-05 and 12-06).
 *
 * Only when Lantern can price the chosen model and, at the makers' list
 * prices, a book's background work costs at least twice what Luna would. A
 * model it cannot price may be cheap through a relay, or free to this reader,
 * and a local model costs nothing per request — neither is told it is dear.
 * 「不再提示」 is remembered on this device in `LUNA_NOTICE_DISMISSED_KEY`,
 * which the 模型 page, onboarding step 4 and the auto-feature list all read.
 */
import { BOOK_BACKGROUND, costUsd, knownModel } from "./ai-prices.ts";
import { isLocalModelServerProvider } from "./aiPresets.ts";

export const LUNA_MODEL_ID = "gpt-6-luna";
export const LUNA_NOTICE_DISMISSED_KEY = "ai_luna_notice_dismissed";
/** How many times Luna's price a book must cost before the notice speaks. */
export const LUNA_NOTICE_FACTOR = 2;

export function isLuna(modelId: string): boolean {
  return knownModel(modelId)?.id === LUNA_MODEL_ID;
}

export function wantsLunaNotice(
  background: { provider: string; model: string } | null | undefined,
  settings: Record<string, string | undefined>,
): boolean {
  if (!background) return false;
  if (settings[LUNA_NOTICE_DISMISSED_KEY] === "true") return false;
  if (isLocalModelServerProvider(background.provider)) return false;
  const model = knownModel(background.model);
  const luna = knownModel(LUNA_MODEL_ID);
  if (!model || !luna || model.id === luna.id) return false;
  return costUsd(model, BOOK_BACKGROUND) >= LUNA_NOTICE_FACTOR * costUsd(luna, BOOK_BACKGROUND);
}
