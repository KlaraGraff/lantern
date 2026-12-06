import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// A row that wraps real buttons must not itself be a button: dnd-kit's
// `attributes` (role="button", aria-disabled, tabIndex) belong on the grip only.
const src = readFileSync(new URL("../src/components/ui/SortableList.tsx", import.meta.url), "utf8");
const rowStart = src.indexOf("setNodeRef}");
const rowTag = src.slice(rowStart, src.indexOf("className=", rowStart));

test("the sortable row does not spread dnd-kit attributes or keyboard listeners", () => {
  assert.ok(rowStart > 0);
  assert.doesNotMatch(rowTag, /attributes/);
  assert.doesNotMatch(rowTag, /onKeyDown/);
});

test("the grip handle props carry the attributes and keyboard listener", () => {
  const handle = src.slice(src.indexOf("const handleProps"), src.indexOf("return (", src.indexOf("const handleProps")));
  assert.match(handle, /\.\.\.attributes/);
  assert.match(handle, /onKeyDown/);
});

test("grips do not override the handle's role or tabIndex", () => {
  for (const f of ["AiModelList", "CardModuleRow", "SelectionMenuSettings"]) {
    const s = readFileSync(new URL(`../src/components/settings/${f}.tsx`, import.meta.url), "utf8");
    assert.doesNotMatch(s, /tabIndex=\{-1\}/, f);
  }
});
