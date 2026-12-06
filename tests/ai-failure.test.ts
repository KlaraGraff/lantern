import assert from "node:assert/strict";
import test from "node:test";

import {
  aiFailureContent,
  aiFailureOf,
  describeAiFailure,
  isAiFailureContent,
  isLocalSite,
  parseAiFailure,
  rechargeLabelKey,
  rechargePageKey,
  rechargeUrlFor,
  serviceNameOf,
  spaceCjkLatin,
  type AiFailure,
  type AiServiceFailure,
} from "../src/utils/aiFailure.ts";
import { aiErrorMessageKey } from "../src/utils/aiError.ts";

/**
 * Before this, a failed answer in a discussion said "That answer didn't come
 * through" whatever happened: a relay out of credit, a retired model and a
 * dropped connection all read the same, and none of them said which service.
 */

function service(overrides: Partial<AiServiceFailure>): AiServiceFailure {
  return {
    profileId: "p1",
    label: "DeepSeek",
    provider: "deepseek",
    model: "deepseek-flash",
    site: "https://api.deepseek.com",
    kind: "quota",
    status: 402,
    retryAt: null,
    ...overrides,
  };
}

function wire(kind: string, services: AiServiceFailure[]): string {
  return `AI error: AI_ROUTE_FAILED ${JSON.stringify({ kind, services })}`;
}

function describe(failure: AiFailure, deviceOnline = true) {
  return describeAiFailure(failure, {
    deviceOnline,
    nameOf: (item) => serviceNameOf(item, (key) => key),
    aiErrorMessageKey,
  });
}

test("reads a route failure out of the error the command rejected with", () => {
  const failure = parseAiFailure(wire("quota", [service({})]));
  assert.equal(failure?.kind, "quota");
  assert.equal(failure?.code, null);
  assert.equal(failure?.services.length, 1);
  assert.equal(failure?.services[0].site, "https://api.deepseek.com");
});

test("keeps the configuration codes it always knew", () => {
  assert.equal(parseAiFailure("AI_KEYS_DISABLED")?.code, "AI_KEYS_DISABLED");
  assert.equal(parseAiFailure("AI_TOTAL_TIMEOUT")?.kind, "timeout");
  assert.equal(parseAiFailure("sqlite: database is locked"), null);
  assert.equal(aiFailureOf("sqlite: database is locked").code, "AI_STREAM_FAILED");
});

test("a discussion that is busy or gone says so, with nothing to retry", () => {
  for (const [code, key] of [
    ["AI_CHAT_ANSWER_BUSY", "ai.answerBusy"],
    ["AI_CHAT_NOT_FOUND", "ai.chatNotFound"],
    ["AI_CHAT_MESSAGE_NOT_FOUND", "ai.chatMessageNotFound"],
  ]) {
    assert.equal(aiFailureContent(`AI error: ${code}`), code);
    const view = describe(aiFailureOf(code));
    assert.equal(view.lines[0].key, key);
    assert.equal(view.lines[0].action, null);
  }
});

test("a broken payload is not mistaken for a failure it cannot describe", () => {
  assert.equal(parseAiFailure("AI_ROUTE_FAILED {not json"), null);
  assert.equal(isAiFailureContent("AI_ROUTE_FAILED {not json"), false);
});

test("a failed answer keeps the failure as its content, and only failures count as one", () => {
  const content = aiFailureContent(wire("network", [service({ kind: "network", status: null })]));
  assert.ok(content.startsWith("AI_ROUTE_FAILED "));
  assert.equal(isAiFailureContent(content), true);
  assert.equal(aiFailureContent("something unexpected"), "AI_STREAM_FAILED");
  assert.equal(isAiFailureContent("AI_STREAM_FAILED"), true);
  assert.equal(isAiFailureContent("An answer that mentions AI_STREAM_FAILED in passing."), false);
});

