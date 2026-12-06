import assert from "node:assert/strict";
import test from "node:test";
import {
  FORMAT_MISS_QUIET_MS,
  FORMAT_MISS_WINDOW,
  FORMAT_MISSES_STORAGE_KEY,
  anotherModelToTry,
  answeringModelOf,
  countCardAnswer,
  noteCardAnswer,
  readFormatMisses,
  type FormatMissRecords,
} from "../src/components/learning-card/formatMisses.ts";

const cheap = { profileId: "cheap", model: "gpt-6-luna" };
const DAY = 24 * 60 * 60 * 1000;

/** Feed answers in order; `true` is a card that lost something. Returns each `tell`. */
function play(answers: boolean[], start = 0, step = 60_000, records: FormatMissRecords = {}) {
  const tells: boolean[] = [];
  let current = records;
  answers.forEach((lost, index) => {
    const counted = countCardAnswer(current, cheap, lost, start + index * step);
    current = counted.records;
    tells.push(counted.tell);
  });
  return { tells, records: current };
}

test("the third lost card of a model's last ten is the one that says so", () => {
  const { tells } = play([true, false, true, false, false, true]);
  assert.deepEqual(tells, [false, false, false, false, false, true]);
});

test("a whole card never carries the hint, however many came before it", () => {
  const { tells } = play([true, true, true, false]);
  assert.deepEqual(tells, [false, false, true, false]);
});

test("after saying it once, the card stays quiet about that model for three days", () => {
  const first = play([true, true, true, true, true]);
  assert.deepEqual(first.tells, [false, false, true, false, false]);
  // Still missing two days later: nothing.
  const later = countCardAnswer(first.records, cheap, true, 2 * DAY);
  assert.equal(later.tell, false);
  // Past the quiet days and still missing: said again, once.
  const after = countCardAnswer(later.records, cheap, true, 3 * 60_000 + FORMAT_MISS_QUIET_MS);
  assert.equal(after.tell, true);
  const next = countCardAnswer(after.records, cheap, true, 3 * 60_000 + FORMAT_MISS_QUIET_MS + 60_000);
  assert.equal(next.tell, false);
});

test("only the last ten answers count: old misses age out", () => {
  // Two misses, eight whole cards, then three more misses. Each new answer
  // pushes the oldest out, so the two early misses are gone by the time the
  // late ones make three.
  const { tells, records } = play([true, true, ...Array(8).fill(false), true, true, true]);
  assert.deepEqual(tells.slice(-3), [false, false, true]);
  assert.equal(records.cheap.recent.length, FORMAT_MISS_WINDOW);
  assert.deepEqual(records.cheap.recent, [0, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
});

test("each model is counted on its own, and a profile's new model starts over", () => {
  let records: FormatMissRecords = {};
  const other = { profileId: "strong", model: "gpt-6.1-terra" };
  for (const by of [cheap, other, cheap, other]) {
    records = countCardAnswer(records, by, true, 0).records;
  }
  assert.equal(countCardAnswer(records, cheap, true, 0).tell, true);
  // The cheap profile now runs another model: its history is not that model's.
  const switched = countCardAnswer(records, { profileId: "cheap", model: "deepseek-flash" }, true, 0);
  assert.equal(switched.tell, false);
  assert.deepEqual(switched.records.cheap.recent, [1]);
  assert.equal(switched.records.cheap.toldAt, null);
});

test("the model is read back from a card the backend could not read", () => {
  assert.deepEqual(
    answeringModelOf('AI error: LEARNING_CARD_PROTOCOL_INVALID_JSON answered_by={"profileId":"p-1","model":"deepseek/deepseek-flash"}'),
    { profileId: "p-1", model: "deepseek/deepseek-flash" },
  );
  assert.equal(answeringModelOf("AI error: LEARNING_CARD_PROTOCOL_EMPTY"), null);
  assert.equal(answeringModelOf("AI error: AI_STREAM_FAILED"), null);
  assert.equal(answeringModelOf('x answered_by={"profileId":"","model":"m"}'), null);
  assert.equal(answeringModelOf("x answered_by={not json"), null);
});

test("what the device remembers is read defensively", () => {
  assert.deepEqual(readFormatMisses(null), {});
  assert.deepEqual(readFormatMisses("not json"), {});
  assert.deepEqual(readFormatMisses("[1,2]"), {});
  const kept = readFormatMisses(JSON.stringify({
    good: { model: "m", recent: [1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1], toldAt: null },
    wrongEntry: { model: "m", recent: [2], toldAt: null },
    wrongTold: { model: "m", recent: [], toldAt: "yesterday" },
    notAnObject: 3,
  }));
  assert.deepEqual(Object.keys(kept), ["good"]);
  assert.equal(kept.good.recent.length, FORMAT_MISS_WINDOW);
});

test("counting goes through this device's storage, and a broken storage costs only the hint", () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  assert.equal(noteCardAnswer(cheap, true, 0, storage), false);
  assert.equal(noteCardAnswer(cheap, true, 1, storage), false);
  assert.equal(noteCardAnswer(cheap, true, 2, storage), true);
  assert.equal(noteCardAnswer(cheap, true, 3, storage), false);
  assert.deepEqual(JSON.parse(stored.get(FORMAT_MISSES_STORAGE_KEY)!).cheap.recent, [1, 1, 1, 1]);

  const broken = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("full"); },
  };
  assert.equal(noteCardAnswer(cheap, true, 0, broken), false);
  assert.equal(noteCardAnswer(cheap, true, 0, null), false);
});

test("another model is offered only when discussions go to a different one", () => {
  const profiles = [
    { id: "cheap", model: "gpt-6-luna", enabled: true, priority: 0 },
    { id: "strong", model: "gpt-6.1-terra", enabled: true, priority: 1 },
    { id: "relay", model: "GPT-6-Luna", enabled: true, priority: 2 },
    { id: "off", model: "claude-sonnet-5", enabled: false, priority: 3 },
  ];
  // Discussions chosen to go to the stronger model.
  assert.equal(anotherModelToTry(profiles, "strong", cheap)?.id, "strong");
  // Discussions go to the very model that missed, or the same model elsewhere.
  assert.equal(anotherModelToTry(profiles, "cheap", cheap), null);
  assert.equal(anotherModelToTry(profiles, "relay", cheap), null);
  // A chosen model that is switched off answers no discussion either.
  assert.equal(anotherModelToTry(profiles, "off", cheap), null);
  // Nothing chosen: the head of the route, which here is the model that missed.
  assert.equal(anotherModelToTry(profiles, "", cheap), null);
  assert.equal(anotherModelToTry(profiles, null, { profileId: "strong", model: "gpt-6.1-terra" })?.id, "cheap");
  // A model that cannot run is not offered.
  assert.equal(anotherModelToTry(profiles, "strong", cheap, (profile) => profile.id !== "strong"), null);
});
