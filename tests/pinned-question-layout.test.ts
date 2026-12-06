import assert from "node:assert/strict";
import test from "node:test";

import { PIN_TOP_GAP, planPinnedLayout } from "../src/hooks/pinnedQuestionLayout.ts";

test("a hidden panel (cold start, messages loaded before first open) neither measures nor spends the pin", () => {
  const plan = planPinnedLayout({ viewportHeight: 0, questionToListEnd: 0, questionOffset: 0, pinArmed: true });
  assert.equal(plan, null);
});

test("once the panel is shown the armed pin scrolls the newest question to the top", () => {
  const plan = planPinnedLayout({ viewportHeight: 600, questionToListEnd: 200, questionOffset: 900, pinArmed: true });
  assert.deepEqual(plan, { reserve: 600 - PIN_TOP_GAP - 200, scrollBy: 900 - PIN_TOP_GAP, pinArmed: false });
});

test("armed pin with no question yet stays armed", () => {
  const plan = planPinnedLayout({ viewportHeight: 600, questionToListEnd: undefined, questionOffset: undefined, pinArmed: true });
  assert.deepEqual(plan, { reserve: 0, scrollBy: null, pinArmed: true });
});

test("spent pin only refreshes the reservation, never scrolls", () => {
  const plan = planPinnedLayout({ viewportHeight: 600, questionToListEnd: 700, questionOffset: 50, pinArmed: false });
  assert.deepEqual(plan, { reserve: 0, scrollBy: null, pinArmed: false });
});
