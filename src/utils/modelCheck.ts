/**
 * Whether each AI service still serves the models taken from it, and what the
 * model page should say when it does not.
 *
 * The backend reads each service's own model list — after a connection test
 * passes, and once a day — and keeps the answer (`ai/model_check.rs`). This
 * module is the frontend's half: the calls, and one pure decision,
 * `modelNoticeFor`, from a saved model and its last check to the one line
 * shown under it in 我的模型. The onboarding step can use the same pieces.
 *
 * Nothing here rewrites a saved service. A notice offers the switch; the
 * reader makes it.
 */

import { invoke } from "@tauri-apps/api/core";
import { presetFor } from "../components/settings/aiPresets.ts";
import {
  CHATGPT_SIGN_IN_DEFAULT,
  RETIREMENT_NOTICE_DAYS,
  SPEECH_MODEL_RETIREMENT,
  goneFromChatGptSignIn,
  namedReplacement,
  retirementOf,
} from "../components/settings/model-retirements.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a service's model list said about the model it is set to. */
export interface ModelCheck {
  profileId: string;
  /** The model the service was set to when the list was read. */
  model: string;
  /**
   * `offered`: the list names it. `answered`: the list leaves it out but it
   * answers (an Azure deployment, a gateway that serves more than it lists).
   * `missing`: the list leaves it out and nothing says it still answers.
   * `unlisted`: the service has no list to read.
   */
  outcome: "offered" | "answered" | "missing" | "unlisted";
  /** What the service listed, sorted. Empty when `unlisted`. */
  models: string[];
  checkedAt: number;
}

/** The parts of a saved service the decision reads. */
export interface CheckedService {
  provider: string;
  base_url: string | null;
  auth_mode: string;
  model: string;
  last_used_at: number | null;
  last_error_kind: string | null;
}

export type ModelNotice =
  /** Not on the service's list. `choices` holds the list, `recommended` first. */
  | { kind: "missing"; model: string; choices: string[]; recommended: string | null }
  /** An announced retirement within `RETIREMENT_NOTICE_DAYS`, or one already past. */
  | { kind: "retiring" | "retired"; model: string; date: string; replacement: string }
  /** The provider renamed it; the old name still answers for now. */
  | { kind: "renamed"; model: string; replacement: string }
  /** A ChatGPT sign-in no longer offers it. */
  | { kind: "signInGone"; model: string; replacement: string };

/**
 * A retirement date as a notice says it: 「1 月 14 日」 / "January 14", with
 * the year only when it is not this one. `t` reads
 * `settings.ai.modelCheck.date` / `dateWithYear`.
 */
export function retirementDateLabel(
  date: string,
  t: (key: string, values: Record<string, unknown>) => string,
  now: Date = new Date(),
): string {
  const [year, month, day] = date.split("-").map(Number);
  const monthName = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, month - 1, day)));
  return t(year === now.getFullYear() ? "settings.ai.modelCheck.date" : "settings.ai.modelCheck.dateWithYear", {
    year,
    month,
    day,
    monthName,
  });
}

/** Window event carrying a fresh `ModelCheck[]`, for a settings page already open. */
export const MODEL_CHECKS_CHANGED = "lantern:model-checks";

/** Read the service's model list now. `null` when it has no model set. */
export function checkModel(profileId: string): Promise<ModelCheck | null> {
  return invoke<ModelCheck | null>("ai_check_model", { profileId });
}

/** Every service's standing check, as last read. Reads no list. */
export function loadModelChecks(): Promise<ModelCheck[]> {
  return invoke<ModelCheck[]>("ai_model_checks");
}

/** The daily pass: re-reads the lists that are a day old, then tells any open page. */
export async function checkModelsDue(): Promise<ModelCheck[]> {
  const checks = await invoke<ModelCheck[]>("ai_check_models_due");
  window.dispatchEvent(new CustomEvent<ModelCheck[]>(MODEL_CHECKS_CHANGED, { detail: checks }));
  return checks;
}

function localDay(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function addDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return localDay(new Date(year, month - 1, date + days));
}

function startOf(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date).getTime();
}

/** The read-aloud custom service's model is going, or gone. */
export interface SpeechModelNotice {
  kind: "retiring" | "retired";
  model: string;
  date: string;
}

