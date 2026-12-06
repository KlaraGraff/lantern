/**
 * What a failed AI request tells the reader: which service, what went wrong,
 * and the one thing to do about it.
 *
 * A routed request that reached at least one service ends with
 * `AI_ROUTE_FAILED {json}` (`ROUTE_FAILED` in `src-tauri/src/ai/router.rs`):
 * the kind that ended it and, in route order, each service it tried with that
 * service's own kind. A request that never reached a service keeps one of the
 * codes in `aiError.ts`. Every surface that shows an AI failure reads it
 * through `parseAiFailure` and draws it with `AiFailureNotice`, so the same
 * failure reads the same in a discussion, an explanation or a card.
 */
import { serviceNameFrom } from "../components/settings/ai-names.ts";
import { AI_PRESETS, isLocalModelServerProvider } from "../components/settings/aiPresets.ts";
import { aiErrorMessageKey, getAiErrorCode, type AiErrorCode } from "./aiError.ts";
import type { AutoRetryPlan } from "./aiAutoRetry.ts";

export const ROUTE_FAILED = "AI_ROUTE_FAILED";

/** The router's kinds (`AiErrorKind::as_str`), plus `key_missing`. */
export type AiFailureKind =
  | "credential_invalid"
  | "key_missing"
  | "auth"
  | "permission"
  | "region"
  | "rate_limit"
  | "still_busy"
  | "quota"
  | "model_not_found"
  | "timeout"
  | "network"
  | "interrupted"
  | "provider_5xx"
  | "protocol"
  | "request"
  | "context_too_long"
  | "policy"
  | "not_configured"
  | "cancelled";

export interface AiServiceFailure {
  profileId: string;
  label: string;
  provider: string;
  model: string;
  /** Scheme and host of the service's address, nothing more. */
  site: string | null;
  kind: string;
  status: number | null;
  /** When the route will try this service again by itself. */
  retryAt: number | null;
}

export interface AiFailure {
  /** The kind that ended the request; `code` when only an `aiError` code is known. */
  kind: string;
  /** Set when the request never reached a service. */
  code: AiErrorCode | null;
  /** Each service tried, in route order. Empty when none was reached. */
  services: AiServiceFailure[];
}

const TIMEOUT_CODES = ["AI_TOTAL_TIMEOUT", "AI_FIRST_BYTE_TIMEOUT", "AI_STREAM_IDLE_TIMEOUT"];

function asServiceFailure(value: unknown): AiServiceFailure | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string) : "");
  const number = (key: string) => (typeof item[key] === "number" ? (item[key] as number) : null);
  if (!text("kind")) return null;
  return {
    profileId: text("profileId"),
    label: text("label"),
    provider: text("provider"),
    model: text("model"),
    site: text("site") || null,
    kind: text("kind"),
    status: number("status"),
    retryAt: number("retryAt"),
  };
}

/** The route failure inside `error`, if it carries one. */
function routeFailureOf(message: string): AiFailure | null {
  const start = message.indexOf(ROUTE_FAILED);
  if (start < 0) return null;
  try {
    const payload = JSON.parse(message.slice(start + ROUTE_FAILED.length).trim()) as {
      kind?: unknown;
      services?: unknown;
    };
    if (typeof payload.kind !== "string") return null;
    const services = Array.isArray(payload.services)
      ? payload.services.map(asServiceFailure).filter((item): item is AiServiceFailure => item !== null)
      : [];
    return { kind: payload.kind, code: null, services };
  } catch {
    return null;
  }
}

/**
 * Read any AI failure the backend can send: a route failure, a timeout, or one
 * of the configuration codes. `null` for text that is none of them.
 */
export function parseAiFailure(error: unknown): AiFailure | null {
  const message = String(error);
  const routed = routeFailureOf(message);
  if (routed) return routed;
  if (TIMEOUT_CODES.some((code) => message.includes(code))) {
    return { kind: "timeout", code: null, services: [] };
  }
  const code = getAiErrorCode(message);
  return code ? { kind: "code", code, services: [] } : null;
}

/** What a surface shows when the failure says nothing more specific. */
export const GENERIC_AI_FAILURE: AiFailure = { kind: "code", code: "AI_STREAM_FAILED", services: [] };

/** `parseAiFailure`, falling back to the generic failure for anything else. */
export function aiFailureOf(error: unknown): AiFailure {
  return parseAiFailure(error) ?? GENERIC_AI_FAILURE;
}

