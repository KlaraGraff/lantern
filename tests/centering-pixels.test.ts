import assert from "node:assert/strict";
import test from "node:test";

import { measureButton, offCentre } from "../harness/centering-pixels.mjs";

/** A 60×60 white image with a black 10×10 square at (left, top). */
function image(left: number, top: number) {
  const width = 60;
  const height = 60;
  const pixels = Buffer.alloc(width * height * 3, 255);
  for (let y = top; y < top + 10; y += 1) {
    for (let x = left; x < left + 10; x += 1) pixels.fill(0, (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  return { width, height, pixels };
}

const button = { x: 10, y: 10, w: 40, h: 40, radius: 20, ink: [0, 0, 0] as [number, number, number], masks: [], axes: { x: true, y: true } };

test("strokes in the middle of a round button are centred", () => {
  const result = measureButton(image(25, 25), button, 1);
  assert.ok(result);
  assert.equal(offCentre(result, button.axes), "");
});

test("strokes 3px right of centre are reported", () => {
  const result = measureButton(image(28, 25), button, 1);
  assert.equal(offCentre(result, button.axes), "right 3.0px");
});

test("an axis the button does not centre on is not checked", () => {
  const result = measureButton(image(25, 29), button, 1);
  assert.equal(offCentre(result, { x: true, y: false }), "");
  assert.equal(offCentre(result, button.axes), "down 4.0px");
});

test("a masked badge is not counted as a stroke", () => {
  const result = measureButton(image(36, 14), { ...button, masks: [{ x: 34, y: 12, w: 14, h: 14 }] }, 1);
  assert.equal(result, null);
});
