import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routeKeyframes, routeMotion } from "../src/components/route-motion.ts";
import { isTitleCollapsed } from "../src/components/large-title.ts";

describe("routeMotion", () => {
  it("pushes forward and pops back between the library and its pages", () => {
    assert.equal(routeMotion("PUSH", "/", "/book/1"), "push");
    assert.equal(routeMotion("POP", "/book/1", "/"), "pop");
    assert.equal(routeMotion("PUSH", "/", "/flashcards"), "push");
    assert.equal(routeMotion("POP", "/flashcards", "/"), "pop");
  });
  it("opens a book by growing its cover and closes it by shrinking back", () => {
    assert.equal(routeMotion("PUSH", "/", "/reader/1"), "book-open");
    assert.equal(routeMotion("PUSH", "/book/1", "/reader/1"), "book-open");
    assert.equal(routeMotion("POP", "/reader/1", "/"), "book-close");
    assert.equal(routeMotion("PUSH", "/reader/1", "/"), "book-close");
  });
  it("a reader in its own window has no shelf to shrink into", () => {
    assert.equal(routeMotion("POP", "/reader/1", "/", { standalone: true }), null);
  });
  it("skips replace, the same path, and reader to reader", () => {
    assert.equal(routeMotion("REPLACE", "/", "/flashcards"), null);
    assert.equal(routeMotion("PUSH", "/", "/"), null);
    assert.equal(routeMotion("PUSH", "/reader/1", "/reader/2"), null);
  });
});

describe("routeKeyframes", () => {
  it("slides in from the matching side, further under a finger", () => {
    assert.match(String(routeKeyframes("push")[0].transform), /translateX\(28%\)/);
    assert.match(String(routeKeyframes("pop")[0].transform), /translateX\(-28%\)/);
    assert.match(String(routeKeyframes("push", { touch: false })[0].transform), /translateX\(14%\)/);
  });
});

describe("isTitleCollapsed", () => {
  it("collapses only after leaving through the top", () => {
    assert.equal(isTitleCollapsed({ isIntersecting: false, top: -60, bottom: -20 }), true);
    assert.equal(isTitleCollapsed({ isIntersecting: false, top: 900, bottom: 940 }), false);
    assert.equal(isTitleCollapsed({ isIntersecting: true, top: 20, bottom: 50 }), false);
  });
  it("never collapses a heading that is not rendered (a hidden workspace's, 0×0)", () => {
    assert.equal(isTitleCollapsed({ isIntersecting: false, top: 0, bottom: 0 }), false);
  });
});
