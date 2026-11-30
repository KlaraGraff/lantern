import assert from "node:assert/strict";
import test from "node:test";

import { resolveSheetRelease } from "../src/components/ui/bottom-sheet-drag.ts";

const base = { containerHeight: 800, velocity: 0 };
const halfHeight = 800 * 0.55;

test("a one-height sheet closes only on a real drag down or a flick", () => {
  const sheet = { ...base, detents: false, detent: "half" as const, startHeight: 300 };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 20 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 120 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 10, velocity: 1 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -60 }), "half");
});

test("dragging a half sheet up past the midpoint takes it to the tall stop", () => {
  const sheet = { ...base, detents: true, detent: "half" as const, startHeight: halfHeight };
  assert.equal(resolveSheetRelease({ ...sheet, dy: -50 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -250 }), "full");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -10, velocity: -1 }), "full");
});

test("a half sheet dragged well below its stop closes", () => {
  const sheet = { ...base, detents: true, detent: "half" as const, startHeight: halfHeight };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 40 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 140 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 5, velocity: 1 }), "close");
});

test("a flick down from the tall stop lands on half, not off-screen", () => {
  const sheet = { ...base, detents: true, detent: "full" as const, startHeight: 780 };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 30, velocity: 1 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 200 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 20 }), "full");
});
