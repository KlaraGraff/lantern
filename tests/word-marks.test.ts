import assert from "node:assert/strict";
import test from "node:test";

import {
  WORD_MARK_TAG,
  applyWordMarks,
  createRepaintGate,
  segmentInteractionWords,
} from "../src/components/reader-interaction.ts";

// Just enough of the DOM for `applyWordMarks`: text nodes, elements, a tree
// walker, `normalize`, `splitText`, and Ranges that count themselves.

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

(globalThis as unknown as { NodeFilter: unknown }).NodeFilter = {
  SHOW_TEXT: 4,
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
};

type FakeNode = FakeText | FakeElement;

class FakeText {
  readonly nodeType = TEXT_NODE;
  parentNode: FakeElement | null = null;
  data: string;
  readonly ownerDocument: FakeDocument;
  constructor(data: string, ownerDocument: FakeDocument) {
    this.data = data;
    this.ownerDocument = ownerDocument;
  }
  get length() { return this.data.length; }
  get textContent() { return this.data; }
  get parentElement() { return this.parentNode; }
  splitText(offset: number): FakeText {
    const tail = new FakeText(this.data.slice(offset), this.ownerDocument);
    this.data = this.data.slice(0, offset);
    const parent = this.parentNode;
    if (parent) parent.insertBefore(tail, parent.childNodes[parent.childNodes.indexOf(this) + 1] ?? null);
    return tail;
  }
}

class FakeElement {
  readonly nodeType = ELEMENT_NODE;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  attributes = new Map<string, string>();
  id = "";
  private text = "";
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get parentElement() { return this.parentNode; }
  get textContent(): string {
    return this.childNodes.length
      ? this.childNodes.map((child) => child.textContent).join("")
      : this.text;
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.text = value;
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  closest(selector: string): FakeElement | null {
    const tags = selector.split(",").map((part) => part.trim()).filter((part) => /^[a-z]+$/.test(part));
    for (let node: FakeElement | null = this; node; node = node.parentNode) {
      if (tags.includes(node.tagName)) return node;
    }
    return null;
  }
  insertBefore(node: FakeNode, before: FakeNode | null): FakeNode {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: FakeNode): FakeNode { return this.insertBefore(node, null); }
  removeChild(node: FakeNode): FakeNode {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  normalize(): void {
    const next: FakeNode[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeText) {
        if (!child.data) { child.parentNode = null; continue; }
        const previous = next[next.length - 1];
        if (previous instanceof FakeText) {
          previous.data += child.data;
          child.parentNode = null;
          continue;
        }
      } else {
        child.normalize();
      }
      next.push(child);
    }
    this.childNodes = next;
  }
}

class FakeRange {
  startContainer: FakeText | null = null;
  startOffset = 0;
  endOffset = 0;
  setStart(node: FakeText, offset: number) { this.startContainer = node; this.startOffset = offset; }
  setEnd(_node: FakeText, offset: number) { this.endOffset = offset; }
  toString() { return this.startContainer?.data.slice(this.startOffset, this.endOffset) ?? ""; }
}

class FakeDocument {
  rangesCreated = 0;
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.documentElement.setAttribute("lang", "en");
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  get lang() { return "en"; }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createTextNode(data: string) { return new FakeText(data, this); }
  createRange() { this.rangesCreated += 1; return new FakeRange(); }
  getElementById(id: string): FakeElement | null {
    return this.head.childNodes.find((node): node is FakeElement => node instanceof FakeElement && node.id === id) ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const match = /^([a-z-]+)\[data-lantern-mark="([^"]+)"\]$/.exec(selector);
    assert.ok(match, `unexpected selector ${selector}`);
    return this.elements().filter((element) => (
      element.tagName === match[1] && element.getAttribute("data-lantern-mark") === match[2]
    ));
  }
  createTreeWalker(root: FakeElement, _show: number, filter: { acceptNode(node: FakeText): number }) {
    const texts: FakeText[] = [];
    const visit = (node: FakeNode) => {
      if (node instanceof FakeText) {
        if (filter.acceptNode(node) === 1) texts.push(node);
      } else {
        for (const child of node.childNodes) visit(child);
      }
    };
    visit(root);
    let at = 0;
    return { nextNode: () => texts[at++] ?? null };
  }
  elements(): FakeElement[] {
    const found: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        found.push(node);
        node.childNodes.forEach(visit);
      }
    };
    visit(this.documentElement);
    return found;
  }
  textNodes(): FakeText[] {
    const found: FakeText[] = [];
    const visit = (node: FakeNode) => {
      if (node instanceof FakeText) found.push(node);
      else node.childNodes.forEach(visit);
    };
    visit(this.body);
    return found;
  }
}

/** Builds `<p>` paragraphs from strings where `<i>…</i>` marks an inline element. */
function chapter(...paragraphs: string[]): FakeDocument {
  const doc = new FakeDocument();
  for (const source of paragraphs) {
    const p = doc.createElement("p");
    for (const [index, part] of source.split(/<\/?i>/).entries()) {
      if (!part) continue;
      if (index % 2 === 1) {
        const inline = doc.createElement("i");
        inline.appendChild(doc.createTextNode(part));
        p.appendChild(inline);
      } else {
        p.appendChild(doc.createTextNode(part));
      }
    }
    doc.body.appendChild(p);
  }
  return doc;
}

