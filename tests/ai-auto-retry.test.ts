import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTO_RETRY_WINDOW_MS,
  MAX_AUTO_RETRIES,
  autoRetryPlan,
  failureSignature,
  mayAutoRetry,
  noteAutoRetry,
  resetAutoRetries,
} from "../src/utils/aiAutoRetry.ts";
import { describeAiFailure, serviceNameOf, type AiFailure, type AiServiceFailure } from "../src/utils/aiFailure.ts";
import { aiErrorMessageKey } from "../src/utils/aiError.ts";

/**
 * Audit item 1: when every service fails for a reason that passes by itself,
 * the card says when it will try again and really does; a reason the reader
 * has to fix never retries on a timer.
 */

const NOW = 1_800_000_000_000;

function service(overrides: Partial<AiServiceFailure>): AiServiceFailure {
  return {
    profileId: "deepseek",
    label: "DeepSeek",
    provider: "deepseek",
    model: "deepseek-flash",
    site: "https://api.deepseek.com",
    kind: "rate_limit",
    status: 429,
    retryAt: NOW + 60_000,
    ...overrides,
  };
}

function failure(services: AiServiceFailure[]): AiFailure {
  return { kind: services[services.length - 1]?.kind ?? "network", code: null, services };
}

test("a busy service retries when it said it would be ready", () => {
  const plan = autoRetryPlan(failure([service({})]), { now: NOW, deviceOnline: true });
  assert.deepEqual(plan, { type: "at", at: NOW + 60_000, profileIds: ["deepseek"] });
});

test("errors on the service's side and slow answers pass by themselves too", () => {
  for (const kind of ["provider_5xx", "timeout"]) {
    const plan = autoRetryPlan(failure([service({ kind, retryAt: NOW + 30_000 })]), { now: NOW, deviceOnline: true });
    assert.equal(plan?.type, "at", kind);
  }
});

test("a reason the reader has to fix never retries on a timer", () => {
  for (const kind of ["quota", "still_busy", "credential_invalid", "key_missing", "auth", "permission", "region", "model_not_found", "network", "interrupted", "protocol", "request"]) {
    const plan = autoRetryPlan(failure([service({ kind, retryAt: NOW + 30_000 })]), { now: NOW, deviceOnline: true });
    assert.equal(plan, null, kind);
  }
});

test("with one service out of credit and one busy, it waits for the busy one", () => {
  const plan = autoRetryPlan(
    failure([
      service({ profileId: "relay", label: "中转站 A", provider: "custom", kind: "quota", retryAt: NOW + 3_600_000 }),
      service({ retryAt: NOW + 45_000 }),
    ]),
    { now: NOW, deviceOnline: true },
  );
  assert.deepEqual(plan, { type: "at", at: NOW + 45_000, profileIds: ["deepseek"] });
});

test("the earliest due service sets the time", () => {
  const plan = autoRetryPlan(
    failure([
      service({ profileId: "a", retryAt: NOW + 60_000 }),
      service({ profileId: "b", kind: "provider_5xx", retryAt: NOW + 30_000 }),
    ]),
    { now: NOW, deviceOnline: true },
  );
  assert.equal(plan?.type === "at" ? plan.at : null, NOW + 30_000);
});

test("never sooner than two seconds, so the card is read before it goes", () => {
  const plan = autoRetryPlan(failure([service({ retryAt: NOW - 1_000 })]), { now: NOW, deviceOnline: true });
  assert.equal(plan?.type === "at" ? plan.at : null, NOW + 2_000);
});

test("a wait past ten minutes is left to the reader", () => {
  const plan = autoRetryPlan(failure([service({ retryAt: NOW + 11 * 60_000 })]), { now: NOW, deviceOnline: true });
  assert.equal(plan, null);
});

