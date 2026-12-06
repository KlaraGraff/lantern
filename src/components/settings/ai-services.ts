/**
 * Models gathered under the service they come from.
 *
 * Storage keeps one row per model (`ai_profiles`, each with its own copy of the
 * keys) and the sync format is unchanged. A *service* is how the 模型 page
 * shows them: models that share a provider, an address and the same keys are
 * one service, entered once (12-06, second batch H1). Grouping is derived here
 * on every read rather than stored, so a model added on another device lands
 * in the right place without anything else to keep in step.
 */

/** As much of a profile as grouping reads. */
export interface ServiceProfileLike {
  id: string;
  provider: string;
  auth_mode: string;
  base_url: string | null;
  priority: number;
}

/** As much of a credential as grouping reads. */
export interface ServiceCredentialLike {
  masked_suffix: string;
  /** A short hash of the key itself, when the backend sends one. */
  fingerprint?: string;
}

export interface AiServiceGroup<P extends ServiceProfileLike, C extends ServiceCredentialLike> {
  /** Stable while the service's identity holds; React key and drag id. */
  key: string;
  provider: string;
  authMode: string;
  baseUrl: string | null;
  /** In calling order. */
  profiles: P[];
  /** The service's keys, as its first model holds them (every model holds the same). */
  credentials: C[];
}

/**
 * The address as a service is told apart by: no scheme, host lower-cased, no
 * trailing slash and no `/v1`, so `https://API.example.com/v1/` and
 * `https://api.example.com` are one service.
 */
export function normalizedBaseUrl(baseUrl: string | null): string {
  const trimmed = (baseUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    return `${url.host.toLowerCase()}${path}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "").replace(/\/v1$/i, "");
  }
}

/** The host a reader would recognise, for naming a service that has no preset name. */
export function serviceHost(baseUrl: string | null): string {
  const trimmed = (baseUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.replace(/^[a-z]+:\/\//i, "").split("/")[0];
  }
}

const KEYLESS_PROVIDERS = new Set(["ollama", "lmstudio"]);

function keyIdentity(credentials: readonly ServiceCredentialLike[]): string {
  return credentials
    .map((credential) => credential.fingerprint ?? credential.masked_suffix)
    .sort()
    .join(",");
}

/** What makes two models one service: provider, sign-in, address and keys. */
export function serviceKeyOf(profile: ServiceProfileLike, credentials: readonly ServiceCredentialLike[]): string {
  const base = `${profile.provider}|${profile.auth_mode}|${normalizedBaseUrl(profile.base_url)}`;
  if (KEYLESS_PROVIDERS.has(profile.provider) || profile.auth_mode === "oauth") return base;
  return `${base}|${keyIdentity(credentials)}`;
}

/**
 * Group models into services. A service sits where its first model is in the
 * calling order, and its models keep their order inside it, so the list on
 * screen reads top to bottom in the order Lantern tries them once the reader
 * has arranged it (`flatOrder`).
 */
export function groupServices<P extends ServiceProfileLike, C extends ServiceCredentialLike>(
  profiles: readonly P[],
  credentialsOf: (profileId: string) => readonly C[],
): AiServiceGroup<P, C>[] {
  const ordered = [...profiles].sort((left, right) => left.priority - right.priority);
  const groups = new Map<string, AiServiceGroup<P, C>>();
  for (const profile of ordered) {
    const credentials = credentialsOf(profile.id);
    const key = serviceKeyOf(profile, credentials);
    const group = groups.get(key);
    if (group) {
      group.profiles.push(profile);
      continue;
    }
    groups.set(key, {
      key,
      provider: profile.provider,
      authMode: profile.auth_mode,
      baseUrl: profile.base_url,
      profiles: [profile],
      credentials: [...credentials],
    });
  }
  return [...groups.values()];
}

/** The calling order the grouped list stands for: each service's models, service by service. */
export function flatOrder<P extends ServiceProfileLike>(services: readonly { profiles: readonly P[] }[]): string[] {
  return services.flatMap((service) => service.profiles.map((profile) => profile.id));
}
