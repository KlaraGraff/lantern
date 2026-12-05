import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
  WORD_MARK_TAG,
  applyWordMarks,
  createRepaintGate,
  segmentInteractionWords,
  syncWordMarks,
} from "../src/components/reader-interaction.ts";

// Just enough of the DOM for `applyWordMarks`: text nodes, elements, a tree
// walker, `normalize`, `splitText`, and Ranges that count themselves.

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

(globalThis as unknown as { Node: unknown }).Node = { ELEMENT_NODE, TEXT_NODE };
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
  get isConnected() { return connected(this); }
  compareDocumentPosition(other: FakeNode) { return comparePosition(this, other); }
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
  get isConnected() { return connected(this); }
  compareDocumentPosition(other: FakeNode) { return comparePosition(this, other); }
  contains(other: FakeNode | null): boolean {
    for (let node: FakeNode | null = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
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

function connected(node: FakeNode): boolean {
  let top: FakeNode = node;
  while (top.parentNode) top = top.parentNode;
  return top === node.ownerDocument.documentElement;
}

/** `Node.DOCUMENT_POSITION_FOLLOWING` (4) when `other` comes after `node` in tree order. */
function comparePosition(node: FakeNode, other: FakeNode): number {
  const order: FakeNode[] = [];
  const visit = (current: FakeNode) => {
    order.push(current);
    if (current instanceof FakeElement) current.childNodes.forEach(visit);
  };
  visit(node.ownerDocument.documentElement);
  return order.indexOf(other) > order.indexOf(node) ? 4 : 2;
}

/** Markup with text nodes merged, so two trees that read the same compare equal. */
function html(node: FakeNode): string {
  if (node instanceof FakeText) return node.data.replace(/</g, "&lt;");
  const attributes = [...node.attributes].sort().map(([key, value]) => ` ${key}="${value}"`).join("");
  return `<${node.tagName}${attributes}>${node.childNodes.map(html).join("")}</${node.tagName}>`;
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

/* ------------------------------------------------------------------ *
 * The incremental word layer (docs/impls/archive/reader-incremental-decorations.md §3.2)
 *
 * Whatever sequence of changes reaches `syncWordMarks`, the chapter must read
 * exactly as a whole-chapter paint of the final word list would leave it.
 * ------------------------------------------------------------------ */

/** Where a match starts, counted in characters from the start of the body. */
function textOffset(doc: FakeDocument, node: FakeText, offset: number): number {
  let total = 0;
  for (const text of doc.textNodes()) {
    if (text === node) return total + offset;
    total += text.data.length;
  }
  throw new Error("text node not in the body");
}

function excluding(doc: FakeDocument, exceptions: Set<string>) {
  return (word: string, range: () => Range) => {
    const where = range() as unknown as FakeRange;
    return !exceptions.has(`${word}\0${textOffset(doc, where.startContainer!, where.startOffset)}`);
  };
}

function sync(doc: FakeDocument, words: Iterable<string>, exceptions: Set<string>, options: { redo?: string[]; full?: boolean } = {}) {
  return syncWordMarks(doc as unknown as Document, words, "test-marks", {
    css: "color: red",
    includeRange: excluding(doc, exceptions),
    ...options,
  });
}

function wholePaint(build: () => FakeDocument, words: Iterable<string>, exceptions: Set<string>): string {
  const doc = build();
  applyWordMarks(doc as unknown as Document, words, "test-marks", undefined, excluding(doc, exceptions), "color: red");
  return html(doc.body);
}

test("adding and removing words touches only those words and leaves what a whole paint leaves", () => {
  const build = () => chapter(
    "Pride and prejudice; pride again, and well-known pride.",
    "Don't <i>pride</i> yourself. The quay, the Quay, the QUAY.",
    "Nothing to see.",
  );
  const doc = build();
  const none = new Set<string>();
  assert.equal(sync(doc, ["pride"], none), "full", "the first paint of a document is whole");
  assert.equal(sync(doc, ["pride"], none), "none");
  assert.equal(sync(doc, ["pride", "quay"], none), "delta");
  assert.equal(html(doc.body), wholePaint(build, ["pride", "quay"], none));
  assert.equal(sync(doc, ["quay", "don't", "well-known"], none), "delta");
  assert.equal(html(doc.body), wholePaint(build, ["quay", "don't", "well-known"], none));
  assert.equal(sync(doc, ["quay", "pride"], none), "delta", "a word taken off and put back");
  assert.equal(html(doc.body), wholePaint(build, ["quay", "pride"], none));
  assert.equal(sync(doc, [], none), "delta");
  assert.equal(html(doc.body), html(build().body), "clearing every word leaves the chapter as it was");
});

test("a word whose exceptions moved is wrapped again", () => {
  const build = () => chapter("pride one, pride two, pride three.");
  const doc = build();
  const exceptions = new Set<string>();
  sync(doc, ["pride"], exceptions);
  exceptions.add("pride\0" + "pride one, ".length);
  assert.equal(sync(doc, ["pride"], exceptions), "none", "without redo the layer has no reason to look");
  assert.equal(sync(doc, ["pride"], exceptions, { redo: ["pride"] }), "delta");
  assert.equal(html(doc.body), wholePaint(build, ["pride"], exceptions));
  assert.deepEqual(marked(doc), ["pride", "pride"]);
});

test("two hundred and fifty random changes on a real chapter always read like a whole paint", () => {
  const source = readFileSync(new URL("./fixtures/e2e/pregloss-usher.txt", import.meta.url), "utf8")
    .split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  // Some words in inline elements, the way a book's italics arrive.
  const paragraphs = source.map((paragraph, index) => paragraph.replace(/\b(\w+)\b/g, (word, _m, at) => (
    (at + index) % 7 === 0 ? `<i>${word}</i>` : word
  )));
  const build = () => chapter(...paragraphs);
  const vocabulary = [...new Set(segmentInteractionWords(source.join(" "), "en")
    .map((segment) => segment.segment.toLowerCase())
    .filter((word) => /\w/.test(word)))];
  assert.ok(vocabulary.length > 100);
  // Seeded, so a failure replays exactly.
  let seed = 20261202;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)];
  const doc = build();
  const words = new Set<string>();
  const exceptions = new Set<string>();
  const outcomes = { full: 0, delta: 0, none: 0 };
  for (let step = 0; step < 250; step += 1) {
    const roll = random();
    const redo: string[] = [];
    if (roll < 0.45) {
      for (let count = 1 + Math.floor(random() * 3); count > 0; count -= 1) words.add(pick(vocabulary));
    } else if (roll < 0.8 && words.size > 0) {
      for (let count = 1 + Math.floor(random() * 2); count > 0 && words.size > 0; count -= 1) words.delete(pick([...words]));
    } else if (roll < 0.95 && words.size > 0) {
      // An exception on one occurrence, or one taken back.
      const marks = doc.elements().filter((element) => element.tagName === WORD_MARK_TAG);
      const existing = [...exceptions];
      if (existing.length > 0 && random() < 0.4) {
        const key = pick(existing);
        exceptions.delete(key);
        redo.push(key.slice(0, key.indexOf("\0")));
      } else if (marks.length > 0) {
        const mark = pick(marks);
        const word = mark.getAttribute("data-word")!;
        exceptions.add(`${word}\0${textOffset(doc, mark.childNodes[0] as FakeText, 0)}`);
        redo.push(word);
      }
    } else {
      // A big swing: more than a quarter of the chapter's words at once.
      const fresh = vocabulary.filter((word) => !words.has(word));
      const start = Math.floor(random() * fresh.length);
      for (const word of [...fresh.slice(start), ...fresh.slice(0, start)].slice(0, vocabulary.length / 3)) words.add(word);
      if (random() < 0.5) words.clear();
    }
    outcomes[sync(doc, words, exceptions, { redo })] += 1;
    assert.equal(html(doc.body), wholePaint(build, words, exceptions), `step ${step}`);
  }
  assert.ok(outcomes.delta > 150, `most steps are incremental (${JSON.stringify(outcomes)})`);
  assert.ok(outcomes.full > 1, "and the big swings fall back to a whole paint");
});

test("a chapter's first paint does not look for marks it cannot have", () => {
  const doc = chapter("Pride and prejudice; pride again.");
  let queries = 0;
  const query = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (selector: string) => { queries += 1; return query(selector); };
  sync(doc, ["pride"], new Set());
  assert.equal(queries, 0);
});

test("a sync after a whole paint by applyWordMarks starts over and leaves no double marks", () => {
  const build = () => chapter("Pride and prejudice; pride again.", "The quay, the Quay.");
  const doc = build();
  const none = new Set<string>();
  applyWordMarks(doc as unknown as Document, ["pride"], "test-marks", undefined, undefined, "color: red");
  assert.equal(sync(doc, ["pride", "quay"], none), "full");
  assert.equal(html(doc.body), wholePaint(build, ["pride", "quay"], none));
  assert.equal(sync(doc, ["quay"], none), "delta");
  assert.equal(html(doc.body), wholePaint(build, ["quay"], none));
});
