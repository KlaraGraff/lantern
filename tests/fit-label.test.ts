import assert from "node:assert/strict";
import test from "node:test";

import { FIT_LABEL_MIN_PX, fitFontSize } from "../src/components/ui/fit-label.ts";

test("a label that fits keeps the design size", () => {
  assert.equal(fitFontSize(() => true, 10, FIT_LABEL_MIN_PX), 10);
});

test("a label that overflows shrinks to the largest size that fits", () => {
  // Width proportional to size: 60px of text at 10px into a 56px slot fits at 9.25.
  assert.equal(fitFontSize((px) => px * 6 <= 56, 10, FIT_LABEL_MIN_PX), 9.25);
});

test("a label that never fits stops at the floor", () => {
  assert.equal(fitFontSize(() => false, 10, FIT_LABEL_MIN_PX), FIT_LABEL_MIN_PX);
});
