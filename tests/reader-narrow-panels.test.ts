import assert from "node:assert/strict";
import test from "node:test";

import {
  ALL_PANELS_CLOSED,
  closesOnNavigate,
  narrowPanel,
} from "../src/pages/reader/narrow-panels.ts";

test("nothing covers the page when nothing is open", () => {
  assert.equal(narrowPanel(ALL_PANELS_CLOSED), null);
});

test("each panel names itself", () => {
  assert.equal(narrowPanel({ ...ALL_PANELS_CLOSED, tocOpen: true }), "toc");
  assert.equal(narrowPanel({ ...ALL_PANELS_CLOSED, searchOpen: true }), "search");
  assert.equal(narrowPanel({ ...ALL_PANELS_CLOSED, sidePanel: "traces" }), "traces");
  assert.equal(narrowPanel({ ...ALL_PANELS_CLOSED, sidePanel: "ai" }), "ai");
});

// The reader's exclusivity effects settle this within a frame, but the frame in
// between still renders. Exactly one panel has to answer for it, or two back
// bars stack and the reader sees the wrong title over the wrong list.
test("only one panel covers the page even if two flags are momentarily set", () => {
  assert.equal(narrowPanel({ tocOpen: true, searchOpen: true, sidePanel: "ai" }), "toc");
  assert.equal(narrowPanel({ tocOpen: false, searchOpen: true, sidePanel: "ai" }), "search");
});

test("navigating closes the panels only where a panel is covering the page", () => {
  assert.equal(closesOnNavigate(true), true);
  assert.equal(closesOnNavigate(false), false);
});
