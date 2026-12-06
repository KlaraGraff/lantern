/**
 * Why work nobody started is waiting on the reader, if it is (E2b).
 *
 * Background work stays on the one model chosen for it (`RoleRoute::Only` in
 * `ai/router.rs`). When that model last failed for a reason only the reader
 * can fix — no balance left, a key refused, a region it does not serve — the
 * router stops sending it background requests (`held_for_the_reader`), and the
 * jobs stop their batches. The 自动分析 page says so, with the one thing to do.
 *
 * Read from the model's own health, so it lasts until something answers on
 * it: the reader's next question, 「重新检测」, or the router's own try once the
 * rest runs out. Then the jobs carry on at their next turn.
 */
import type { AiServiceFailure } from "./aiFailure.ts";
import { serviceSiteOf } from "./aiFailure.ts";
import { needsTheReader } from "./aiSwitch.ts";

/** As much of a model as the hold reads. */
export interface HoldableModel {
  id: string;
  label: string;
  provider: string;
  base_url: string | null;
  model: string;
  state: string;
  cooldown_until: number | null;
  last_error_kind: string | null;
}

/** The background model's failure, shaped as a failed request names it; `null` when background work is not held. */
export function backgroundHold(
  models: readonly HoldableModel[],
  backgroundId: string | null | undefined,
): AiServiceFailure | null {
  const chosen = backgroundId?.trim();
  if (!chosen) return null;
  const model = models.find((item) => item.id === chosen);
  if (!model || model.state === "active" || !needsTheReader(model.last_error_kind)) return null;
  return {
    profileId: model.id,
    label: model.label,
    provider: model.provider,
    model: model.model,
    site: serviceSiteOf(model.provider, model.base_url),
    kind: model.last_error_kind ?? "",
    status: null,
    retryAt: model.cooldown_until,
  };
}

/**
 * What the 自动分析 page says about background work right now: held for the
 * reader (E2b), or slowed down because the service said it was too busy and
 * still going (R3, `slowedAt` from `ai_slowed_at`), or nothing. A hold comes
 * first: it is the one that needs the reader, and while it lasts nothing is
 * sent to be slowed down.
 */
export type BackgroundStatus =
  | { kind: "held"; failure: AiServiceFailure }
  | { kind: "slowed"; service: AiServiceFailure }
  | null;

export function backgroundStatus(
  models: readonly HoldableModel[],
  backgroundId: string | null | undefined,
  slowedAt: number | null,
): BackgroundStatus {
  const held = backgroundHold(models, backgroundId);
  if (held) return { kind: "held", failure: held };
  if (slowedAt == null) return null;
  const model = models.find((item) => item.id === backgroundId?.trim());
  if (!model) return null;
  return {
    kind: "slowed",
    service: {
      profileId: model.id,
      label: model.label,
      provider: model.provider,
      model: model.model,
      site: serviceSiteOf(model.provider, model.base_url),
      kind: "rate_limit",
      status: null,
      retryAt: null,
    },
  };
}
