import assert from "node:assert/strict";
import test from "node:test";
import {
  installWeave,
  planWeave,
  planWeaveInBlocks,
  clampWeavePercent,
  parseWeavePercent,
  weaveBudget,
  weaveOccurrences,
  withClaimedAnchors,
  type VisibleWeave,
} from "../src/components/weave.ts";
import { cleanupPassiveVocabAnnotations } from "../src/components/passive-vocab.ts";

function item(quote: string, english: string, extra: Partial<VisibleWeave> = {}): VisibleWeave {
  return {
    quote,
    english,
    lemma: english,
    level: "B1",
    priority: 3,
    guess: 1,
    inVocab: false,
    glossOrdinal: null,
    needsAnchor: false,
    ...extra,
  };
}

/** Enough Han text that the section budget never gets in the way. */
const FILLER = "天".repeat(4000);

test("occurrences are plain, non-overlapping substring matches", () => {
  assert.deepEqual(weaveOccurrences("他犹豫了，又犹豫。", "犹豫"), [1, 6]);
  assert.deepEqual(weaveOccurrences("哈哈哈", "哈哈"), [0]);
  assert.deepEqual(weaveOccurrences("abc", ""), []);
});

test("budget is about 3% of the section's words, at least one", () => {
  assert.equal(weaveBudget("abc"), 1);
  assert.equal(weaveBudget("天".repeat(1600)), 30);
});

test("the budget follows the reader's ceiling, kept within 1% to 10%", () => {
  const text = "天".repeat(1600);
  assert.equal(weaveBudget(text, 1), 10);
  assert.equal(weaveBudget(text, 5), 50);
  assert.equal(weaveBudget(text, 10), 100);
  assert.equal(weaveBudget(text, 25), 100);
  assert.equal(weaveBudget(text, 0), 10);
  assert.equal(clampWeavePercent(Number.NaN), 3);
  assert.equal(clampWeavePercent(4.4), 4);
  assert.equal(parseWeavePercent(undefined), 3);
  assert.equal(parseWeavePercent(""), 3);
  assert.equal(parseWeavePercent("7"), 7);
  assert.equal(parseWeavePercent("abc"), 3);
});

test("a higher ceiling swaps more where there are words to swap", () => {
  // 400 one-clause sentences, each with one candidate: 1000 words in all.
  const text = "他犹豫了。".repeat(400);
  const count = (percent?: number) => planWeave(text, [item("犹豫", "hesitate")], { percent }).placements.length;
  assert.equal(count(), 30);
  assert.equal(count(1), 10);
  assert.equal(count(10), 100);
  const blocks = [{ start: 0, text }];
  assert.equal(planWeaveInBlocks(blocks, [item("犹豫", "hesitate")], 5).placed.length, 50);
});

test("the ceiling is never a quota: too few candidates means fewer swaps", () => {
  const text = `${"他犹豫了。".repeat(5)}${FILLER}`;
  const plan = planWeave(text, [item("犹豫", "hesitate")], { percent: 10 });
  assert.equal(weaveBudget(text, 10) > 200, true);
  assert.equal(plan.placements.length, 5);
});

test("at most one per clause and two per sentence", () => {
  const text = `他犹豫了，她犹豫了，我犹豫了。他犹豫了。${FILLER}`;
  const plan = planWeave(text, [item("犹豫", "hesitate")]);
  assert.deepEqual(plan.placements.map((entry) => entry.ordinal), [0, 1, 3]);
});

test("sentences end inside quotes, runs without stops share a sentence, block breaks end one", () => {
  const text = `「他犹豫了。」她犹豫了，又犹豫。${FILLER}`;
  assert.deepEqual(planWeave(text, [item("犹豫", "hesitate")]).placements.map((entry) => entry.ordinal), [0, 1, 2]);
  const run = `他犹豫，犹豫，犹豫${FILLER}`;
  assert.deepEqual(planWeave(run, [item("犹豫", "hesitate")]).placements.map((entry) => entry.ordinal), [0, 1]);
  assert.deepEqual(
    planWeave(`他犹豫他犹豫${FILLER}`, [item("犹豫", "hesitate")], { breaks: [3] }).placements.map((entry) => entry.ordinal),
    [0, 1],
  );
});

test("anchors go first and always; then priority, guess, document order; within budget", () => {
  const text = "甲乙。丙丁。甲乙。";
  // Nine Han characters: a budget of one.
  const plan = planWeave(text, [
    item("丙丁", "pair", { priority: 0 }),
    item("甲乙", "first", { priority: 3, glossOrdinal: 1 }),
  ]);
  assert.deepEqual(plan.placements.map((entry) => [entry.item.quote, entry.ordinal, entry.gloss]), [["甲乙", 1, true]]);

  const ranked = planWeave(`甲。乙。丙。丁。${FILLER}`, [
    item("丁", "d", { priority: 1, guess: 2 }),
    item("丙", "c", { priority: 1, guess: 1 }),
    item("乙", "b", { priority: 0 }),
  ]);
  assert.deepEqual(ranked.placements.map((entry) => entry.item.quote), ["乙", "丙", "丁"]);
});