test("each kind says which service and offers its one action", () => {
  const cases: Array<[string, string, string | null]> = [
    ["quota", "ai.failure.quota", "recharge"],
    ["still_busy", "ai.failure.stillBusy", "recharge"],
    ["credential_invalid", "ai.failure.credentialInvalid", "settings"],
    ["key_missing", "ai.failure.keyMissing", "settings"],
    ["auth", "ai.failure.auth", "settings"],
    ["permission", "ai.failure.permission", "settings"],
    ["region", "ai.failure.region", "settings"],
    ["model_not_found", "ai.failure.modelNotFound", "model"],
    ["context_too_long", "ai.failure.contextTooLong", "model"],
    ["policy", "ai.failure.policy", "model"],
    ["rate_limit", "ai.failure.rateLimit", "retry"],
    ["provider_5xx", "ai.failure.provider5xx", "retry"],
    ["timeout", "ai.failure.timeout", "retry"],
    ["network", "ai.failure.network", "retry"],
    ["interrupted", "ai.failure.interrupted", "retry"],
    ["protocol", "ai.failure.protocol", "settings"],
    ["request", "ai.failure.requestStatus", "settings"],
  ];
  for (const [kind, key, action] of cases) {
    const view = describe({ kind, code: null, services: [service({ kind })] });
    assert.equal(view.lines.length, 1, kind);
    assert.equal(view.lines[0].key, key, kind);
    assert.equal(view.lines[0].action?.type ?? null, action, kind);
    assert.equal(view.lines[0].values.service, "DeepSeek", kind);
  }
});

test("an empty balance says 去充值; a service that only kept saying it was busy says 去看看", () => {
  const quota = describe({ kind: "quota", code: null, services: [service({ kind: "quota" })] }).lines[0].action;
  const busy = describe({ kind: "still_busy", code: null, services: [service({ kind: "still_busy" })] }).lines[0].action;
  assert.equal(quota?.type, "recharge");
  assert.equal(busy?.type, "recharge");
  // The same page either way; only how sure the button sounds differs.
  assert.equal(quota?.type === "recharge" && busy?.type === "recharge" && quota.url === busy.url, true);
  assert.equal(quota?.type === "recharge" ? rechargeLabelKey(quota) : null, "ai.failure.action.recharge");
  assert.equal(busy?.type === "recharge" ? rechargeLabelKey(busy) : null, "ai.failure.action.look");
});

test("a dropped connection and a dead network are told apart", () => {
  const failure: AiFailure = { kind: "network", code: null, services: [service({ kind: "network" })] };
  assert.equal(describe(failure, true).lines[0].key, "ai.failure.network");
  assert.equal(describe(failure, false).lines[0].key, "ai.failure.offline");
  const cutOff: AiFailure = { kind: "interrupted", code: null, services: [service({ kind: "interrupted" })] };
  assert.equal(describe(cutOff, true).lines[0].key, "ai.failure.interrupted");
});

test("a local model is asked whether it is running, and never offered a top-up", () => {
  const local = service({ provider: "custom", label: "Study Mac", site: "http://192.168.1.20:11434", kind: "network" });
  assert.equal(describe({ kind: "network", code: null, services: [local] }).lines[0].key, "ai.failure.localUnreachable");
  assert.equal(rechargeUrlFor(local), null);
  assert.equal(rechargeUrlFor({ provider: "ollama", site: "http://localhost:11434" }), null);
  assert.equal(isLocalSite("http://[::1]:1234"), true);
  assert.equal(isLocalSite("https://api.example.com"), false);
});

test("top-up goes to the provider's own page, or to a relay's home page", () => {
  assert.equal(rechargeUrlFor({ provider: "deepseek", site: "https://api.deepseek.com" }), "https://platform.deepseek.com/top_up");
  assert.equal(rechargeUrlFor({ provider: "openai", site: "https://api.openai.com" }), "https://platform.openai.com/settings/organization/billing/overview");
  assert.equal(rechargeUrlFor({ provider: "custom", site: "https://api.example.com" }), "https://api.example.com/");
  // A built-in provider pointed at someone else's address bills there, not at the provider.
  assert.equal(rechargeUrlFor({ provider: "openai", site: "https://relay.example.com" }), "https://relay.example.com/");
});

