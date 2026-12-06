/**
 * How a service and a model are named on screen (12-06, second batch H1b).
 *
 * A service's name is the `label` every one of its models carries — one name
 * for the service, kept in a column that already syncs, so nothing about the
 * stored shape changes. Where the models of one service disagree (an install
 * from before services existed), the first in calling order wins.
 *
 * A model is then 「服务名 · 模型名」 wherever one has to be told apart from
 * another: the role menus, the notice that a request moved on, a key missing
 * on this device.
 */
import { modelDisplayName } from "./ai-prices.ts";
import { serviceHost } from "./ai-services.ts";
import { presetFor } from "./aiPresets.ts";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Names a `custom` model used to be given before the reader could name a
 * service. They describe the kind of service, not which one, so the address
 * says more.
 */
const GENERIC_CUSTOM_LABELS = new Set(
  ["自定义兼容 API", "Custom Compatible API", "自定义（OpenAI 兼容）", "Custom (OpenAI-compatible)"].map((label) => label.toLowerCase()),
);

/** What a service is called when the reader has not named it: the preset's name, or the address's host. */
export function defaultServiceName(provider: string, baseUrl: string | null, t: Translate): string {
  const preset = presetFor(provider);
  if (provider !== "custom" && preset) return t(preset.nameKey);
  return serviceHost(baseUrl) || t("settings.models.serviceUnnamed");
}

/** A service's name from the label its models carry, falling back to {@link defaultServiceName}. */
export function serviceNameFrom(
  label: string | null | undefined,
  provider: string,
  baseUrl: string | null,
  t: Translate,
): string {
  const own = (label ?? "").trim();
  if (own && !(provider === "custom" && GENERIC_CUSTOM_LABELS.has(own.toLowerCase()))) return own;
  return defaultServiceName(provider, baseUrl, t);
}

/** 「服务名 · 模型名」, or just the model when the service's name would only repeat it. */
export function modelFullName(serviceName: string, modelId: string): string {
  const model = modelDisplayName(modelId);
  if (!serviceName || serviceName.toLowerCase() === model.toLowerCase()) return model;
  return `${serviceName} · ${model}`;
}

/** {@link modelFullName} for a profile as the backend reports it. */
export function profileFullName(
  profile: { label: string; provider: string; base_url: string | null; model: string },
  t: Translate,
): string {
  return modelFullName(serviceNameFrom(profile.label, profile.provider, profile.base_url, t), profile.model);
}