test("caps decide between words by priority", () => {
  const plan = planWeave(`他犹豫地看着她。${FILLER}`, [
    item("看着", "look at", { priority: 2 }),
    item("犹豫", "hesitate", { priority: 0 }),
  ]);
  assert.deepEqual(plan.placements.map((entry) => entry.item.quote), ["犹豫"]);
});

test("longer quotes win and overlaps never happen", () => {
  const plan = planWeave(`他犹豫不决。他犹豫了。${FILLER}`, [
    item("犹豫", "hesitate", { priority: 0 }),
    item("犹豫不决", "indecisive", { priority: 4 }),
  ]);
  assert.deepEqual(
    plan.placements.map((entry) => [entry.item.quote, entry.start, entry.end]),
    [["犹豫不决", 1, 5], ["犹豫", 7, 9]],
  );
});

test("a quote with Latin edges does not match inside a Latin word", () => {
  const plan = planWeave(`穿着T恤和ST恤。${FILLER}`, [item("T恤", "T-shirt")]);
  assert.deepEqual(plan.placements.map((entry) => entry.ordinal), [0]);
});

test("hints: never for vocabulary words; at the anchor; or at the first swap, then claimed", () => {
  const text = `你好。你好。再见。再见。谢谢。谢谢。${FILLER}`;
  const plan = planWeave(text, [
    item("你好", "hello", { inVocab: true, needsAnchor: true }),
    item("再见", "goodbye", { glossOrdinal: 1 }),
    item("谢谢", "thanks", { needsAnchor: true }),
  ]);
  assert.deepEqual(
    plan.placements.map((entry) => [entry.item.quote, entry.ordinal, entry.gloss]),
    [["你好", 0, false], ["你好", 1, false], ["再见", 0, false], ["再见", 1, true], ["谢谢", 0, true], ["谢谢", 1, false]],
  );
  assert.deepEqual(plan.anchors, [{ lemma: "thanks", quote: "谢谢", ordinal: 0 }]);
});

test("a claimed anchor is kept until the backend reports it", () => {
  const items = withClaimedAnchors([item("谢谢", "thanks", { needsAnchor: true }), item("你好", "hello")], new Map([["谢谢", 2]]));
  assert.deepEqual(items.map((entry) => [entry.glossOrdinal, entry.needsAnchor]), [[2, false], [null, false]]);
});

test("text-book blocks: ordinals count over the whole section", () => {
  const blocks = [
    { start: 0, text: "他犹豫了。" },
    { start: 50, text: `她也犹豫了。${FILLER}` },
  ];
  const { placed, anchors } = planWeaveInBlocks(blocks, [item("犹豫", "hesitate", { needsAnchor: true })]);
  assert.deepEqual(
    placed.map((entry) => [entry.block, entry.start, entry.end, entry.placement.ordinal, entry.placement.gloss]),
    [[0, 1, 3, 0, true], [50, 2, 4, 1, false]],
  );
  assert.deepEqual(anchors, [{ lemma: "hesitate", quote: "犹豫", ordinal: 0 }]);
});

// A small DOM covering what weave.ts and the passive-vocab cleanup touch.
class FakeNode {
  parentNode: FakeElement | null = null;
  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
}

class FakeText extends FakeNode {
  nodeType = 3;
  data: string;
  constructor(data: string) {
    super();
    this.data = data;
  }
  get textContent() {
    return this.data;
  }
  splitText(offset: number) {
    const tail = new FakeText(this.data.slice(offset));
    this.data = this.data.slice(0, offset);
    const parent = this.parentNode!;
    parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, tail);
    tail.parentNode = parent;
    return tail;
  }
}

