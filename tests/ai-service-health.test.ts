import assert from "node:assert/strict";
import test from "node:test";

import type { AiCredential, AiProfile } from "../src/components/settings/ai-profile.ts";
import { groupServices } from "../src/components/settings/ai-services.ts";
import {
  foundAtLabel,
  modelToRecheck,
  recordedProblem,
  serviceProblem,
  serviceProblemFoundAt,
  serviceSite,
  type AiService,
} from "../src/components/settings/ai-service-view.ts";
import { backgroundHold, backgroundStatus } from "../src/utils/backgroundHold.ts";

/**
 * Audit item 1, E2b: a service a request found a problem with says so on the
 * 模型 page, with when it was found, until something answers on it again; and
 * background work waits on the reader instead of asking again.
 */

let next = 0;
function model(overrides: Partial<AiProfile>): AiProfile {
  next += 1;
  return {
    id: `model-${next}`,
    label: "中转站 A",
    provider: "custom",
    auth_mode: "api_key",
    base_url: "https://relay.example.com/v1",
    api_mode: "auto",
    model: "gpt-6-luna",
    temperature: 0.2,
    reasoning_effort: null,
    reasoning_effort_all_features: false,
    keep_alive: null,
    enabled: true,
    priority: next,
    state: "active",
    cooldown_until: null,
    last_error_kind: null,
    last_used_at: null,
    last_latency_ms: null,
    ...overrides,
  };
}

function key(profileId: string): AiCredential {
  return {
    id: `key-${profileId}`,
    profile_id: profileId,
    label: "Key",
    masked_suffix: "abcd",
    enabled: true,
    priority: 0,
    state: "active",
    cooldown_until: null,
    last_error_kind: null,
    last_used_at: null,
  };
}

function service(...profiles: AiProfile[]): AiService {
  const [group] = groupServices(profiles, (id) => [key(id)]);
  return group;
}

test("only a reason that belongs to the whole service counts, and only until an answer", () => {
  assert.equal(recordedProblem({ state: "quota", last_error_kind: "quota" }), "quota");
  assert.equal(recordedProblem({ state: "cooldown", last_error_kind: "still_busy" }), "stillBusy");
  assert.equal(recordedProblem({ state: "cooldown", last_error_kind: "region" }), "region");
  assert.equal(recordedProblem({ state: "cooldown", last_error_kind: "auth" }), "keyRejected");
  assert.equal(recordedProblem({ state: "invalid", last_error_kind: null }), "keyRejected");
  // A model the service does not have, or a busy minute, is not the service's.
  assert.equal(recordedProblem({ state: "cooldown", last_error_kind: "model_not_found" }), null);
  assert.equal(recordedProblem({ state: "cooldown", last_error_kind: "rate_limit" }), null);
  // An answer since sets the model back to active.
  assert.equal(recordedProblem({ state: "active", last_error_kind: null }), null);
});

test("the row says what was found and when, and asks the model that found it", () => {
  const fine = model({});
  const spent = model({ model: "gpt-6.1-terra", state: "quota", last_error_kind: "quota", last_used_at: 1_000 });
  const spentLater = model({ model: "gpt-6.2-sol", state: "quota", last_error_kind: "quota", last_used_at: 5_000 });
  const relay = service(fine, spent, spentLater);
  assert.equal(serviceProblem(relay), "quota");
  assert.equal(serviceProblemFoundAt(relay, "quota"), 5_000);
  assert.equal(modelToRecheck(relay)?.id, spent.id);
  assert.equal(serviceSite(relay), "https://relay.example.com");

  const busy = service(model({ state: "cooldown", last_error_kind: "still_busy", last_used_at: 7 }));
  assert.equal(serviceProblem(busy), "stillBusy");
  assert.equal(serviceProblemFoundAt(busy, "stillBusy"), 7);

  // Nothing found: no time, and 「重新检测」 asks the first model in use.
  const quiet = service(model({ enabled: false }), model({}));
  assert.equal(serviceProblem(quiet), null);
  assert.equal(serviceProblemFoundAt(quiet, null), null);
  assert.equal(modelToRecheck(quiet)?.id, quiet.profiles[1].id);
});

test("a key known only by name outranks a balance, and has no time", () => {
  const relay = service(model({ state: "quota", last_error_kind: "quota", last_used_at: 9 }));
  const elsewhere: AiService = { ...relay, credentials: relay.credentials.map((item) => ({ ...item, on_this_device: false })) };
  assert.equal(serviceProblem(elsewhere), "keyNotHere");
  assert.equal(serviceProblemFoundAt(elsewhere, "keyNotHere"), null);
});

test("a preset service is reached at its preset's address", () => {
  const deepseek = service(model({ provider: "deepseek", base_url: null, label: "" }));
  assert.equal(serviceSite(deepseek), "https://api.deepseek.com");
});

test("when it was found reads as a time today, and with the day before that", () => {
  const now = new Date(2026, 11, 6, 23, 30).getTime();
  const today = new Date(2026, 11, 6, 23, 10).getTime();
  const yesterday = new Date(2026, 11, 5, 23, 10).getTime();
  assert.equal(foundAtLabel(today, now, "zh-CN"), "23:10");
  assert.match(foundAtLabel(yesterday, now, "zh-CN"), /12月5日.*23:10/);
  assert.match(foundAtLabel(yesterday, now, "en"), /Dec 5/);
});

test("background work waits while its model needs the reader, and only then", () => {
  const spent = model({ state: "quota", last_error_kind: "quota", cooldown_until: 99, last_used_at: 9 });
  const hold = backgroundHold([spent], spent.id);
  assert.deepEqual(hold, {
    profileId: spent.id,
    label: "中转站 A",
    provider: "custom",
    model: "gpt-6-luna",
    site: "https://relay.example.com",
    kind: "quota",
    status: null,
    retryAt: 99,
  });
  // Past its rest it still holds: nothing has answered on it since.
  assert.equal(backgroundHold([{ ...spent, cooldown_until: null }], spent.id)?.kind, "quota");
  // Busy for a minute, answered since, not the background model, none chosen.
  assert.equal(backgroundHold([model({ id: "b", state: "cooldown", last_error_kind: "rate_limit" })], "b"), null);
  assert.equal(backgroundHold([{ ...spent, state: "active", last_error_kind: null }], spent.id), null);
  assert.equal(backgroundHold([spent], "another"), null);
  assert.equal(backgroundHold([spent], ""), null);
});

test("the page says background work slowed down only when nothing holds it", () => {
  const running = model({ id: "bg", label: "中转站 A", provider: "custom", base_url: "https://relay.example.com/v1", model: "gpt-6-luna" });
  const slowed = backgroundStatus([running], "bg", 1_000);
  assert.equal(slowed?.kind, "slowed");
  assert.deepEqual(slowed?.kind === "slowed" ? [slowed.service.label, slowed.service.site] : null, ["中转站 A", "https://relay.example.com"]);
  // Nothing to say without a recent slowdown, or without the model.
  assert.equal(backgroundStatus([running], "bg", null), null);
  assert.equal(backgroundStatus([running], "other", 1_000), null);
  assert.equal(backgroundStatus([running], "", 1_000), null);
  // A stop needs the reader, so it wins over a slowdown.
  const spent = { ...running, state: "quota", last_error_kind: "quota", cooldown_until: 99 };
  assert.equal(backgroundStatus([spent], "bg", 1_000)?.kind, "held");
});
