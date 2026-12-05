import assert from "node:assert/strict";
import test from "node:test";

Object.assign(globalThis, {
  NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
  HTMLElement: class {},
  customElements: { define() {} },
});

type Edge = { atStart: boolean; atEnd: boolean; hasPrev: boolean; hasNext: boolean; threshold: number; now: number };
const { EdgePull } = await import("../public/foliate-js/paginator.js") as {
  EdgePull: new () => { push(delta: number, edge: Edge): number };
};

const atEnd = (now: number): Edge => ({ atStart: false, atEnd: true, hasPrev: true, hasNext: true, threshold: 300, now });

// Scrolled flow used to stop dead at the end of a chapter: the wheel and a
// finger did nothing, and on a phone the only way on was the contents list.
test("a sustained push past the end of a section opens the next one", () => {
  const pull = new EdgePull();
  assert.equal(pull.push(100, atEnd(0)), 0);
  assert.equal(pull.push(100, atEnd(50)), 0);
  assert.equal(pull.push(100, atEnd(100)), 1);
  // and starts over afterwards
  assert.equal(pull.push(100, atEnd(150)), 0);
});

test("a push past the start opens the previous section", () => {
  const pull = new EdgePull();
  const atStart = (now: number): Edge => ({ ...atEnd(now), atStart: true, atEnd: false });
  assert.equal(pull.push(-200, atStart(0)), 0);
  assert.equal(pull.push(-200, atStart(30)), -1);
});

test("a pause at the edge starts the count over, so reaching the end never jumps on by itself", () => {
  const pull = new EdgePull();
  assert.equal(pull.push(250, atEnd(0)), 0);
  assert.equal(pull.push(250, atEnd(1000)), 0);
});

test("scrolling inside the section, or with nothing after it, never counts", () => {
  const pull = new EdgePull();
  assert.equal(pull.push(400, { ...atEnd(0), atEnd: false }), 0);
  assert.equal(pull.push(400, { ...atEnd(10), hasNext: false }), 0);
  assert.equal(pull.push(-400, atEnd(20)), 0);
});
