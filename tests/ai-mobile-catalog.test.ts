import assert from "node:assert/strict";
import test from "node:test";

import { AI_PRESETS, availablePresets } from "../src/components/settings/aiPresets.ts";
import {
  KEYCHAIN_GRACE_MS,
  missingKeyState,
  wantsMissingKeyNotice,
} from "../src/components/settings/missing-key.ts";

test("a phone is not offered a model server it cannot run", () => {
  const desktop = availablePresets(true).map((preset) => preset.provider);
  const phone = availablePresets(false).map((preset) => preset.provider);

  assert.ok(desktop.includes("ollama"));
  assert.ok(!phone.includes("ollama"));
  assert.ok(desktop.includes("lmstudio"));
  assert.ok(!phone.includes("lmstudio"));
  // Nothing else goes missing: the phone loses exactly the local runtimes.
  assert.deepEqual(
    desktop.filter((provider) => provider !== "ollama" && provider !== "lmstudio"),
    phone,
  );
  assert.equal(desktop.length, AI_PRESETS.length);
});

test("a profile already using a local runtime keeps its own provider visible", () => {
  // A model configured on a Mac syncs to the phone. Hiding its provider would
  // leave the select showing nothing and rewrite the profile on the next save.
  const desktop = availablePresets(true).map((preset) => preset.provider);

  const phoneOllama = availablePresets(false, "ollama").map((preset) => preset.provider);
  assert.ok(phoneOllama.includes("ollama"));
  assert.ok(!phoneOllama.includes("lmstudio"));
  // `keep` re-admits only the one it names, so the phone list still lacks
  // whichever local provider the profile is not using.
  assert.deepEqual(phoneOllama, desktop.filter((provider) => provider !== "lmstudio"));

  const phoneLmstudio = availablePresets(false, "lmstudio").map((preset) => preset.provider);
  assert.ok(phoneLmstudio.includes("lmstudio"));
  assert.ok(!phoneLmstudio.includes("ollama"));
  assert.deepEqual(phoneLmstudio, desktop.filter((provider) => provider !== "ollama"));
});

const PEERS = [{ name: "Klara 的 MacBook Air", last_seen: 200 }];

test("a model that is not missing a key says nothing at all", () => {
  const state = missingKeyState({
    missing: false,
    pairedSync: true,
    peers: PEERS,
    observedSince: 0,
    now: 10 * KEYCHAIN_GRACE_MS,
  });
  assert.equal(state.kind, "none");
});

test("a key that just went missing gets a minute before anything is blamed", () => {
  const state = missingKeyState({
    missing: true,
    pairedSync: true,
    peers: PEERS,
    observedSince: 1_000,
    now: 1_000 + KEYCHAIN_GRACE_MS - 1,
  });
  assert.equal(state.kind, "waiting");
});

test("one channel through and the other not, past the grace, names the channel", () => {
  const state = missingKeyState({
    missing: true,
    pairedSync: true,
    peers: [
      { name: "Klara 的 iMac", last_seen: 100 },
      { name: "Klara 的 MacBook Air", last_seen: 900 },
    ],
    observedSince: 1_000,
    now: 1_000 + KEYCHAIN_GRACE_MS,
  });
  assert.equal(state.kind, "inferred");
  // The most recently seen peer is the one worth naming.
  assert.equal(state.kind === "inferred" ? state.peer : null, "Klara 的 MacBook Air");
});

test("with no second device there is nothing to compare and nothing to infer", () => {
  for (const input of [
    { pairedSync: true, peers: [] },
    // Windows keeps credentials local: it never had a second channel to lose.
    { pairedSync: false, peers: PEERS },
    // A peer with no name is evidence, but half-naming it reads as evasion.
    { pairedSync: true, peers: [{ name: "   ", last_seen: 200 }] },
  ]) {
    const state = missingKeyState({
      missing: true,
      observedSince: 0,
      now: 10 * KEYCHAIN_GRACE_MS,
      ...input,
    });
    assert.equal(state.kind, "alone");
  }
});

test("only a model whose keys stayed elsewhere is missing one", () => {
  const away = { on_this_device: false };
  const here = { on_this_device: true };
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "openai" }, [away]), true);
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "openai" }, [away, here]), false);
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "openai" }, [here]), false);
  // No key anywhere yet: a new install's built-in service, or one just added,
  // gets the ordinary key field, not "your key did not arrive".
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "deepseek" }, []), false);
  // A list from an older backend says nothing either way.
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "openai" }, [{}]), false);
  // Signed in with an account, not a key.
  assert.equal(wantsMissingKeyNotice({ auth_mode: "oauth", provider: "openai" }, [away]), false);
  // Ollama and LM Studio authenticate with nothing, and neither reaches a
  // phone anyway.
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "ollama" }, [away]), false);
  assert.equal(wantsMissingKeyNotice({ auth_mode: "api_key", provider: "lmstudio" }, [away]), false);
});
