/**
 * A service as the 模型 page shows it: its models' shared name and what is
 * wrong with it as a whole. Kept out of the components so they export only
 * components.
 */
import type { AiCredential, AiProfile } from "./ai-profile";
import type { AiServiceGroup } from "./ai-services";
import { defaultServiceName, serviceNameFrom } from "./ai-names";
import { isLocalModelServerProvider } from "./aiPresets";

export type AiService = AiServiceGroup<AiProfile, AiCredential>;

/** What is wrong with a service as a whole, worst first; `null` when nothing is. */
export type ServiceProblem = "keyRejected" | "noKey" | "quota" | null;

export function serviceProblem(service: AiService): ServiceProblem {
  const keyless = isLocalModelServerProvider(service.provider) || service.authMode === "oauth";
  if (service.profiles.some((profile) => profile.state === "invalid" || profile.last_error_kind === "credential_invalid")) {
    return "keyRejected";
  }
  if (!keyless && service.credentials.length === 0) return "noKey";
  if (service.profiles.some((profile) => profile.state === "quota")) return "quota";
  return null;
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
