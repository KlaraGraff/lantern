/**
 * A request that ran on a model other than the one first in line, and the one
 * line the reader is owed about it.
 *
 * The router reports every switch it has not reported before
 * (`ai-route-fallback`, `emit_route_fallback` in `src-tauri/src/ai/router.rs`).
 * A line is owed only when the first model needs the reader to do something —
 * top up, replace a key, pick another model or service — or when the switch
 * moved the work from a free model onto one that bills. A model that was only
 * busy or slow is left quietly and comes back by itself.
 *
 * The line goes under the answer the switch belongs to: the surface showing
 * that answer claims the request's event name (`claimRouteSwitch`). A switch
 * nobody claims is shown as a toast by `AiRouteFallbackNotice`.
 */
import { modelFullName } from "../components/settings/ai-names.ts";
import { modelDisplayName } from "../components/settings/ai-prices.ts";
import { presetFor } from "../components/settings/aiPresets.ts";
import { aiErrorMessageKey } from "./aiError.ts";
import { describeAiFailure, serviceNameOf, type AiFailureAction } from "./aiFailure.ts";

export interface AiRouteSwitch {
  fromProfileId: string;
  fromLabel: string;
  fromProvider: string;
  fromModel: string;
  /** Scheme and host of the first model's address. */
  fromSite: string | null;
  toProfileId: string;
  toLabel: string;
  toProvider: string;
  toModel: string;
  /** Scheme and host of the answering model's address. */
  toSite: string | null;
  /** Why the first model was left, in the router's words; `null` if unknown. */
  reason: string | null;
  /** When the first model is tried again by itself, in epoch milliseconds. */
  recoversAt: number | null;
  /** The event the request streamed on: which answer this belongs to. */
  eventName: string;
}

/** Mirrors `needs_the_reader` in the router. */
const NEEDS_THE_READER = new Set([
  "quota",
  "still_busy",
  "credential_invalid",
  "key_missing",
  "auth",
  "permission",
  "region",
  "model_not_found",
]);

export function needsTheReader(kind: string | null): boolean {
  return kind !== null && NEEDS_THE_READER.has(kind);
}

/** The router's event payload, or `null` when it is not one. */
export function parseRouteSwitch(payload: unknown): AiRouteSwitch | null {
  if (!payload || typeof payload !== "object") return null;
  const item = payload as Record<string, unknown>;
  const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string) : "");
  if (!text("from_profile_id") || !text("to_profile_id")) return null;
  return {
    fromProfileId: text("from_profile_id"),
    fromLabel: text("from_label"),
    fromProvider: text("from_provider"),
    fromModel: text("from_model"),
    fromSite: text("from_site") || null,
    toProfileId: text("to_profile_id"),
    toLabel: text("to_label"),
    toProvider: text("to_provider"),
    toModel: text("to_model"),
    toSite: text("to_site") || null,
    reason: text("reason") || null,
    recoversAt: typeof item.recovers_at === "number" ? item.recovers_at : null,
    eventName: text("event_name"),
  };
}

const LINE_KEYS: Record<string, string> = {
  quota: "ai.switch.quota",
  still_busy: "ai.switch.stillBusy",
  credential_invalid: "ai.switch.credentialInvalid",
  key_missing: "ai.switch.keyMissing",
  auth: "ai.switch.auth",
  permission: "ai.switch.permission",
  region: "ai.switch.region",
  model_not_found: "ai.switch.modelNotFound",
};

export interface AiSwitchLine {
  /** i18n key of the sentence, and what fills it. */
  key: string;
  values: Record<string, string>;
  /** The one thing to do about the first model; `null` when nothing is. */
  action: AiFailureAction | null;
}

/**
 * The line a switch becomes, or `null` when the reader is owed nothing.
 * `t` names a built-in service the way the rest of the app does; `pages`, the
 * settings, holds the top-up pages the reader chose (`rechargePageKey`).
 */
export function routeSwitchLine(
  change: AiRouteSwitch,
  t: (key: string) => string,
  pages?: Readonly<Record<string, string>>,
): AiSwitchLine | null {
  const needs = needsTheReader(change.reason);
  const toPaid = presetFor(change.fromProvider)?.cost === "free" && presetFor(change.toProvider)?.cost === "metered";
  if (!needs && !toPaid) return null;
  // What failed is the service (its credit, its key, its region), named as
  // the 模型 page lists it.
  const from = serviceNameOf(
    { label: change.fromLabel, provider: change.fromProvider, model: change.fromModel, site: change.fromSite },
    t,
  );
  // Who answered is one model of its service: 「服务名 · 模型名」, as wherever a
  // request's model is named — the service alone could be the one that failed.
  const to = modelFullName(
    serviceNameOf({ label: change.toLabel, provider: change.toProvider, model: change.toModel, site: change.toSite }, t),
    change.toModel,
  );
  const values = { from, to, model: modelDisplayName(change.fromModel) || from };
  // The same one action the failure line for that service would offer.
  const action = needs
    ? describeAiFailure(
        {
          kind: change.reason ?? "",
          code: null,
          services: [{
            profileId: change.fromProfileId,
            label: change.fromLabel,
            provider: change.fromProvider,
            model: change.fromModel,
            site: change.fromSite,
            kind: change.reason ?? "",
            status: null,
            retryAt: change.recoversAt,
          }],
        },
        { deviceOnline: true, nameOf: () => from, aiErrorMessageKey, rechargePages: pages },
      ).lines[0]?.action ?? null
    : null;
  if (toPaid) return { key: "ai.switch.toPaid", values, action };
  return { key: LINE_KEYS[change.reason ?? ""] ?? "ai.switch.quota", values, action };
}

/** `false`: the answer is no longer on screen, so the switch is shown the
 *  way an unclaimed one is. */
type SwitchListener = (change: AiRouteSwitch) => boolean | void;

/** Answers on screen, by the event their request streams on. */
const claims = new Map<string, SwitchListener>();

/**
 * Put the line for a switch on `eventName`'s request under its answer:
 * `onSwitch` receives it. Returns the release; a released or replaced claim
 * receives nothing more.
 */
export function claimRouteSwitch(eventName: string, onSwitch: SwitchListener): () => void {
  claims.set(eventName, onSwitch);
  return () => {
    if (claims.get(eventName) === onSwitch) claims.delete(eventName);
  };
}

/** Hand a switch to the answer that claimed it. `false` when none did. */
export function deliverRouteSwitch(change: AiRouteSwitch): boolean {
  const claim = claims.get(change.eventName);
  if (!claim) return false;
  return claim(change) !== false;
}