/**
 * What the read-aloud settings say about the custom service's saved address
 * and model: OpenAI's speech models retire on one day, with nothing on
 * `/audio/speech` to take their place (`SPEECH_MODEL_RETIREMENT`). Only at
 * OpenAI's own address: a gateway that serves `tts-1` may route it anywhere.
 * Said from `RETIREMENT_NOTICE_DAYS` ahead, and for good after the date.
 */
export function speechModelNotice(baseUrl: string, model: string, now: Date = new Date()): SpeechModelNotice | null {
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  const name = model.trim();
  const { date, models } = SPEECH_MODEL_RETIREMENT;
  if (host !== SPEECH_MODEL_RETIREMENT.host || !(models as readonly string[]).includes(name.toLowerCase())) return null;
  const today = localDay(now);
  if (date < today) return { kind: "retired", model: name, date };
  return date <= addDays(today, RETIREMENT_NOTICE_DAYS) ? { kind: "retiring", model: name, date } : null;
}

function listed(models: string[], name: string): string | null {
  const wanted = name.trim().toLowerCase();
  return models.find((model) => model.trim().toLowerCase() === wanted) ?? null;
}

/**
 * The model to suggest from a service's list: the replacement the provider
 * named (on a relay too, by name), else the preset's own default. Only a name
 * the list carries — a suggestion this service cannot serve would fail the
 * same way.
 */
export function recommendedModel(service: CheckedService, models: string[]): string | null {
  const current = service.model.trim().toLowerCase();
  const candidates = [namedReplacement(service.model), presetFor(service.provider)?.model];
  for (const candidate of candidates) {
    if (!candidate || candidate.toLowerCase() === current) continue;
    const found = listed(models, candidate);
    if (found) return found;
  }
  return null;
}

/** The list to pick from, the recommended model first, the current one left out. */
export function modelChoices(service: CheckedService, models: string[]): string[] {
  const current = service.model.trim().toLowerCase();
  const recommended = recommendedModel(service, models);
  const rest = models.filter((model) => model !== recommended && model.trim().toLowerCase() !== current);
  return recommended ? [recommended, ...rest] : rest;
}

/**
 * The one line a model in 我的模型 should carry, if any.
 *
 * An announced date speaks first, a month ahead: the list cannot know about a
 * retirement until it happens. After the date, a list read since that still
 * names the model (or a model that still answers) wins, so a provider running
 * late is not reported as finished. Otherwise the list speaks — but a model
 * that answered a request after the list was read is plainly still there.
 */
export function modelNoticeFor(
  service: CheckedService,
  check: ModelCheck | undefined,
  now: Date = new Date(),
): ModelNotice | null {
  const model = service.model.trim();
  if (!model) return null;
  const current = check && check.model === model ? check : undefined;
  const answeredSince = current != null
    && service.last_used_at != null
    && service.last_used_at >= current.checkedAt
    && service.last_error_kind == null;
  const missing = current?.outcome === "missing" && !answeredSince;
  const missingNotice = (): ModelNotice => ({
    kind: "missing",
    model,
    choices: modelChoices(service, current?.models ?? []),
    recommended: recommendedModel(service, current?.models ?? []),
  });

  // A ChatGPT sign-in has no list to read; Codex's own word is all there is.
  // A model that answered this week is plainly still there for this account.
  if (goneFromChatGptSignIn(service)) {
    const answeredThisWeek = service.last_used_at != null
      && service.last_error_kind == null
      && now.getTime() - service.last_used_at < 7 * DAY_MS;
    return answeredThisWeek ? null : { kind: "signInGone", model, replacement: CHATGPT_SIGN_IN_DEFAULT };
  }

  const retirement = retirementOf(service);
  if (retirement) {
    const { replacement } = retirement;
    if (retirement.date == null) return { kind: "renamed", model, replacement };
    const today = localDay(now);
    if (retirement.date >= today) {
      if (retirement.date <= addDays(today, RETIREMENT_NOTICE_DAYS)) {
        return { kind: "retiring", model, date: retirement.date, replacement };
      }
    } else {
      if (missing) return missingNotice();
      const stillThere = (current != null
        && (current.outcome === "offered" || current.outcome === "answered")
        && current.checkedAt >= startOf(retirement.date))
        || (service.last_used_at != null
          && service.last_used_at >= startOf(retirement.date)
          && service.last_error_kind == null);
      return stillThere ? null : { kind: "retired", model, date: retirement.date, replacement };
    }
  }
  return missing ? missingNotice() : null;
}