test("「去充值」 opens the page the reader chose for that address, but never for a local model", () => {
  const pages = {
    [rechargePageKey("https://relay.example.com/v1")]: "https://relay.example.com/console/topup",
    [rechargePageKey("http://192.168.1.5:8000")]: "https://example.com/",
  };
  assert.equal(rechargePageKey("https://relay.example.com/v1"), "ai_recharge_page:https://relay.example.com");
  assert.equal(
    rechargeUrlFor({ provider: "custom", site: "https://relay.example.com" }, pages),
    "https://relay.example.com/console/topup",
  );
  assert.equal(rechargeUrlFor({ provider: "custom", site: "https://other.example.com" }, pages), "https://other.example.com/");
  assert.equal(rechargeUrlFor({ provider: "custom", site: "http://192.168.1.5:8000" }, pages), null);
  // An empty choice is no choice.
  assert.equal(
    rechargeUrlFor({ provider: "deepseek", site: "https://api.deepseek.com" }, { [rechargePageKey("https://api.deepseek.com")]: " " }),
    "https://platform.deepseek.com/top_up",
  );
  const view = describeAiFailure(
    { kind: "quota", code: null, services: [service({ site: "https://relay.example.com" })] },
    { deviceOnline: true, nameOf: () => "中转站 A", aiErrorMessageKey: (code) => code, rechargePages: pages },
  );
  assert.deepEqual(view.lines[0].action, { type: "recharge", url: "https://relay.example.com/console/topup" });
});

test("every service the route tried gets its own line", () => {
  const view = describe({
    kind: "credential_invalid",
    code: null,
    services: [
      service({ label: "Relay A", provider: "custom", site: "https://api.relay-a.example", kind: "quota" }),
      service({ kind: "credential_invalid", status: 401 }),
    ],
  });
  assert.equal(view.serviceCount, 2);
  assert.deepEqual(view.lines.map((line) => line.key), ["ai.failure.quota", "ai.failure.credentialInvalid"]);
  assert.deepEqual(view.lines[0].action, { type: "recharge", url: "https://api.relay-a.example/" });
});

test("a dead network fails every service the same way, and says so once", () => {
  const view = describe(
    {
      kind: "network",
      code: null,
      services: [service({ kind: "network" }), service({ profileId: "p2", label: "OpenAI", kind: "network" })],
    },
    false,
  );
  assert.equal(view.serviceCount, null);
  assert.deepEqual(view.lines.map((line) => line.key), ["ai.failure.offline"]);
});

test("a service with no label is named after its provider, then its model", () => {
  const t = (key: string) => (key === "settings.ai.presetName.deepseek" ? "DeepSeek" : key);
  assert.equal(serviceNameOf({ label: " ", provider: "deepseek", model: "deepseek-flash" }, t), "DeepSeek");
  assert.equal(serviceNameOf({ label: "", provider: "custom", model: "gpt-6-luna" }, t), "gpt-6-luna");
  assert.equal(serviceNameOf({ label: "", provider: "custom", model: "" }, t), "ai.failure.thisService");
});

test("a service goes by the name the 模型 page lists it under", () => {
  const t = (key: string) => key;
  const site = "https://relay.example.com";
  assert.equal(serviceNameOf({ label: "中转站 A", provider: "custom", model: "gpt-6-luna", site }, t), "中转站 A");
  // The name custom models were given before services could be named says
  // only what kind of service it is; the address says which.
  assert.equal(serviceNameOf({ label: "自定义兼容 API", provider: "custom", model: "gpt-6-luna", site }, t), "relay.example.com");
  assert.equal(serviceNameOf({ label: "", provider: "custom", model: "gpt-6-luna", site }, t), "relay.example.com");
});

test("names sit in a Chinese sentence with a space only where Latin meets Chinese", () => {
  assert.equal(spaceCjkLatin("连不上DeepSeek，看看网络。"), "连不上 DeepSeek，看看网络。");
  assert.equal(spaceCjkLatin("连不上书房 Mac，看看模型服务是否在运行。"), "连不上书房 Mac，看看模型服务是否在运行。");
  assert.equal(spaceCjkLatin("DeepSeek里找不到deepseek-v4-flash，可能已经下线。"), "DeepSeek 里找不到 deepseek-v4-flash，可能已经下线。");
  assert.equal(spaceCjkLatin("Couldn't reach DeepSeek."), "Couldn't reach DeepSeek.");
});