function paint(
  doc: FakeDocument,
  words: string[],
  includeRange?: (word: string, range: () => Range) => boolean,
) {
  applyWordMarks(doc as unknown as Document, words, "test-marks", undefined, includeRange, "color: red");
}

function marked(doc: FakeDocument): string[] {
  return doc.elements()
    .filter((element) => element.tagName === WORD_MARK_TAG)
    .map((element) => element.textContent);
}

test("repainting ten times leaves the same marks and the same text nodes", () => {
  const doc = chapter(
    "Pride and prejudice, pride again: no PRIDE lost.",
    "The <i>prejudice</i> of pride ran deep.",
    "Nothing here.",
  );
  const text = doc.body.textContent;
  const unmarkedNodes = doc.textNodes().length;
  paint(doc, ["pride", "prejudice"]);
  const marks = marked(doc);
  const nodes = doc.textNodes().length;
  assert.deepEqual(marks, ["Pride", "prejudice", "pride", "PRIDE", "prejudice", "pride"]);
  for (let round = 0; round < 10; round += 1) {
    paint(doc, ["pride", "prejudice"]);
    assert.deepEqual(marked(doc), marks);
    assert.equal(doc.textNodes().length, nodes);
    assert.equal(doc.body.textContent, text);
  }
  paint(doc, []);
  assert.deepEqual(marked(doc), []);
  assert.equal(doc.textNodes().length, unmarkedNodes, "clearing merges every split back into one node per run");
  assert.equal(doc.body.textContent, text);
});

test("a word split across inline elements is not marked, before or after repaints", () => {
  const doc = chapter("A pri<i>de</i> of lions.");
  for (let round = 0; round < 3; round += 1) {
    paint(doc, ["pride", "lions"]);
    assert.deepEqual(marked(doc), ["lions"]);
  }
});

test("a word inside an inline element is marked inside it and the element stays", () => {
  const doc = chapter("Her <i>pride</i> was hurt.");
  paint(doc, ["pride"]);
  const inline = doc.elements().find((element) => element.tagName === "i");
  assert.equal(inline?.childNodes.length, 1);
  assert.equal((inline?.childNodes[0] as FakeElement).tagName, WORD_MARK_TAG);
  paint(doc, ["pride"]);
  assert.equal(inline?.childNodes.length, 1);
});

test("a match a caller excludes is left unmarked, and only one Range is ever built", () => {
  const doc = chapter("pride one, pride two, pride three; prejudice four.");
  const seen: string[] = [];
  paint(doc, ["pride", "prejudice"], (word, range) => {
    if (word !== "pride") return true;
    const where = range();
    seen.push(String(where));
    return (where as unknown as FakeRange).startOffset !== 11;
  });
  assert.deepEqual(seen, ["pride", "pride", "pride"]);
  assert.deepEqual(marked(doc), ["pride", "pride", "prejudice"]);
  assert.equal(doc.rangesCreated, 1);
});

test("marking builds no Range at all when no caller asks for one", () => {
  const doc = chapter(Array.from({ length: 200 }, () => "pride").join(" "));
  paint(doc, ["pride"], () => true);
  paint(doc, ["pride"]);
  assert.equal(marked(doc).length, 200);
  assert.equal(doc.rangesCreated, 0);
});

test("the word segmenter is built once per locale", () => {
  const Original = (Intl as unknown as { Segmenter: new (...args: unknown[]) => object }).Segmenter;
  let built = 0;
  (Intl as unknown as { Segmenter: unknown }).Segmenter = class extends Original {
    constructor(...args: unknown[]) { super(...args); built += 1; }
  };
  try {
    for (let index = 0; index < 50; index += 1) segmentInteractionWords("one two", "en-x-segcache");
    assert.equal(built, 1);
  } finally {
    (Intl as unknown as { Segmenter: unknown }).Segmenter = Original;
  }
});

test("getting focus back with unchanged annotations repaints nothing", () => {
  const gate = createRepaintGate();
  const lists = [[{ id: "h1" }], [], [{ id: "l1" }], []];
  gate.begin(false);
  assert.equal(gate.shouldPaint(lists, false), true, "the first load paints");
  for (let focus = 0; focus < 5; focus += 1) {
    gate.begin(true);
    assert.equal(gate.shouldPaint(structuredClone(lists), true), false);
  }
  gate.begin(true);
  assert.equal(gate.shouldPaint([[{ id: "h1" }, { id: "h2" }], [], [{ id: "l1" }], []], true), true, "a change paints");
});

test("a focus refresh does not swallow a forced repaint it aborted", () => {
  const gate = createRepaintGate();
  const lists = [[], [], [], []];
  gate.begin(false);
  gate.shouldPaint(lists, false);
  // A settings change asks for a repaint; focus arrives before its lists do
  // and aborts it. The focus refresh has to paint in its place.
  gate.begin(false);
  gate.begin(true);
  assert.equal(gate.shouldPaint(lists, true), true);
  gate.begin(true);
  assert.equal(gate.shouldPaint(lists, true), false);
});

test("after a reset the next focus refresh paints", () => {
  const gate = createRepaintGate();
  const lists = [[], [], [], []];
  gate.begin(false);
  gate.shouldPaint(lists, false);
  gate.reset();
  gate.begin(true);
  assert.equal(gate.shouldPaint(lists, true), true);
});