function matchesSelector(element: FakeElement, selector: string) {
  return selector.split(",").some((part) => {
    const match = /^([a-z0-9]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/.exec(part.trim());
    if (!match) return false;
    const [, tag, attribute, value] = match;
    if (tag && element.tagName !== tag) return false;
    if (attribute && !element.attributes.has(attribute)) return false;
    return value === undefined || element.attributes.get(attribute) === value;
  });
}

class FakeElement extends FakeNode {
  nodeType = 1;
  attributes = new Map<string, string>();
  childNodes: Array<FakeElement | FakeText> = [];
  textContent = "";
  tagName: string;
  constructor(tagName: string) {
    super();
    this.tagName = tagName;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  append(...nodes: Array<FakeElement | FakeText | FakeFragment>) {
    for (const node of nodes) {
      if (node instanceof FakeFragment) {
        this.append(...node.childNodes);
        node.childNodes = [];
        continue;
      }
      node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  insertBefore(node: FakeElement | FakeText, before: FakeElement | FakeText) {
    node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
    node.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(before), 0, node);
  }
  replaceWith(fragment: FakeFragment) {
    const parent = this.parentNode!;
    const at = parent.childNodes.indexOf(this);
    const nodes = fragment.childNodes;
    fragment.childNodes = [];
    nodes.forEach((node) => { node.parentNode = parent; });
    parent.childNodes.splice(at, 1, ...nodes);
    this.parentNode = null;
  }
  remove() {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  closest(selector: string): FakeElement | null {
    return matchesSelector(this, selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  descendants(): Array<FakeElement | FakeText> {
    return this.childNodes.flatMap((node) => (node instanceof FakeElement ? [node, ...node.descendants()] : [node]));
  }
}

class FakeFragment {
  childNodes: Array<FakeElement | FakeText> = [];
  append(...nodes: Array<FakeElement | FakeText>) {
    for (const node of nodes) this.childNodes.push(node);
  }
}

function fakeDocument(paragraphs: string[]) {
  const html = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  html.append(head, body);
  const texts = paragraphs.map((value) => {
    const paragraph = new FakeElement("p");
    const text = new FakeText(value);
    paragraph.append(text);
    body.append(paragraph);
    return text;
  });
  const doc = {
    head,
    body,
    documentElement: html,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeFragment(),
    querySelectorAll: (selector: string) => html.descendants()
      .filter((node): node is FakeElement => node instanceof FakeElement && matchesSelector(node, selector)),
    createTreeWalker: (root: FakeElement, _show: number, filter: { acceptNode(node: FakeText): number }) => {
      const nodes = root.descendants().filter((node): node is FakeText => node instanceof FakeText && filter.acceptNode(node) === 1);
      let at = -1;
      return { nextNode: () => nodes[++at] ?? null };
    },
  };
  return { doc: doc as unknown as Document, body, head, texts };
}

const bodyText = (body: FakeElement) => body.descendants()
  .filter((node): node is FakeText => node instanceof FakeText)
  .map((node) => node.data)
  .join("");

test("install swaps in place, keeps the Chinese text node, and cleanup restores the text", () => {
  const original = `他犹豫了很久。${"天".repeat(200)}`;
  const { doc, body, head, texts } = fakeDocument([original, "她也犹豫了。"]);
  const anchors = installWeave(doc, [item("犹豫", "hesitate", { needsAnchor: true })], { uniformLineHeight: 1.8 });
  assert.deepEqual(anchors, [{ lemma: "hesitate", quote: "犹豫", ordinal: 0 }]);

  const wrappers = doc.querySelectorAll("[data-weave]") as unknown as FakeElement[];
  assert.equal(wrappers.length, 2);
  const [first, second] = wrappers;
  assert.equal(first.getAttribute("data-weave-text"), "hesitate");
  assert.equal(first.getAttribute("data-weave-gloss"), "犹豫");
  assert.equal(second.getAttribute("data-weave-gloss"), null);
  assert.ok(first.hasAttribute("data-cfi-transparent"));
  assert.deepEqual(JSON.parse(first.getAttribute("data-weave")!), {
    english: "hesitate", lemma: "hesitate", level: "B1", quote: "犹豫", inVocab: false,
  });
  // The Chinese is still in the page, inside the hidden span: copy and
  // read-aloud read it.
  const hidden = first.childNodes[0] as FakeElement;
  assert.ok(hidden.hasAttribute("data-weave-hidden"));
  assert.equal((hidden.childNodes[0] as FakeText).data, "犹豫");
  assert.equal(bodyText(body), `${original}她也犹豫了。`);
  // The book's own node is still the head of the paragraph.
  assert.equal(texts[0].data, "他");
  const sheet = head.childNodes[0] as FakeElement;
  assert.match(sheet.textContent, /line-height: max\(1\.8em/);

  cleanupPassiveVocabAnnotations(doc);
  assert.equal(doc.querySelectorAll("[data-weave]").length, 0);
  assert.equal(doc.querySelectorAll("[data-passive-vocab-root]").length, 0);
  assert.equal(head.childNodes.length, 0);
  assert.equal(bodyText(body), `${original}她也犹豫了。`);
  assert.ok(body.descendants().every((node) => node instanceof FakeText || node.tagName === "p"));
});

test("install leaves words inside an existing gloss alone", () => {
  const { doc, body } = fakeDocument([`他犹豫了。${"天".repeat(200)}`]);
  const paragraph = body.childNodes[0] as FakeElement;
  const ruby = new FakeElement("ruby");
  ruby.setAttribute("data-passive-vocab-root", "");
  ruby.append(...paragraph.childNodes);
  paragraph.append(ruby);
  assert.deepEqual(installWeave(doc, [item("犹豫", "hesitate", { needsAnchor: true })]), []);
  assert.equal(doc.querySelectorAll("[data-weave]").length, 0);
});

test("a thin space only where the English meets a Han character", () => {
  const text = `站在门口，犹豫了一下。旧信封，上面。抽屉${FILLER}`;
  const plan = planWeave(text, [item("犹豫", "hesitate"), item("信封", "envelope"), item("抽屉", "drawer")]);
  const pads = plan.placements.map((entry) => [entry.item.english, entry.padStart, entry.padEnd]);
  assert.deepEqual(pads, [
    ["hesitate", false, true],
    ["envelope", true, false],
    ["drawer", false, true],
  ]);
});
