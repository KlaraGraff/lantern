import assert from "node:assert/strict";
import test from "node:test";

import { AI_PRESETS, presetFor } from "../src/components/settings/aiPresets.ts";
import {
  CHATGPT_SIGN_IN_DEFAULT,
  MODEL_RETIREMENTS,
  goneFromChatGptSignIn,
  retirementOf,
} from "../src/components/settings/model-retirements.ts";
import {
  modelChoices,
  modelNoticeFor,
  recommendedModel,
  retirementDateLabel,
  speechModelNotice,
  type CheckedService,
  type ModelCheck,
} from "../src/utils/modelCheck.ts";

function service(overrides: Partial<CheckedService> = {}): CheckedService {
  return {
    provider: "openai",
    base_url: "https://api.openai.com",
    auth_mode: "api_key",
    model: "gpt-4o-mini",
    last_used_at: null,
    last_error_kind: null,
    ...overrides,
  };
}

function check(overrides: Partial<ModelCheck> = {}): ModelCheck {
  return {
    profileId: "p1",
    model: "gpt-4o-mini",
    outcome: "offered",
    models: ["gpt-4o-mini", "gpt-6-luna", "gpt-6.1-terra"],
    checkedAt: new Date(2026, 11, 1).getTime(),
    ...overrides,
  };
}

const december20 = new Date(2026, 11, 20, 9);

test("a retirement is only known for a preset at its own address", () => {
  assert.equal(retirementOf(service())?.replacement, "gpt-6-luna");
  assert.equal(retirementOf(service({ base_url: null }))?.date, "2027-01-14");
  assert.equal(retirementOf(service({ base_url: "https://api.openai.com/v1/" }))?.date, "2027-01-14");
  assert.equal(retirementOf(service({ model: "GPT-4o-mini-2024-07-18" }))?.date, "2027-01-14");
  // A relay may keep, rename or reroute it; its own list says which.
  assert.equal(retirementOf(service({ base_url: "https://relay.example/v1" })), null);
  assert.equal(retirementOf(service({ provider: "custom", base_url: "https://api.openai.com" })), null);
  // An OAuth login reaches another product.
  assert.equal(retirementOf(service({ auth_mode: "oauth", base_url: null })), null);
  assert.equal(retirementOf(service({ model: "gpt-6-luna" })), null);
});

test("no preset starts a new service on a model that is retiring or renamed", () => {
  for (const preset of AI_PRESETS) {
    if (!preset.model) continue;
    assert.equal(
      retirementOf({ provider: preset.provider, base_url: preset.baseUrl, auth_mode: "api_key", model: preset.model }),
      null,
      `${preset.provider} → ${preset.model}`,
    );
  }
  assert.equal(presetFor("deepseek")?.model, "deepseek-flash");
  assert.equal(presetFor("openai")?.model, "gpt-6-luna");
  assert.equal(presetFor("anthropic")?.model, "claude-sonnet-5-5");
});

test("a replacement is never itself on its way out", () => {
  for (const entry of MODEL_RETIREMENTS) {
    assert.equal(
      MODEL_RETIREMENTS.some((other) => other.provider === entry.provider && other.models.includes(entry.replacement)),
      false,
      entry.replacement,
    );
    assert.ok(entry.models.every((model) => model === model.toLowerCase()), entry.models.join());
  }
});

test("a month ahead, the card names the date and the replacement", () => {
  assert.deepEqual(modelNoticeFor(service(), check(), december20), {
    kind: "retiring",
    model: "gpt-4o-mini",
    date: "2027-01-14",
    replacement: "gpt-6-luna",
  });
  // Further off than that, a working model is left alone.
  assert.equal(modelNoticeFor(service(), check(), new Date(2026, 10, 1)), null);
  // On the day itself it is still "retires on".
  assert.equal(modelNoticeFor(service(), check(), new Date(2027, 0, 14, 23))?.kind, "retiring");
});

