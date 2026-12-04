import assert from "node:assert/strict";
import test from "node:test";

import { onboardingProgressLabel } from "../src/components/onboarding/onboarding-state.ts";

// Every run ends on the reading-aids card (12-03), named as the last step.
test("the reading-aids step reports itself as the last step", () => {
  assert.deepEqual(onboardingProgressLabel(4, "steps"), { key: "onboarding.progress.last" });
});

test("the three setup steps keep their labels", () => {
  assert.deepEqual(onboardingProgressLabel(1, "steps"), { key: "onboarding.progress.stepOf", step: 1 });
  assert.deepEqual(onboardingProgressLabel(2, "steps"), { key: "onboarding.progress.stepOf", step: 2 });
  assert.deepEqual(onboardingProgressLabel(3, "steps"), { key: "onboarding.progress.stepOf", step: 3 });
  assert.deepEqual(onboardingProgressLabel(3, "review"), { key: "onboarding.progress.done" });
});

// `resolve()` in the backend lowercases both sides before matching, so two
// aliases that differ only in case address the same text. The ambiguity list
// bucketed on the literal string, so exactly that pair was never flagged.