/**
 * What a failed answer keeps as its content until it is retried: the failure
 * itself, so the bubble can say what happened. Falls back to the generic code.
 */
export function aiFailureContent(error: unknown): string {
  const message = String(error);
  const start = message.indexOf(ROUTE_FAILED);
  if (start >= 0 && routeFailureOf(message)) return message.slice(start);
  if (TIMEOUT_CODES.some((code) => message.includes(code))) return "AI_TOTAL_TIMEOUT";
  return getAiErrorCode(message) ?? "AI_STREAM_FAILED";
}

/** Whether `content` is a failure `aiFailureContent` wrote rather than an answer. */
export function isAiFailureContent(content: unknown): content is string {
  if (typeof content !== "string") return false;
  if (content.startsWith(ROUTE_FAILED)) return routeFailureOf(content) !== null;
  return content === "AI_TOTAL_TIMEOUT" || getAiErrorCode(content) === content;
}

const CJK = "\\u2e80-\\u2eff\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const CJK_THEN_LATIN = new RegExp(`([${CJK}])([A-Za-z0-9])`, "g");
const LATIN_THEN_CJK = new RegExp(`([A-Za-z0-9])([${CJK}])`, "g");

/**
 * A space between Chinese and Latin letters or digits, wherever a service or
 * model name lands. The sentences leave none around a name, because the name
 * may be "DeepSeek" or "书房 Mac" and only the finished sentence can tell.
 */
export function spaceCjkLatin(text: string): string {
  return text.replace(CJK_THEN_LATIN, "$1 $2").replace(LATIN_THEN_CJK, "$1 $2");
}

/**
 * One thing the reader can do about a failure. `recharge` opens the service's
 * top-up page; `unsure` is set when the service only kept saying it was busy,
 * so a balance or a spending cap may be why, and the button says 去看看
 * instead of 去充值 (`rechargeLabelKey`).
 */
export type AiFailureAction =
  | { type: "recharge"; url: string; unsure?: true }
  | { type: "settings" }
  | { type: "model" }
  | { type: "retry" };

export interface AiFailureLine {
  /** i18n key of the sentence, and what fills it. */
  key: string;
  values: Record<string, string | number>;
  action: AiFailureAction | null;
}

export interface AiFailureView {
  /** Set when more than one service was tried: how many. */
  serviceCount: number | null;
  lines: AiFailureLine[];
}

const IPV4_PRIVATE = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
];

/**
 * A model server on this machine or the local network: nothing to top up, and
 * a failure to reach it is about whether it is running.
 */
export function isLocalSite(site: string | null): boolean {
  if (!site) return false;
  let host: string;
  try {
    host = new URL(site).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".lan")) {
    return true;
  }
  if (host === "[::1]" || host === "::1") return true;
  return IPV4_PRIVATE.some((pattern) => pattern.test(host));
}

/**
 * A model on this machine or the local network: a local model server, or any
 * service at such an address. It keeps working when the device goes offline.
 * Mirrors `is_local_service` in `ai/router.rs` — keep the two in step.
 */
export function isLocalService(service: Pick<AiServiceFailure, "provider" | "site">): boolean {
  return isLocalModelServerProvider(service.provider) || isLocalSite(service.site);
}

export function originOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * The scheme and host a service is reached at: its own address, else its
 * preset's. Mirrors `service_site` in `ai/router.rs`, which is what a failure
 * reports as `site`.
 */
export function serviceSiteOf(provider: string, baseUrl: string | null | undefined): string | null {
  const own = baseUrl?.trim();
  return originOf(own || AI_PRESETS.find((item) => item.provider === provider)?.baseUrl || null);
}

/**
 * The setting that holds the page 「去充值」 opens for the service at `site`,
 * when the reader chose one (E2b): a relay's billing page rather than its
 * home page. Kept by address, on this device only.
 */
export function rechargePageKey(site: string): string {
  return `ai_recharge_page:${originOf(site) ?? site}`;
}

/**
 * Where "Top up" goes for one service: the page the reader chose for its
 * address (`rechargePageKey`, read from `pages`, the settings), else the
 * provider's own billing page for a built-in service at its own address, the
 * home page of any other address (a relay's console usually lives there), and
 * nowhere for a local model.
 */
