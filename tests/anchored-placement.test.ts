import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ANCHOR_GAP,
  EDGE_MARGIN,
  clampInto,
  placeAnchored,
  pointBox,
  safeBounds,
  type Box,
} from "../src/components/anchored-placement.ts";

/**
 * The one rule every text-anchored card in the reader follows — weave, pregloss,
 * sentence gloss, the selection menu, the highlight toolbar, and (through the
 * same window insets) the lookup card and the Floating UI popovers. These are
 * the edge cases the reader actually hits: a word on the first line under the
 * macOS traffic lights, one on the last line above a phone's home indicator,
 * one at either side of the window.
 */

const VIEWPORT = { width: 1280, height: 800 };
const MAC = { top: 44, right: 0, bottom: 0, left: 0 };
const PHONE = { top: 59, right: 0, bottom: 34, left: 0 };
const CARD = { width: 280, height: 170 };

const word = (left: number, top: number): Box => ({ left, top, right: left + 60, bottom: top + 20 });

describe("safeBounds", () => {
  it("is the window less its chrome less the margin", () => {
    assert.deepEqual(safeBounds(VIEWPORT, MAC), {
      left: EDGE_MARGIN,
      top: 44 + EDGE_MARGIN,
      right: 1280 - EDGE_MARGIN,
      bottom: 800 - EDGE_MARGIN,
    });
  });

  it("a container only narrows it — it never lends a card the title bar", () => {
    const readerUnderTitleBar = { left: 200, top: 0, right: 1280, bottom: 800 };
    const bounds = safeBounds(VIEWPORT, MAC, readerUnderTitleBar);
    assert.equal(bounds.top, 44 + EDGE_MARGIN);
    assert.equal(bounds.left, 200 + EDGE_MARGIN);
  });

  it("never inverts on a window too small to leave room", () => {
    const bounds = safeBounds({ width: 10, height: 10 }, MAC);
    assert.ok(bounds.right >= bounds.left);
    assert.ok(bounds.bottom >= bounds.top);
  });
});

describe("placeAnchored", () => {
  it("opens below the word when there is room", () => {
    const placed = placeAnchored({ anchor: word(300, 200), size: CARD, bounds: safeBounds(VIEWPORT, MAC) });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, 220 + ANCHOR_GAP);
    assert.equal(placed.left, 300);
  });

  it("flips above a word near the bottom", () => {
    const placed = placeAnchored({ anchor: word(300, 700), size: CARD, bounds: safeBounds(VIEWPORT, MAC) });
    assert.equal(placed.side, "above");
    assert.equal(placed.top, 700 - ANCHOR_GAP - CARD.height);
  });

  it("keeps clear of the home indicator before flipping", () => {
    // 800 - 34 - 8 = 758 is the floor; a card below a word ending at 600 would
    // end at 778, under the indicator, so it opens above instead.
    const placed = placeAnchored({ anchor: word(300, 580), size: CARD, bounds: safeBounds(VIEWPORT, PHONE) });
    assert.equal(placed.side, "above");
  });

  it("a word under the traffic lights opens its card below, never on them", () => {
    // The bug: weave's card on the first line, flipped up and clamped to 8px.
    const bounds = safeBounds(VIEWPORT, MAC);
    for (const top of [4, 30, 60]) {
      const placed = placeAnchored({ anchor: word(20, top), size: CARD, bounds, side: "above" });
      assert.ok(placed.top >= 44 + EDGE_MARGIN, `word at ${top}: card top ${placed.top} is in the title bar`);
    }
  });

  it("a card with room on neither side slides into the side with more, inside bounds", () => {
    const tall = { width: 280, height: 600 };
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 300), size: tall, bounds });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, bounds.bottom - tall.height);
    assert.ok(placed.top >= bounds.top);
  });

  it("taller than the whole window: pinned to the top, under the chrome, header reachable", () => {
    const huge = { width: 280, height: 2000 };
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 300), size: huge, bounds });
    assert.equal(placed.top, bounds.top);
  });

  it("at the right edge it lines up with the word's end instead of running off", () => {
    const placed = placeAnchored({ anchor: word(1200, 200), size: CARD, bounds: safeBounds(VIEWPORT) });
    assert.equal(placed.left, 1260 - CARD.width);
  });

  it("and slides only when neither alignment fits", () => {
    const wide = { width: 1200, height: 100 };
    const bounds = safeBounds(VIEWPORT);
    const placed = placeAnchored({ anchor: word(600, 200), size: wide, bounds });
    assert.equal(placed.left, bounds.right - wide.width);
  });

  it("at the left edge it never starts off-screen", () => {
    const placed = placeAnchored({ anchor: word(-30, 200), size: CARD, bounds: safeBounds(VIEWPORT) });
    assert.equal(placed.left, EDGE_MARGIN);
  });

  it("beside: right of the selection, then left, hanging from its top line", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    const right = placeAnchored({ anchor: word(300, 200), size: CARD, bounds, side: "right" });
    assert.deepEqual(right, { side: "right", left: 360 + ANCHOR_GAP, top: 200 });
    const left = placeAnchored({ anchor: word(1100, 200), size: CARD, bounds, side: "right" });
    assert.deepEqual(left, { side: "left", left: 1100 - ANCHOR_GAP - CARD.width, top: 200 });
  });

  it("beside, with room on neither side, goes under the line rather than over it", () => {
    const narrow = safeBounds({ width: 400, height: 800 }, MAC);
    const placed = placeAnchored({ anchor: word(150, 200), size: CARD, bounds: narrow, side: "right" });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, 220 + ANCHOR_GAP);
  });

  it("beside, near the top of the page, is still pushed off the title bar", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 10), size: CARD, bounds, side: "right" });
    assert.equal(placed.top, bounds.top);
  });

  it("a point anchor works the same as a box", () => {
    const placed = placeAnchored({ anchor: pointBox(300, 200), size: CARD, bounds: safeBounds(VIEWPORT), gap: 0 });
    assert.deepEqual(placed, { side: "below", left: 300, top: 200 });
  });
});

describe("clampInto", () => {
  it("keeps a dragged card inside, header first when it cannot fit", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    assert.deepEqual(clampInto({ left: -100, top: -100 }, CARD, bounds), { left: bounds.left, top: bounds.top });
    assert.deepEqual(clampInto({ left: 0, top: 0 }, { width: 100, height: 5000 }, bounds).top, bounds.top);
  });
});
