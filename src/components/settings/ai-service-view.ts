/**
 * A service as the 模型 page shows it: its models' shared name and what is
 * wrong with it as a whole. Kept out of the components so they export only
 * components.
 */
import type { AiCredential, AiProfile } from "./ai-profile";
import type { AiServiceGroup } from "./ai-services";
import { defaultServiceName, serviceNameFrom } from "./ai-names.ts";
import { isLocalModelServerProvider } from "./aiPresets.ts";
import { serviceSiteOf } from "../../utils/aiFailure.ts";

export type AiService = AiServiceGroup<AiProfile, AiCredential>;

/** What is wrong with a service as a whole, worst first; `null` when nothing is. */
export type ServiceProblem = "keyRejected" | "noKey" | "keyNotHere" | "quota" | "stillBusy" | "region" | null;

/** A problem a request ran into, as opposed to one the settings show by themselves (no key, or a key elsewhere). */
export type RecordedProblem = "keyRejected" | "quota" | "stillBusy" | "region";

/**
 * The reasons a failed request leaves on a model that belong to its whole
 * service — its balance, its key, where it serves (`rests_the_whole_service`
 * in `ai/router.rs`) — by what the 模型 page calls them.
 */
const SERVICE_REASONS: Record<string, RecordedProblem> = {
  credential_invalid: "keyRejected",
  auth: "keyRejected",
  quota: "quota",
  still_busy: "stillBusy",
  region: "region",
};

/**
 * What the last request on `profile` found wrong with its service, if nothing
 * has answered on it since: an answer, or a check that passes, sets it back
 * to `active` (E2b).
 */
export function recordedProblem(profile: Pick<AiProfile, "state" | "last_error_kind">): RecordedProblem | null {
  if (profile.state === "invalid") return "keyRejected";
  if (profile.state === "active" || !profile.last_error_kind) return null;
  return SERVICE_REASONS[profile.last_error_kind] ?? null;
}

export function serviceProblem(service: AiService): ServiceProblem {
  const keyless = isLocalModelServerProvider(service.provider) || service.authMode === "oauth";
  const recorded = new Set(service.profiles.map(recordedProblem));
  if (recorded.has("keyRejected")) return "keyRejected";
  if (!keyless && service.credentials.length === 0) return "noKey";
  // Its key is known by name only: it came with the library, not with the
  // key (a restored backup, keys still syncing). Entering it here fixes it.
  if (!keyless && service.credentials.every((credential) => credential.on_this_device === false)) return "keyNotHere";
  for (const problem of ["quota", "stillBusy", "region"] as const) {
    if (recorded.has(problem)) return problem;
  }
  return null;
}

/**
 * When the problem the service shows was found: the last request that ran
 * into it. `null` for a problem no request finds (no key, a key elsewhere).
 */
export function serviceProblemFoundAt(service: AiService, problem: ServiceProblem): number | null {
  let found: number | null = null;
  for (const profile of service.profiles) {
    if (problem === null || recordedProblem(profile) !== problem || profile.last_used_at == null) continue;
    found = Math.max(found ?? 0, profile.last_used_at);
  }
  return found;
}

/**
 * The model 「重新检测」 asks: one that ran into the service's problem, else
 * the first one in use. One is enough — an answer from any model of the
 * service ends the rest the whole service took (`recover_service`).
 */
export function modelToRecheck(service: AiService): AiProfile | null {
  const usable = service.profiles.filter((profile) => profile.enabled && profile.model.trim());
  return usable.find((profile) => recordedProblem(profile) !== null) ?? usable[0] ?? null;
}

/** When a problem was found, as a row says it: the time today, else the day and the time. */
export function foundAtLabel(at: number, now: number, language: string): string {
  const when = new Date(at);
  const sameDay = when.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    language,
    sameDay
      ? { hour: "2-digit", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
  ).format(when);
}

/** The scheme and host the service is reached at, as its failures report it. */
export function serviceSite(service: AiService): string | null {
  return serviceSiteOf(service.provider, service.baseUrl);
}

/**
 * How a service is called on screen: the name its models carry (the first
 * one's, where an older install left them different), else the maker for a
 * preset and the host for anything else.
 */
export function serviceName(service: AiService, t: (key: string) => string): string {
  return serviceNameFrom(service.profiles[0]?.label, service.provider, service.baseUrl, t);
}

/** What {@link serviceName} falls back to when the reader has not named the service. */
export function serviceDefaultName(service: AiService, t: (key: string) => string): string {
  return defaultServiceName(service.provider, service.baseUrl, t);
}