export function rechargeUrlFor(
  service: Pick<AiServiceFailure, "provider" | "site">,
  pages?: Readonly<Record<string, string>>,
): string | null {
  if (isLocalService(service)) return null;
  const site = originOf(service.site);
  const chosen = site ? pages?.[rechargePageKey(site)]?.trim() : "";
  if (chosen) return chosen;
  const preset = AI_PRESETS.find((item) => item.provider === service.provider);
  if (preset?.rechargePage && (!site || site === originOf(preset.baseUrl))) {
    return preset.rechargePage;
  }
  return site ? `${site}/` : null;
}

function lineFor(
  service: AiServiceFailure,
  name: string,
  deviceOnline: boolean,
  pages: Readonly<Record<string, string>> | undefined,
): AiFailureLine {
  const values = { service: name, model: service.model || name };
  const local = isLocalService(service);
  switch (service.kind) {
    case "quota": {
      const url = rechargeUrlFor(service, pages);
      return {
        key: "ai.failure.quota",
        values,
        action: url ? { type: "recharge", url } : { type: "settings" },
      };
    }
    case "still_busy": {
      const url = rechargeUrlFor(service, pages);
      return {
        key: "ai.failure.stillBusy",
        values,
        action: url ? { type: "recharge", url, unsure: true } : { type: "settings" },
      };
    }
    case "credential_invalid":
      return { key: "ai.failure.credentialInvalid", values, action: { type: "settings" } };
    case "key_missing":
      return { key: "ai.failure.keyMissing", values, action: { type: "settings" } };
    case "auth":
      return { key: "ai.failure.auth", values, action: { type: "settings" } };
    case "permission":
      return { key: "ai.failure.permission", values, action: { type: "settings" } };
    case "region":
      return { key: "ai.failure.region", values, action: { type: "settings" } };
    case "model_not_found":
      return { key: "ai.failure.modelNotFound", values, action: { type: "model" } };
    case "context_too_long":
      return { key: "ai.failure.contextTooLong", values, action: { type: "model" } };
    case "policy":
      return { key: "ai.failure.policy", values, action: { type: "model" } };
    case "rate_limit":
      return { key: "ai.failure.rateLimit", values, action: { type: "retry" } };
    case "provider_5xx":
      return { key: "ai.failure.provider5xx", values, action: { type: "retry" } };
    case "timeout":
      return { key: "ai.failure.timeout", values, action: { type: "retry" } };
    case "network":
      if (!deviceOnline) return { key: "ai.failure.offline", values, action: { type: "retry" } };
      return {
        key: local ? "ai.failure.localUnreachable" : "ai.failure.network",
        values,
        action: { type: "retry" },
      };
    case "interrupted":
      return { key: "ai.failure.interrupted", values, action: { type: "retry" } };
    case "protocol":
      return { key: "ai.failure.protocol", values, action: { type: "settings" } };
    case "request":
      return service.status
        ? { key: "ai.failure.requestStatus", values: { ...values, status: service.status }, action: { type: "settings" } }
        : { key: "ai.failure.request", values, action: { type: "settings" } };
    case "not_configured":
      return { key: "ai.notConfigured", values, action: { type: "settings" } };
    default:
      return { key: "ai.requestFailed", values, action: { type: "retry" } };
  }
}

/** `{ codeKey, retry }` for the codes that never reached a service. */
function codeLine(code: AiErrorCode, aiErrorMessageKey: (code: AiErrorCode) => string): AiFailureLine {
  const settings: AiErrorCode[] = [
    "AI_NOT_CONFIGURED",
    "AI_BACKGROUND_NOT_CONFIGURED",
    "AI_KEYS_DISABLED",
    "AI_ALL_KEYS_INVALID",
    "AI_NO_USABLE_KEYS",
    "AI_PROFILE_NOT_AVAILABLE",
  ];
  // A discussion still writing another answer, or one (or the answer asked
  // about) that is gone: asking again now gets the same answer.
  const final: AiErrorCode[] = ["AI_CHAT_ANSWER_BUSY", "AI_CHAT_NOT_FOUND", "AI_CHAT_MESSAGE_NOT_FOUND"];
  return {
    key: aiErrorMessageKey(code),
    values: {},
    action: settings.includes(code) ? { type: "settings" } : final.includes(code) ? null : { type: "retry" },
  };
}

/** The sentence a passing failure says instead when it will retry by itself. */
const AUTO_RETRY_KEYS: Readonly<Record<string, string>> = {
  "ai.failure.rateLimit": "ai.failure.rateLimitAuto",
  "ai.failure.provider5xx": "ai.failure.provider5xxAuto",
  "ai.failure.timeout": "ai.failure.timeoutAuto",
};