test("after the date, the card says it is gone until a list says otherwise", () => {
  const sonnet = service({ provider: "anthropic", base_url: null, model: "claude-sonnet-4-5" });
  assert.deepEqual(modelNoticeFor(sonnet, undefined, december20), {
    kind: "retired",
    model: "claude-sonnet-4-5",
    date: "2026-11-30",
    replacement: "claude-sonnet-5-5",
  });
  // A list read since the date still names it: the provider is running late.
  const stillListed = check({ model: "claude-sonnet-4-5", models: ["claude-sonnet-4-5-20250929"], checkedAt: new Date(2026, 11, 5).getTime() });
  assert.equal(modelNoticeFor(sonnet, stillListed, december20), null);
  // A list read before the date says nothing about after it.
  assert.equal(modelNoticeFor(sonnet, { ...stillListed, checkedAt: new Date(2026, 10, 1).getTime() }, december20)?.kind, "retired");
  // A request that worked since the date says the same.
  assert.equal(modelNoticeFor({ ...sonnet, last_used_at: new Date(2026, 11, 2).getTime() }, undefined, december20), null);
});

test("gone from the list after the date: pick from the list, the named replacement first", () => {
  const sonnet = service({ provider: "anthropic", base_url: null, model: "claude-sonnet-4-5" });
  const gone = check({
    model: "claude-sonnet-4-5",
    outcome: "missing",
    models: ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"],
    checkedAt: new Date(2026, 11, 3).getTime(),
  });
  assert.deepEqual(modelNoticeFor(sonnet, gone, december20), {
    kind: "missing",
    model: "claude-sonnet-4-5",
    recommended: "claude-sonnet-5-5",
    choices: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
  });
});

test("a renamed model says so, with the new name to switch to", () => {
  const deepseek = service({ provider: "deepseek", base_url: "https://api.deepseek.com", model: "deepseek-v4-flash" });
  assert.deepEqual(modelNoticeFor(deepseek, undefined, december20), {
    kind: "renamed",
    model: "deepseek-v4-flash",
    replacement: "deepseek-flash",
  });
});

test("a relay's own list is the only word on its models", () => {
  const relay = service({ provider: "custom", base_url: "https://relay.example/v1", model: "old-model" });
  const missing = check({ model: "old-model", outcome: "missing", models: ["model-a", "model-b"] });
  assert.deepEqual(modelNoticeFor(relay, missing, december20), {
    kind: "missing",
    model: "old-model",
    recommended: null,
    choices: ["model-a", "model-b"],
  });
  for (const outcome of ["offered", "answered", "unlisted"] as const) {
    assert.equal(modelNoticeFor(relay, { ...missing, outcome }, december20), null, outcome);
  }
  // A check about a model the service was set to before says nothing now.
  assert.equal(modelNoticeFor({ ...relay, model: "model-a" }, missing, december20), null);
  // A model that answered after the list was read is plainly still there.
  const answered = { ...relay, last_used_at: missing.checkedAt + 1 };
  assert.equal(modelNoticeFor(answered, missing, december20), null);
  // Not if that request failed.
  assert.equal(modelNoticeFor({ ...answered, last_error_kind: "model_not_found" }, missing, december20)?.kind, "missing");
  assert.equal(modelNoticeFor({ ...relay, model: "  " }, missing, december20), null);
});

test("the suggestion is one the service lists: the named replacement, else the preset's default", () => {
  const openai = service({ model: "gpt-3.5-turbo" });
  assert.equal(recommendedModel(openai, ["gpt-6-luna", "gpt-6.1-terra"]), "gpt-6-luna");
  assert.equal(recommendedModel(openai, ["gpt-6.1-terra"]), null);
  assert.deepEqual(modelChoices(openai, ["gpt-3.5-turbo", "gpt-6.1-terra", "gpt-6-luna"]), ["gpt-6-luna", "gpt-6.1-terra"]);
  assert.equal(recommendedModel(service({ model: "gpt-5-mini" }), ["gpt-6-luna", "gpt-6.1-terra"]), "gpt-6.1-terra");
  // A relay is offered the switch the provider named, when it lists it.
  const relay = service({ provider: "custom", base_url: "https://relay.example" });
  assert.equal(recommendedModel(relay, ["gpt-6-luna", "qwen3.5-plus"]), "gpt-6-luna");
  assert.equal(recommendedModel(relay, ["qwen3.5-plus"]), null);
  assert.equal(recommendedModel({ ...relay, model: "qwen-max" }, ["gpt-6-luna", "qwen3.5-plus"]), null);
});

