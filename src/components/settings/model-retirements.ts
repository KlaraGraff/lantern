/**
 * Retirement dates the preset providers have announced for their own models.
 *
 * Only for a preset reached at its official address: a relay or gateway that
 * offers `gpt-4o-mini` may keep it, rename it, or route it elsewhere, and its
 * own model list is the only thing that knows (see `ai/model_check.rs`). A
 * ChatGPT sign-in reaches a different product, Codex, with its own list:
 * `CHATGPT_SIGN_IN_GONE` below.
 *
 * Each entry is something the provider published, with its date. A model a
 * provider only stopped recommending, or one we merely suspect, does not
 * belong here: the page would be saying something we do not know. When the
 * provider has already turned a model off, the daily list check reports it as
 * missing; the entry then only supplies what to switch to.
 *
 * Sources, checked 2026-12-06:
 * - OpenAI: https://developers.openai.com/api/docs/deprecations
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/model-deprecations
 * - DeepSeek: https://api-docs.deepseek.com/updates (2026-09-10: V4 Flash
 *   retired, the old name routed to V4.1 Flash "for compatibility", no end date)
 *
 * Tiers are not decided here: a replacement is the one the provider names.
 * Which model a reader uses for what is the model page's choice.
 */

import { presetFor } from "./aiPresets.ts";

export interface ModelRetirement {
  provider: string;
  /** Every name a request may use for it: the alias and its dated snapshots. */
  models: string[];
  /** `YYYY-MM-DD`, the provider's own date. `null`: renamed, the old name still answers for now. */
  date: string | null;
  replacement: string;
}

