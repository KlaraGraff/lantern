import assert from "node:assert/strict";
import test from "node:test";

import { FIT_LABEL_MIN_PX, FIT_LABEL_SLACK_PX, fitFontSize, textFits } from "../src/components/ui/fit-label.ts";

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

test("text a fraction of a pixel too wide does not fit", () => {
  // The macOS case: 56.3px of text in a 56px slot. Rounded widths call it 56 <= 56
  // and the ellipsis still cuts it ("Vocabula…"); fractional widths must not.
  assert.equal(textFits(56.3, 56), false);
  assert.equal(textFits(56, 56), false);
});

test("text with room to spare fits", () => {
  assert.equal(textFits(55.4, 56), true);
  assert.equal(textFits(40, 56), true);
});

test("the fitted size leaves no sub-pixel overflow", () => {
  // Vocabulary at 11px in this font is 56.3px wide; 56px of room.
  const width = (px: number) => (56.3 / 11) * px;
  const size = fitFontSize((px) => textFits(width(px), 56), 11, FIT_LABEL_MIN_PX);
  assert.ok(size < 11);
  assert.ok(width(size) <= 56 - FIT_LABEL_SLACK_PX);
});