test("a retirement date reads as the reader's own calendar would", () => {
  const t = (key: string, values: Record<string, unknown>) => `${key}|${values.year}|${values.month}|${values.day}|${values.monthName}`;
  assert.equal(retirementDateLabel("2027-01-14", t, new Date(2027, 0, 2)), "settings.ai.modelCheck.date|2027|1|14|January");
  assert.equal(retirementDateLabel("2027-01-14", t, december20), "settings.ai.modelCheck.dateWithYear|2027|1|14|January");
});

test("a ChatGPT sign-in on a model Codex no longer offers says so, with the one it starts with", () => {
  const signedIn = service({ auth_mode: "oauth", base_url: null, model: "gpt-5.3-codex" });
  assert.deepEqual(modelNoticeFor(signedIn, undefined, december20), {
    kind: "signInGone",
    model: "gpt-5.3-codex",
    replacement: "gpt-6.2-sol",
  });
  assert.equal(goneFromChatGptSignIn({ auth_mode: "oauth", model: " GPT-5.2 " }), true);
  // What a ChatGPT sign-in offers now says nothing.
  for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"]) {
    assert.equal(modelNoticeFor(service({ auth_mode: "oauth", base_url: null, model }), undefined, december20), null, model);
  }
  // The same name with an API key is the API's to retire, on its own date.
  assert.equal(goneFromChatGptSignIn({ auth_mode: "api_key", model: "gpt-5.3-codex" }), false);
  assert.equal(retirementOf(service({ model: "gpt-5.3-codex" }))?.date, "2027-04-01");
});

test("a sign-in model that answered this week is plainly still there for that account", () => {
  const answered = service({
    auth_mode: "oauth",
    base_url: null,
    model: "gpt-5.3-codex",
    last_used_at: december20.getTime() - 2 * 24 * 60 * 60 * 1000,
  });
  assert.equal(modelNoticeFor(answered, undefined, december20), null);
  assert.equal(modelNoticeFor({ ...answered, last_error_kind: "model_not_found" }, undefined, december20)?.kind, "signInGone");
  assert.equal(
    modelNoticeFor({ ...answered, last_used_at: december20.getTime() - 9 * 24 * 60 * 60 * 1000 }, undefined, december20)?.kind,
    "signInGone",
  );
});

test("a new ChatGPT sign-in starts on a model it offers", () => {
  assert.equal(goneFromChatGptSignIn({ auth_mode: "oauth", model: CHATGPT_SIGN_IN_DEFAULT }), false);
});

test("OpenAI's speech models say so a month ahead, and for good after the date", () => {
  const openai = "https://api.openai.com/v1";
  // 31 days ahead of 2027-01-06, and not a day sooner.
  assert.deepEqual(speechModelNotice(openai, "tts-1", new Date(2026, 11, 6, 9)), {
    kind: "retiring",
    model: "tts-1",
    date: "2027-01-06",
  });
  assert.equal(speechModelNotice(openai, "tts-1", new Date(2026, 11, 5, 9)), null);
  assert.equal(speechModelNotice(openai, "tts-1-hd", new Date(2027, 0, 6, 9))?.kind, "retiring");
  assert.equal(speechModelNotice(openai, "tts-1-hd", new Date(2027, 0, 7, 9))?.kind, "retired");
  // Every name the deprecation lists, however it was typed; the model keeps the reader's spelling.
  for (const model of ["gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"]) {
    assert.equal(speechModelNotice(openai, model, december20)?.kind, "retiring", model);
  }
  assert.equal(speechModelNotice(" https://API.openai.com ", " TTS-1 ", december20)?.model, "TTS-1");
});

test("a speech gateway, another model, or no address says nothing", () => {
  assert.equal(speechModelNotice("https://relay.example.com/v1", "tts-1", december20), null);
  assert.equal(speechModelNotice("https://api.openai.com/v1", "gpt-realtime-2.1-mini", december20), null);
  assert.equal(speechModelNotice("https://api.openai.com/v1", "", december20), null);
  assert.equal(speechModelNotice("", "tts-1", december20), null);
  assert.equal(speechModelNotice("not a url", "tts-1", december20), null);
});
