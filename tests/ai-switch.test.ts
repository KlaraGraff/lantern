import assert from "node:assert/strict";
import test from "node:test";

import {
  claimRouteSwitch,
  deliverRouteSwitch,
  needsTheReader,
  parseRouteSwitch,
  routeSwitchLine,
  type AiRouteSwitch,
} from "../src/utils/aiSwitch.ts";

/**
 * Audit item 1: when another service answers because the first one needs the
 * reader (credit, a key, a model name, a region), one line under the answer
 * says so with the one thing to do. A service that was only busy is left
 * quietly.
 */

const t = (key: string) => key;

function change(overrides: Partial<AiRouteSwitch>): AiRouteSwitch {
  return {
    fromProfileId: "relay",
    fromLabel: "中转站 A",
    fromProvider: "custom",
    fromModel: "gpt-6-luna",
    fromSite: "https://relay.example.com",
    toProfileId: "deepseek",
    toLabel: "DeepSeek",
    toProvider: "deepseek",
    toModel: "deepseek-flash",
    toSite: "https://api.deepseek.com",
    reason: "quota",
    recoversAt: null,
    eventName: "ai-stream-chunk-1",
    ...overrides,
  };
}

test("reads the router's event", () => {
  const parsed = parseRouteSwitch({
    from_profile_id: "relay",
    from_label: "中转站 A",
    from_provider: "custom",
    from_model: "gpt-6-luna",
    from_site: "https://relay.example.com",
    to_profile_id: "deepseek",
    to_label: "DeepSeek",
    to_provider: "deepseek",
    to_model: "deepseek-flash",
    to_site: "https://api.deepseek.com",
    reason: "quota",
    recovers_at: 123,
    event_name: "ai-stream-chunk-1",
  });
  assert.deepEqual(parsed, change({ recoversAt: 123 }));
  assert.equal(parseRouteSwitch({ from_profile_id: "a" }), null);
  assert.equal(parseRouteSwitch(null), null);
});

test("a relay out of credit says so, names who answered, and offers its home page", () => {
  const line = routeSwitchLine(change({}), t);
  assert.equal(line?.key, "ai.switch.quota");
  // The service that failed; the model that answered, as 「服务名 · 模型名」.
  assert.deepEqual(line?.values, { from: "中转站 A", to: "DeepSeek · DeepSeek Flash", model: "GPT-6 Luna" });
  assert.deepEqual(line?.action, { type: "recharge", url: "https://relay.example.com/" });
});

test("each reason the reader has to fix has its own line and action", () => {
  const expected: Record<string, [string, string | undefined]> = {
    quota: ["ai.switch.quota", "recharge"],
    still_busy: ["ai.switch.stillBusy", "recharge"],
    credential_invalid: ["ai.switch.credentialInvalid", "settings"],
    key_missing: ["ai.switch.keyMissing", "settings"],
    auth: ["ai.switch.auth", "settings"],
    permission: ["ai.switch.permission", "settings"],
    region: ["ai.switch.region", "settings"],
    model_not_found: ["ai.switch.modelNotFound", "model"],
  };
  for (const [reason, [key, action]] of Object.entries(expected)) {
    assert.equal(needsTheReader(reason), true, reason);
    const line = routeSwitchLine(change({ reason }), t);
    assert.equal(line?.key, key, reason);
    assert.equal(line?.action?.type, action, reason);
  }
});

test("a busy, slow or failing service is left quietly", () => {
  for (const reason of ["rate_limit", "provider_5xx", "timeout", "network", "interrupted", null]) {
    assert.equal(routeSwitchLine(change({ reason }), t), null, String(reason));
  }
});

test("a local model out of reach has nothing to top up", () => {
  const line = routeSwitchLine(change({ fromProvider: "ollama", fromLabel: "", fromSite: "http://127.0.0.1:11434", reason: "quota" }), t);
  assert.deepEqual(line?.action, { type: "settings" });
});

test("two models of one service name the model that answered", () => {
  const line = routeSwitchLine(change({ fromLabel: "DeepSeek", fromProvider: "deepseek", fromModel: "deepseek-pro", reason: "model_not_found" }), t);
  assert.equal(line?.values.from, "DeepSeek");
  assert.equal(line?.values.to, "DeepSeek · DeepSeek Flash");
});

test("a relay still carrying the old generic name is named by its address", () => {
  const line = routeSwitchLine(change({ fromLabel: "自定义兼容 API" }), t);
  assert.equal(line?.values.from, "relay.example.com");
});

test("an answer on screen claims its switch; one that left gets nothing", () => {
  const received: AiRouteSwitch[] = [];
  const release = claimRouteSwitch("ai-stream-chunk-1", (item) => { received.push(item); });
  assert.equal(deliverRouteSwitch(change({})), true);
  assert.equal(received.length, 1);
  release();
  assert.equal(deliverRouteSwitch(change({})), false);
  assert.equal(deliverRouteSwitch(change({ eventName: "ai-lookup-chunk-9" })), false);
});

test("a newer claim on the same request replaces the older one", () => {
  const first: AiRouteSwitch[] = [];
  const second: AiRouteSwitch[] = [];
  const releaseFirst = claimRouteSwitch("ai-stream-chunk-2", (item) => { first.push(item); });
  const releaseSecond = claimRouteSwitch("ai-stream-chunk-2", (item) => { second.push(item); });
  // Releasing the older claim must not drop the newer one.
  releaseFirst();
  assert.equal(deliverRouteSwitch(change({ eventName: "ai-stream-chunk-2" })), true);
  assert.equal(first.length, 0);
  assert.equal(second.length, 1);
  releaseSecond();
});

test("a claim whose answer is gone hands the switch back, to show as a toast", () => {
  const release = claimRouteSwitch("ai-stream-chunk-3", () => false);
  assert.equal(deliverRouteSwitch(change({ eventName: "ai-stream-chunk-3" })), false);
  release();
});
