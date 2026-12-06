import assert from "node:assert/strict";
import test from "node:test";

Object.assign(globalThis, {
  NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
  HTMLElement: class {},
  customElements: { define() {} },
});

type Anchor = number | null | undefined | ((doc: unknown) => unknown);
const { anchorTarget } = await import("../public/foliate-js/paginator.js") as {
  anchorTarget: (anchor: Anchor, doc: unknown, onStale?: (error: unknown) => void) => unknown;
};

const doc = { title: "section" };

test("an anchor that resolves lands where it points", () => {
  const range = { start: 3 };
  assert.equal(anchorTarget((d) => (d === doc ? range : null), doc), range);
  assert.equal(anchorTarget(0.5, doc), 0.5);
});

test("no anchor, or one that finds nothing, opens the section at its start", () => {
  assert.equal(anchorTarget(undefined, doc), 0);
  assert.equal(anchorTarget(null, doc), 0);
  assert.equal(anchorTarget(() => null, doc), 0);
});

// 2026-12-05: a saved position whose path was not in its section threw
// "Range.setStart must be an instance of Node" on every open and retry, and
// the book never opened.
test("an anchor that throws opens the section at its start and reports it", () => {
  const thrown = new TypeError("Argument 1 ('node') to Range.setStart must be an instance of Node");
  const heard: unknown[] = [];
  const target = anchorTarget(() => {
    throw thrown;
  }, doc, (error) => heard.push(error));
  assert.equal(target, 0);
  assert.deepEqual(heard, [thrown]);
  assert.equal(anchorTarget(() => {
    throw thrown;
  }, doc), 0, "no listener is needed");
});
