import assert from "node:assert/strict";
import test from "node:test";
import { limitGroupedEntries } from "../src/hooks/useRenderLimit.ts";

const groups = [
  { id: "A", entries: [1, 2, 3] },
  { id: "B", entries: [4, 5] },
  { id: "C", entries: [6] },
];

test("a limit that covers everything mounts every group whole", () => {
  const { shown, truncated } = limitGroupedEntries(groups, 6);
  assert.equal(truncated, false);
  assert.deepEqual(shown.map((s) => s.entries), [[1, 2, 3], [4, 5], [6]]);
});

test("a limit that ends inside a group cuts it there and keeps its full count", () => {
  const { shown, truncated } = limitGroupedEntries(groups, 4);
  assert.equal(truncated, true);
  assert.deepEqual(shown.map((s) => s.entries), [[1, 2, 3], [4]]);
  assert.equal(shown[1].group.entries.length, 2);
});

test("a limit that ends on a group boundary still reports the groups left out", () => {
  const { shown, truncated } = limitGroupedEntries(groups, 5);
  assert.equal(truncated, true);
  assert.deepEqual(shown.map((s) => s.group.id), ["A", "B"]);
});