/**
 * The sentences a failure becomes, one per service tried, each with its one
 * action. `nameOf` turns a service into the name the reader gave it. With
 * `autoRetry`, the lines it covers say when the request tries again by itself
 * (`aiAutoRetry.ts`), `when` being that wait in words.
 */
export function describeAiFailure(
  failure: AiFailure,
  options: {
    deviceOnline: boolean;
    nameOf: (service: AiServiceFailure) => string;
    aiErrorMessageKey: (code: AiErrorCode) => string;
    autoRetry?: { plan: AutoRetryPlan; when: string } | null;
    /** The settings, for the top-up pages the reader chose (`rechargePageKey`). */
    rechargePages?: Readonly<Record<string, string>>;
  },
): AiFailureView {
  if (failure.code) return { serviceCount: null, lines: [codeLine(failure.code, options.aiErrorMessageKey)] };
  if (failure.services.length === 0) {
    if (failure.kind === "timeout") {
      return { serviceCount: null, lines: [{ key: "ai.failure.timeoutAny", values: {}, action: { type: "retry" } }] };
    }
    if (failure.kind === "network" && !options.deviceOnline) {
      return { serviceCount: null, lines: [{ key: "ai.failure.offline", values: {}, action: { type: "retry" } }] };
    }
    return { serviceCount: null, lines: [{ key: "ai.requestFailed", values: {}, action: { type: "retry" } }] };
  }
  const plan = options.autoRetry?.plan ?? null;
  // A dead network fails every service the same way; one line says it.
  if (!options.deviceOnline && failure.services.every((service) => service.kind === "network")) {
    const key = plan?.type === "online" ? "ai.failure.offlineAuto" : "ai.failure.offline";
    return { serviceCount: null, lines: [{ key, values: {}, action: { type: "retry" } }] };
  }
  const lines = failure.services.map((service) => {
    const line = lineFor(service, options.nameOf(service), options.deviceOnline, options.rechargePages);
    const autoKey = AUTO_RETRY_KEYS[line.key];
    if (!autoKey || plan?.type !== "at" || !plan.profileIds.includes(service.profileId)) return line;
    return { ...line, key: autoKey, values: { ...line.values, when: options.autoRetry?.when ?? "" } };
  });
  return { serviceCount: failure.services.length > 1 ? failure.services.length : null, lines };
}

/**
 * The name a failure line gives a service: the one the 模型 page lists it
 * under (`serviceNameFrom`), so the reader finds it there. A custom service
 * known by neither a name nor an address goes by its model instead.
 */
export function serviceNameOf(
  service: Pick<AiServiceFailure, "label" | "provider" | "model"> & { site?: string | null },
  t: (key: string) => string,
): string {
  const name = serviceNameFrom(service.label, service.provider, service.site ?? null, t);
  if (name !== t("settings.models.serviceUnnamed")) return name;
  return service.model.trim() || t("ai.failure.thisService");
}

/** Whether a retry button belongs beside this failure. */
export function failureOffersRetry(view: AiFailureView): boolean {
  return view.lines.some((line) => line.action?.type === "retry");
}

/**
 * The failure as plain sentences, for a surface that can only show text — a
 * status line or a strip under a half-finished card. Buttons are left to
 * `AiFailureNotice` wherever there is room for them.
 */
export function aiFailureSentence(
  failure: AiFailure,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  const view = describeAiFailure(failure, {
    deviceOnline: typeof navigator === "undefined" ? true : navigator.onLine,
    nameOf: (service) => serviceNameOf(service, t),
    aiErrorMessageKey,
  });
  const lines = view.lines.map((line) => spaceCjkLatin(t(line.key, line.values)));
  if (view.serviceCount !== null) lines.unshift(t("ai.failure.allFailedInline", { count: view.serviceCount }));
  return lines.join(" ");
}

/** What a button that opens the top-up page says: 去充值, or 去看看 when unsure. */
export function rechargeLabelKey(action: { unsure?: true }): string {
  return action.unsure ? "ai.failure.action.look" : "ai.failure.action.recharge";
}

/** The kinds of action a failure offers, for a surface with its own buttons. */
export function aiFailureActionTypes(failure: AiFailure): Set<AiFailureAction["type"]> {
  const view = describeAiFailure(failure, {
    deviceOnline: true,
    nameOf: () => "",
    aiErrorMessageKey,
  });
  return new Set(view.lines.flatMap((line) => (line.action ? [line.action.type] : [])));
}
