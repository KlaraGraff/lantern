import assert from "node:assert/strict";
import test from "node:test";

import { backgroundLuminance, isSystemBack, runSystemBack, type SystemBackDeps } from "../src/services/android-shell.ts";

/** Just enough of a document for the back logic: an event target with a body. */
function fakePage({
  claim = false,
  index = 0,
  path = "/",
  shelf = true,
}: { claim?: boolean; index?: number; path?: string; shelf?: boolean }) {
  const doc = new EventTarget() as EventTarget & { body: object; activeElement: unknown; defaultView: null };
  // One target stands in for body and document: nothing here bubbles.
  doc.body = doc;
  doc.activeElement = doc.body;
  doc.defaultView = null;
  const seen: { key: string; systemBack: boolean }[] = [];
  doc.addEventListener("keydown", (event) => {
    seen.push({ key: (event as KeyboardEvent).key, systemBack: isSystemBack() });
    if (claim) event.preventDefault();
  });
  const calls: string[] = [];
  const deps: SystemBackDeps = {
    document: doc as unknown as Document,
    settle: async () => {},
    historyIndex: () => index,
    pathname: () => path,
    goBack: () => calls.push("back"),
    goHome: () => calls.push("home"),
    onShelf: () => shelf,
    showShelf: () => calls.push("shelf"),
  };
  return { deps, seen, calls };
}

test("back is replayed as Esc, flagged as the system's", async () => {
  const page = fakePage({ claim: true, index: 3, path: "/book/1" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.seen, [{ key: "Escape", systemBack: true }]);
  assert.equal(isSystemBack(), false, "the flag is down once the press is over");
  assert.deepEqual(page.calls, [], "a layer took the press, so the page stays");
});

test("with nothing to close, back goes to the previous page", async () => {
  const page = fakePage({ index: 2, path: "/book/1" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["back"]);
});

test("a page opened with no history behind it goes back to the shelf", async () => {
  const page = fakePage({ index: 0, path: "/vocab" });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["home"]);
});

test("on another workspace of the library, back shows the shelf", async () => {
  const page = fakePage({ index: 0, path: "/", shelf: false });
  assert.equal(await runSystemBack(page.deps), true);
  assert.deepEqual(page.calls, ["shelf"]);
});

test("on the bare shelf back leaves, even with a closed book behind it in the history", async () => {
  const page = fakePage({ index: 2, path: "/" });
  assert.equal(await runSystemBack(page.deps), false);
  assert.deepEqual(page.calls, []);
});

test("bar icons read the paint under them, not see-through layers", () => {
  assert.ok((backgroundLuminance("rgb(245, 241, 232)") ?? 0) > 0.8, "light paper");
  assert.ok((backgroundLuminance("rgb(21, 19, 17)") ?? 1) < 0.05, "dark paper");
  assert.equal(backgroundLuminance("rgba(253, 251, 247, 0.18)"), null, "glass is skipped");
  assert.equal(backgroundLuminance("rgba(0, 0, 0, 0)"), null, "transparent is skipped");
  assert.ok((backgroundLuminance("rgb(0 0 0 / 90%)") ?? 1) < 0.05, "space-separated syntax");
});
