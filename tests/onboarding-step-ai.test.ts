import test from "node:test";
import assert from "node:assert/strict";
import { defaultRoles, reconcileRoles, roleSettings } from "../src/components/onboarding/step-ai-roles.ts";
import { cheapestModel, commonModelsFor, LOOKUP } from "../src/components/settings/ai-prices.ts";

const id = (model: string) => `p-${model}`;

test("one model does every job, and lookups follow discussions", () => {
  assert.equal(defaultRoles(["gpt-6-luna"]), null);
  assert.deepEqual(roleSettings(id, ["gpt-6-luna"], null), {
    ai_reading_profile_id: "p-gpt-6-luna",
    ai_lookup_profile_id: "",
    ai_background_profile_id: "p-gpt-6-luna",
  });
});

test("with several, the cheapest takes lookups and background, the dearest of the rest takes discussions", () => {
  const picked = ["gpt-6-luna", "deepseek-flash", "gpt-6.1-terra"];
  assert.deepEqual(defaultRoles(picked), { cheap: "gpt-6-luna", discussion: "gpt-6.1-terra" });
  assert.deepEqual(roleSettings(id, picked, defaultRoles(picked)), {
    ai_reading_profile_id: "p-gpt-6.1-terra",
    ai_lookup_profile_id: "p-gpt-6-luna",
    ai_background_profile_id: "p-gpt-6-luna",
  });
});

test("models Lantern cannot price never win the cheap job over one it can", () => {
  assert.deepEqual(defaultRoles(["my-local-model", "deepseek-v4-pro"]), { cheap: "deepseek-v4-pro", discussion: "my-local-model" });
  assert.deepEqual(defaultRoles(["a", "b"]), { cheap: "a", discussion: "b" });
});

test("a choice the reader made survives other ticks; an unticked one gives way", () => {
  const chosen = { cheap: "gpt-6.1-terra", discussion: "gpt-6-luna" };
  assert.deepEqual(reconcileRoles(chosen, ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]), chosen);
  assert.deepEqual(reconcileRoles(chosen, ["gpt-6-luna", "gpt-6.2-sol"]), { cheap: "gpt-6-luna", discussion: "gpt-6-luna" });
  assert.equal(reconcileRoles(chosen, ["gpt-6-luna"]), null);
});

test("nothing ticked writes nothing", () => {
  assert.deepEqual(roleSettings(id, [], null), {});
});

test("a service that will not list its models still offers the usual ones, all priced", () => {
  assert.deepEqual(commonModelsFor("deepseek"), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.equal(cheapestModel(commonModelsFor("custom"), LOOKUP), "gpt-6-luna");
  assert.deepEqual(commonModelsFor("ollama"), []);
});
