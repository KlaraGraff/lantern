import assert from "node:assert/strict";
import test from "node:test";
import { coverage, NOT_SHOT, VIEWS } from "../scripts/patrol.mjs";

// The pre-release patrol (`npm run patrol`) photographs every page, settings
// pane and dialog so maple can look the whole app over before a release. A new
// route, settings section or *Dialog / *Modal / *Palette that the gallery does
// not know about would silently drop out of that look-over; this keeps it in.
const result = coverage();

test("the patrol finds what it is meant to cover", () => {
  // Guards against a moved file turning every check below into a no-op.
  assert.ok(result.routes.length > 3, `routes read from App.tsx: ${result.routes}`);
  assert.ok(result.sections.length > 5, `settings sections read: ${result.sections}`);
  assert.ok(result.dialogs.length > 10, `dialogs found: ${result.dialogs}`);
});

test("every route has a shot", () => {
  assert.deepEqual(result.missingRoutes, [], "add a view for each route to VIEWS in scripts/patrol.mjs");
});

test("every settings section has a shot", () => {
  assert.deepEqual(result.missingSections, [], "add a [\"settings\", section] view to VIEWS in scripts/patrol.mjs");
});

test("every dialog has a shot or a reason it has none", () => {
  assert.deepEqual(
    result.missingDialogs,
    [],
    "add a view that opens it (covers: [name]) to VIEWS, or say why it cannot be shot in NOT_SHOT, in scripts/patrol.mjs",
  );
});

test("NOT_SHOT names only dialogs that still exist", () => {
  assert.deepEqual(result.staleNotShot, [], "remove the entry from NOT_SHOT in scripts/patrol.mjs");
});

test("shared shells under ui/ are not counted as dialogs", () => {
  assert.ok(!result.dialogs.some((name: string) => name === "Dialog"));
});

test("view ids are unique, so no shot overwrites another", () => {
  const ids = VIEWS.map((view: { id: string }) => view.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(Object.keys(NOT_SHOT).every((name) => typeof NOT_SHOT[name] === "string"));
});