export const MODEL_RETIREMENTS: ModelRetirement[] = [
  // OpenAI
  { provider: "openai", models: ["gpt-5", "gpt-5-2025-08-07", "o3", "o3-2025-04-16"], date: "2026-12-11", replacement: "gpt-6.2-sol" },
  { provider: "openai", models: ["gpt-5-mini", "gpt-5-mini-2025-08-07"], date: "2026-12-11", replacement: "gpt-6.1-terra" },
  { provider: "openai", models: ["gpt-5-nano", "gpt-5-nano-2025-08-07"], date: "2026-12-11", replacement: "gpt-6-luna" },
  {
    provider: "openai",
    models: [
      "gpt-4o", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20",
      "gpt-4o-mini", "gpt-4o-mini-2024-07-18",
      "gpt-4.1", "gpt-4.1-2025-04-14",
      "gpt-4.1-mini", "gpt-4.1-mini-2025-04-14",
    ],
    date: "2027-01-14",
    replacement: "gpt-6-luna",
  },
  { provider: "openai", models: ["gpt-5.1", "gpt-5.1-2025-11-13"], date: "2027-04-01", replacement: "gpt-6.2-sol" },
  { provider: "openai", models: ["gpt-5.3-codex"], date: "2027-04-01", replacement: "gpt-6.2-sol" },
  { provider: "openai", models: ["gpt-5.4-nano", "gpt-5.4-nano-2026-03-17"], date: "2027-04-01", replacement: "gpt-6-luna" },
  // Anthropic
  { provider: "anthropic", models: ["claude-opus-4-5", "claude-opus-4-5-20251101"], date: "2027-01-22", replacement: "claude-opus-5-5" },
  { provider: "anthropic", models: ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"], date: "2026-11-30", replacement: "claude-sonnet-5-5" },
  { provider: "anthropic", models: ["claude-opus-4-1", "claude-opus-4-1-20250805"], date: "2026-08-05", replacement: "claude-opus-4-8" },
  { provider: "anthropic", models: ["claude-opus-4-0", "claude-opus-4-20250514"], date: "2026-06-15", replacement: "claude-opus-4-8" },
  { provider: "anthropic", models: ["claude-sonnet-4-0", "claude-sonnet-4-20250514"], date: "2026-06-15", replacement: "claude-sonnet-5-5" },
  // DeepSeek
  { provider: "deepseek", models: ["deepseek-v4-flash"], date: null, replacement: "deepseek-flash" },
];

/**
 * What a ChatGPT sign-in offers. It reaches Codex, which drops models on its
 * own schedule, ahead of the API, and says so without dates. Sources, checked
 * 2026-12-06:
 * - https://learn.chatgpt.com/docs/models: a ChatGPT sign-in offers
 *   gpt-6.2-astra, gpt-6.2-sol, gpt-6-astra, gpt-6.1-sol, gpt-6.1-terra and
 *   gpt-6-luna; gpt-5.3-codex and gpt-5.2 are no longer offered there;
 *   gpt-5.4 and gpt-5.4-mini left on 2026-08-31, gpt-5.3-codex-spark on
 *   2026-09-14, gpt-5.5 on 2026-10-14.
 * - https://developers.openai.com/api/docs/deprecations: the API itself shut
 *   the older Codex models down on 2026-07-23 (codex-mini-latest earlier).
 *
 * What a sign-in left on a dropped model is offered instead: the model Codex
 * starts with, and the one OpenAI names to replace gpt-5.3-codex. (The model
 * page sets up new services with an API key; a sign-in saved earlier keeps
 * working.)
 */
export const CHATGPT_SIGN_IN_DEFAULT = "gpt-6.2-sol";

const CHATGPT_SIGN_IN_GONE = new Set([
  "gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.2", "gpt-5.2-codex",
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.5",
  "gpt-5-codex", "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.1-codex-mini", "codex-mini-latest",
]);

/** Whether a ChatGPT sign-in no longer offers the model this service is set to. */
export function goneFromChatGptSignIn(profile: { auth_mode: string; model: string }): boolean {
  return profile.auth_mode === "oauth" && CHATGPT_SIGN_IN_GONE.has(profile.model.trim().toLowerCase());
}

/** How far ahead of a retirement the model page starts saying so. */
export const RETIREMENT_NOTICE_DAYS = 31;

/**
 * OpenAI's speech models, for the read-aloud custom service at OpenAI's own
 * address. OpenAI retires every model its `/audio/speech` serves on the same
 * day. The replacement it names, gpt-realtime-2.1-mini, is a realtime model
 * that does not answer there, so there is nothing to switch to: the reader
 * can only go back to the free sources, or to another service. Source as
 * above (the deprecations page, checked 2026-12-06).
 */
export const SPEECH_MODEL_RETIREMENT = {
  host: "api.openai.com",
  models: ["tts-1", "tts-1-hd", "gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"],
  date: "2027-01-06",
} as const;

function sameAddress(provider: string, baseUrl: string | null | undefined): boolean {
  const official = presetFor(provider)?.baseUrl;
  const given = (baseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  return !given || (official != null && given === official.replace(/\/+$/, ""));
}

/**
 * The announced retirement for the model a service is set to, if it is a
 * preset at its official address.
 */
export function retirementOf(profile: {
  provider: string;
  base_url: string | null;
  auth_mode: string;
  model: string;
}): ModelRetirement | null {
  if (profile.auth_mode === "oauth" || !sameAddress(profile.provider, profile.base_url)) return null;
  const model = profile.model.trim().toLowerCase();
  if (!model) return null;
  return MODEL_RETIREMENTS.find((entry) => (
    entry.provider === profile.provider && entry.models.includes(model)
  )) ?? null;
}

/**
 * The replacement a provider named for `model`, at any address. Only for
 * choosing among the names a service lists: a relay that dropped
 * `gpt-4o-mini` and lists `gpt-6-luna` offers the switch OpenAI names, while
 * whether and when the relay retires a model is still its own list's to say.
 */
export function namedReplacement(model: string): string | null {
  const name = model.trim().toLowerCase();
  if (!name) return null;
  return MODEL_RETIREMENTS.find((entry) => entry.models.includes(name))?.replacement ?? null;
}
