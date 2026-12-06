import assert from "node:assert/strict";
import test from "node:test";

import { learningCardFailure } from "../src/components/learning-card/config.ts";
import { aiFailureActionTypes } from "../src/utils/aiFailure.ts";

/**
 * A failed card has to tell the reader where the problem is. Before this, every
 * failure printed a sentence and stopped there — a reader who had not set up a
 * provider yet got a dead end on their very first lookup, while translate and
 * explain both offered a way into settings.
 */

test("routes an unconfigured provider to settings instead of to a retry", () => {
  const { key, aiFailure } = learningCardFailure("AI_NOT_CONFIGURED");

  assert.equal(key, null);
  assert.equal(aiFailure?.code, "AI_NOT_CONFIGURED");
  assert.deepEqual([...aiFailureActionTypes(aiFailure!)], ["settings"]);
});

test("offers a retry while keys are cooling down", () => {
  const { aiFailure } = learningCardFailure("AI_KEYS_COOLING_DOWN");

  assert.deepEqual([...aiFailureActionTypes(aiFailure!)], ["retry"]);
});

test("offers a plain retry when the stream broke mid-answer", () => {
  const { key, aiFailure } = learningCardFailure("AI_STREAM_FAILED: connection reset");

  assert.equal(key, null);
  assert.equal(aiFailure?.code, "AI_STREAM_FAILED");
  assert.deepEqual([...aiFailureActionTypes(aiFailure!)], ["retry"]);
});

test("names the service and offers a top-up when the route ran out of credit", () => {
  const { aiFailure } = learningCardFailure(
    'AI error: AI_ROUTE_FAILED {"kind":"quota","services":[{"profileId":"p1","label":"DeepSeek","provider":"deepseek","model":"deepseek-flash","site":"https://api.deepseek.com","kind":"quota","status":402,"retryAt":null}]}',
  );

  assert.equal(aiFailure?.kind, "quota");
  assert.equal(aiFailure?.services[0]?.label, "DeepSeek");
  assert.deepEqual([...aiFailureActionTypes(aiFailure!)], ["recharge"]);
});

test("still explains a card-protocol failure in the reader's own words", () => {
  assert.deepEqual(learningCardFailure("LEARNING_CARD_PROTOCOL_EMPTY"), {
    key: "learningCard.modelSaidNothing",
    aiFailure: null,
  });
  assert.deepEqual(learningCardFailure("LEARNING_CARD_ALL_MODULES_DISABLED"), {
    key: "learningCard.allModulesDisabled",
    aiFailure: null,
  });
});

test("blames the route, not the model, when a card never reached one", () => {
  // Both markers in one message: the route failed first, so pointing the reader
  // at the model's formatting would send them to the wrong screen.
  const { key, aiFailure } = learningCardFailure(
    "AI_NOT_CONFIGURED while preparing LEARNING_CARD_PROTOCOL_EMPTY",
  );

  assert.equal(aiFailure?.code, "AI_NOT_CONFIGURED");
  assert.equal(key, null);
});

test("prints an error it does not recognize verbatim rather than guessing", () => {
  assert.deepEqual(learningCardFailure("sqlite: database is locked"), {
    key: null,
    aiFailure: null,
  });
});
