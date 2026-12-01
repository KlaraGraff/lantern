import assert from "node:assert/strict";
import test from "node:test";

import { isKeyboardNavigation } from "../src/services/focus-source.ts";
import { pickInitialFocus, type InitialFocusInfo } from "../src/components/focus-trap.ts";

const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
});

test("Tab and the arrow keys put the app into keyboard mode", () => {
  for (const k of ["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]) {
    assert.equal(isKeyboardNavigation(key(k)), true, k);
  }
});

test("a shortcut that opens a layer is not navigation, so its first control gets no ring", () => {
  assert.equal(isKeyboardNavigation(key("k", { metaKey: true })), false);
  assert.equal(isKeyboardNavigation(key(",", { metaKey: true })), false);
  assert.equal(isKeyboardNavigation(key("Tab", { ctrlKey: true })), false);
  assert.equal(isKeyboardNavigation(key("ArrowLeft", { altKey: true })), false);
});

test("typing and Escape do not count as navigation", () => {
  for (const k of ["a", "A", " ", "Enter", "Escape", "Shift", "Meta"]) {
    assert.equal(isKeyboardNavigation(key(k)), false, k);
  }
});

// Elements as strings: "<group>:<selected?>" — group "-" means not a choice.
const describe = (element: string): InitialFocusInfo => {
  const [group, selected] = element.split(":");
  return { group: group === "-" ? null : group, selected: selected === "on" };
};

test("initial focus lands on the chosen option, not the first one in its row", () => {
  // Onboarding step 1: A1 A2 B1 B2 C1 C2 with B1 chosen.
  const ring = ["lv:off#A1", "lv:off#A2", "lv:on", "lv:off#B2", "-:#next"];
  assert.equal(pickInitialFocus(ring, describe), "lv:on");
});

test("a plain first control keeps initial focus even if a choice further down is selected", () => {
  assert.equal(pickInitialFocus(["-:#close", "lv:on"], describe), "-:#close");
});

test("a selected option in a different group does not pull initial focus", () => {
  assert.equal(pickInitialFocus(["a:off", "a:off#2", "b:on"], describe), "a:off");
});

test("a group with nothing chosen starts on its first option; an empty ring focuses nothing", () => {
  assert.equal(pickInitialFocus(["a:off", "a:off#2"], describe), "a:off");
  assert.equal(pickInitialFocus([], describe), null);
});
