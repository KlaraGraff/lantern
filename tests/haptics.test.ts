import assert from "node:assert/strict";
import test from "node:test";

import { hapticCommand, hapticsEnabledFrom } from "../src/services/haptics.ts";

test("each data-haptic kind maps to one plugin command", () => {
  assert.deepEqual(hapticCommand("light"), { cmd: "plugin:haptics|impact_feedback", args: { style: "light" } });
  assert.deepEqual(hapticCommand("medium"), { cmd: "plugin:haptics|impact_feedback", args: { style: "medium" } });
  assert.deepEqual(hapticCommand("select"), { cmd: "plugin:haptics|selection_feedback" });
});

test("an unknown or missing kind does nothing", () => {
  for (const kind of [undefined, null, "", "heavy", "LIGHT"]) {
    assert.equal(hapticCommand(kind), null);
  }
});

test("haptics are on unless the switch was turned off", () => {
  assert.equal(hapticsEnabledFrom(undefined), true);
  assert.equal(hapticsEnabledFrom(null), true);
  assert.equal(hapticsEnabledFrom("true"), true);
  assert.equal(hapticsEnabledFrom("false"), false);
});
