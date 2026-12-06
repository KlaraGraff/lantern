import assert from "node:assert/strict";
import test from "node:test";

import { estimateYuan, formatYuan, knownModel, modelDisplayName, DISCUSSION_TURN } from "../src/components/settings/ai-prices.ts";
import { flatOrder, groupServices, normalizedBaseUrl } from "../src/components/settings/ai-services.ts";
import { defaultServiceName, modelFullName, serviceNameFrom } from "../src/components/settings/ai-names.ts";
import { LUNA_NOTICE_DISMISSED_KEY, wantsLunaNotice } from "../src/components/settings/luna-notice.ts";
import { isUsableHere, roleRoute } from "../src/components/settings/role-route.ts";

const t = (key: string) => ({
  "settings.ai.presetName.deepseek": "DeepSeek",
  "settings.models.serviceUnnamed": "还没填地址的服务",
} as Record<string, string>)[key] ?? key;

function profile(id: string, priority: number, extra: Record<string, unknown> = {}) {
  return { id, priority, provider: "custom", auth_mode: "api_key", base_url: "https://api.relay.example/v1", ...extra };
}

test("prices: a relay's prefixed or dated id is the maker's model", () => {
  assert.equal(knownModel("openai/gpt-6-luna")?.id, "gpt-6-luna");
  assert.equal(knownModel("gpt-6-luna-2026-10-01")?.id, "gpt-6-luna");
  assert.equal(knownModel("qwen3.5-plus"), undefined);
  assert.equal(modelDisplayName("gpt-6.1-terra"), "GPT-6.1 Terra");
  assert.equal(estimateYuan("qwen3.5-plus", DISCUSSION_TURN, 100), null);
});

test("prices: rough sums never read as free", () => {
  assert.equal(formatYuan(0.0004), "0.0004");
  assert.equal(formatYuan(0.62), "0.6");
  assert.equal(formatYuan(3.46), "3.5");
  assert.equal(formatYuan(12.6), "13");
});

test("services: one address with or without /v1 and a trailing slash", () => {
  assert.equal(normalizedBaseUrl("https://API.relay.example/v1/"), normalizedBaseUrl("https://api.relay.example"));
});

test("services: models sharing provider, address and key are one service, in calling order", () => {
  const profiles = [
    profile("luna", 0),
    profile("deepseek", 1, { provider: "deepseek", base_url: "https://api.deepseek.com" }),
    profile("terra", 2),
    profile("other-key", 3),
  ];
  const keys: Record<string, { masked_suffix: string }[]> = {
    luna: [{ masked_suffix: "3f9a" }],
    terra: [{ masked_suffix: "3f9a" }],
    deepseek: [{ masked_suffix: "a1b2" }],
    "other-key": [{ masked_suffix: "zzzz" }],
  };
  const services = groupServices(profiles, (id) => keys[id]);
  assert.deepEqual(services.map((service) => service.profiles.map((item) => item.id)), [["luna", "terra"], ["deepseek"], ["other-key"]]);
  assert.deepEqual(flatOrder(services), ["luna", "terra", "deepseek", "other-key"]);
});

test("names: a service is its models' label, else the preset, else the host", () => {
  assert.equal(serviceNameFrom("BookRelay", "custom", "https://api.relay.example/v1", t), "BookRelay");
  assert.equal(serviceNameFrom("", "custom", "https://api.relay.example/v1", t), "api.relay.example");
  // What older installs named every custom model says nothing about which one.
  assert.equal(serviceNameFrom("自定义兼容 API", "custom", "https://api.relay.example/v1", t), "api.relay.example");
  assert.equal(serviceNameFrom("", "deepseek", "https://api.deepseek.com", t), "DeepSeek");
  assert.equal(defaultServiceName("custom", null, t), "还没填地址的服务");
});

test("names: 服务名 · 模型名, without repeating a name", () => {
  assert.equal(modelFullName("BookRelay", "gpt-6-luna"), "BookRelay · GPT-6 Luna");
  assert.equal(modelFullName("GPT-6 Luna", "gpt-6-luna"), "GPT-6 Luna");
});

test("Luna notice: only for a known model at least twice Luna's price", () => {
  assert.equal(wantsLunaNotice({ provider: "custom", model: "gpt-6.1-terra" }, {}), true);
  assert.equal(wantsLunaNotice({ provider: "deepseek", model: "deepseek-flash" }, {}), true);
  assert.equal(wantsLunaNotice({ provider: "custom", model: "gpt-6-luna" }, {}), false);
  // Cannot be priced: may be cheap or free to this reader.
  assert.equal(wantsLunaNotice({ provider: "custom", model: "qwen3.5-plus" }, {}), false);
  // A local model costs nothing per request.
  assert.equal(wantsLunaNotice({ provider: "ollama", model: "gpt-6.1-terra" }, {}), false);
  assert.equal(wantsLunaNotice({ provider: "custom", model: "gpt-6.1-terra" }, { [LUNA_NOTICE_DISMISSED_KEY]: "true" }), false);
  assert.equal(wantsLunaNotice(null, {}), false);
});

test("roles: discussion falls back down the list, lookup follows discussion, background never moves", () => {
  const a = { id: "a", priority: 0 };
  const b = { id: "b", priority: 1 };
  const c = { id: "c", priority: 2 };
  const all = [a, b, c];

  const fresh = roleRoute({ profiles: all, usable: all, settings: {} });
  assert.equal(fresh.discussion.first?.id, "a");
  assert.equal(fresh.lookup.first?.id, "a");
  assert.equal(fresh.background.first, undefined);

  const chosen = roleRoute({
    profiles: all,
    usable: all,
    settings: { ai_reading_profile_id: "b", ai_lookup_profile_id: "c", ai_background_profile_id: "c" },
  });
  assert.equal(chosen.discussion.first?.id, "b");
  assert.equal(chosen.lookup.first?.id, "c");
  assert.equal(chosen.background.first?.id, "c");

  // c chosen on another device but unusable here.
  const away = roleRoute({
    profiles: all,
    usable: [a, b],
    settings: { ai_reading_profile_id: "b", ai_lookup_profile_id: "c", ai_background_profile_id: "c" },
  });
  assert.equal(away.lookup.usable, false);
  assert.equal(away.lookup.first?.id, "b");
  assert.equal(away.background.usable, false);
  assert.equal(away.background.first, undefined);

  // A deleted discussion model: the list from the top.
  const gone = roleRoute({ profiles: all, usable: all, settings: { ai_reading_profile_id: "zzz" } });
  assert.equal(gone.discussion.chosen, undefined);
  assert.equal(gone.discussion.usable, false);
  assert.equal(gone.discussion.first?.id, "a");
});

test("usable here: on, set up, and holding a key where one is needed", () => {
  const base = { enabled: true, provider: "custom", auth_mode: "api_key" };
  assert.equal(isUsableHere(base, true, 1, false), true);
  assert.equal(isUsableHere(base, true, 0, false), false);
  assert.equal(isUsableHere({ ...base, enabled: false }, true, 1, false), false);
  assert.equal(isUsableHere(base, false, 1, false), false);
  assert.equal(isUsableHere({ ...base, provider: "ollama" }, true, 0, true), true);
  assert.equal(isUsableHere({ ...base, provider: "openai", auth_mode: "oauth" }, true, 0, false), true);
});