test("a failure kept from earlier does not retry when it is shown again", () => {
  const plan = autoRetryPlan(failure([service({ retryAt: NOW - 60_000 })]), { now: NOW, deviceOnline: true });
  assert.equal(plan, null);
  // Nothing says when it happened: no timer either.
  assert.equal(autoRetryPlan(failure([service({ retryAt: null })]), { now: NOW, deviceOnline: true }), null);
  assert.equal(autoRetryPlan({ kind: "code", code: "AI_STREAM_FAILED", services: [] }, { now: NOW, deviceOnline: true }), null);
  assert.equal(autoRetryPlan({ kind: "timeout", code: null, services: [] }, { now: NOW, deviceOnline: true }), null);
});

test("offline, it retries once the device is back online", () => {
  const dropped = failure([service({ kind: "network", retryAt: NOW + 30_000 })]);
  assert.deepEqual(autoRetryPlan(dropped, { now: NOW, deviceOnline: false }), { type: "online" });
  // Online and still unreachable: an address or a proxy, which a timer won't fix.
  assert.equal(autoRetryPlan(dropped, { now: NOW, deviceOnline: true }), null);
});

test("the same failure retries by itself three times in ten minutes, then waits for the reader", () => {
  resetAutoRetries();
  const signature = failureSignature(failure([service({})]));
  for (let attempt = 0; attempt < MAX_AUTO_RETRIES; attempt += 1) {
    assert.equal(mayAutoRetry(signature, NOW + attempt * 1_000), true);
    noteAutoRetry(signature, NOW + attempt * 1_000);
  }
  assert.equal(mayAutoRetry(signature, NOW + 5_000), false);
  assert.equal(mayAutoRetry(signature, NOW + AUTO_RETRY_WINDOW_MS + 5_000), true);
  // A different reason is a different failure, with its own count.
  assert.equal(mayAutoRetry(failureSignature(failure([service({ kind: "timeout" })])), NOW + 5_000), true);
  resetAutoRetries();
});

test("the signature is the services and how each failed, not when", () => {
  assert.equal(
    failureSignature(failure([service({ retryAt: NOW })])),
    failureSignature(failure([service({ retryAt: NOW + 99_000 })])),
  );
  assert.notEqual(
    failureSignature(failure([service({})])),
    failureSignature(failure([service({ profileId: "other" })])),
  );
});

function describe(value: AiFailure, autoRetry: Parameters<typeof describeAiFailure>[1]["autoRetry"], deviceOnline = true) {
  return describeAiFailure(value, {
    deviceOnline,
    nameOf: (item) => serviceNameOf(item, (key) => key),
    aiErrorMessageKey,
    autoRetry,
  });
}

test("the line of a service that will be retried says when", () => {
  const busy = failure([
    service({ profileId: "relay", label: "中转站 A", provider: "custom", kind: "quota", retryAt: NOW + 3_600_000 }),
    service({}),
  ]);
  const view = describe(busy, { plan: { type: "at", at: NOW + 60_000, profileIds: ["deepseek"] }, when: "1 分钟" });
  assert.equal(view.lines[0].key, "ai.failure.quota");
  assert.equal(view.lines[0].action?.type, "recharge");
  assert.equal(view.lines[1].key, "ai.failure.rateLimitAuto");
  assert.equal(view.lines[1].values.when, "1 分钟");
  // The reader can still press Retry rather than wait.
  assert.equal(view.lines[1].action?.type, "retry");
});

test("without a plan the lines read as before", () => {
  const view = describe(failure([service({})]), null);
  assert.equal(view.lines[0].key, "ai.failure.rateLimit");
});

test("offline with a plan, the one line says it will try again once connected", () => {
  const dropped = failure([service({ kind: "network" }), service({ profileId: "b", kind: "network" })]);
  assert.equal(describe(dropped, { plan: { type: "online" }, when: "" }, false).lines[0].key, "ai.failure.offlineAuto");
  assert.equal(describe(dropped, null, false).lines[0].key, "ai.failure.offline");
});
