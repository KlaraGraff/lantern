import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routeDirection, routeKeyframes } from "../src/components/route-motion.ts";
import { isTitleCollapsed } from "../src/components/large-title.ts";

describe("routeDirection", () => {
  it("pushes forward, pops back", () => {
    assert.equal(routeDirection("PUSH", "/", "/book/1"), "push");
    assert.equal(routeDirection("POP", "/book/1", "/"), "pop");
  });
  it("skips replace, same path and the reader", () => {
    assert.equal(routeDirection("REPLACE", "/", "/flashcards"), null);
    assert.equal(routeDirection("PUSH", "/", "/"), null);
    assert.equal(routeDirection("PUSH", "/book/1", "/reader/1"), null);
    assert.equal(routeDirection("POP", "/reader/1", "/"), null);
  });
  it("slides in from the matching side", () => {
    assert.match(String(routeKeyframes("push")[0].transform), /translateX\(28%\)/);
    assert.match(String(routeKeyframes("pop")[0].transform), /translateX\(-28%\)/);
  });
});

describe("isTitleCollapsed", () => {
  it("collapses only after leaving through the top", () => {
    assert.equal(isTitleCollapsed({ isIntersecting: false, top: -60, bottom: -20 }), true);
    assert.equal(isTitleCollapsed({ isIntersecting: false, top: 900, bottom: 940 }), false);
    assert.equal(isTitleCollapsed({ isIntersecting: true, top: 20, bottom: 50 }), false);
  });
});
