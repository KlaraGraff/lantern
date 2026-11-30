import assert from "node:assert/strict";
import test from "node:test";
import {
  capPreglossPerScreen,
  locateOffset,
  placePreglossInText,
  quoteOccurrences,
  type VisiblePregloss,
} from "../src/components/pregloss.ts";
import { uniformGlossLineHeight } from "../src/components/passive-vocab.ts";

function item(quote: string, extra: Partial<VisiblePregloss> = {}): VisiblePregloss {
  return { quote, lemma: quote.toLowerCase(), kind: "new_word", level: "C1", gloss: "释义", key: false, ...extra };
}

test("quotes match whole words only", () => {
  const text = "The tack held. They tacked again, then took a tack.";
  assert.deepEqual(quoteOccurrences(text, "tack"), [4, text.lastIndexOf("tack")]);
  assert.deepEqual(quoteOccurrences(text, "took a"), [text.indexOf("took a")]);
  assert.deepEqual(quoteOccurrences(text, "absent"), []);
});

test("each candidate takes the first occurrence nobody else took", () => {
  const text = "a sheer drop, a sheer cliff";
  const placed = placePreglossInText(text, [item("sheer"), item("sheer"), item("sheer")]);
  assert.deepEqual(placed.map((entry) => entry.ordinal), [0, 1]);
});

test("words in the vocabulary book or looked up are drawn as saved", () => {
  const placed = placePreglossInText(
    "He was wont to rise early and fell asleep.",
    [item("wont"), item("rise"), item("fell", { lookedUp: true })],
    ["Wont"],
  );
  assert.deepEqual(placed.map((entry) => [entry.item.quote, entry.saved]), [["wont", true], ["rise", false], ["fell", true]]);
});

test("a range ends in the node it finishes in", () => {
  // "ab" + "cd": the quote "ab" ends at offset 2, the boundary.
  assert.deepEqual(locateOffset([0, 2], [2, 2], 0, false), { node: 0, offset: 0 });
  assert.deepEqual(locateOffset([0, 2], [2, 2], 2, true), { node: 0, offset: 2 });
  assert.deepEqual(locateOffset([0, 2], [2, 2], 2, false), { node: 1, offset: 0 });
  assert.equal(locateOffset([0, 2], [2, 2], 9, true), null);
});

test("per-screen cap keeps key words first, then document order", () => {
  const entries = [
    { item: item("a"), screen: 0 },
    { item: item("b"), screen: 0 },
    { item: item("c", { key: true }), screen: 0 },
    { item: item("d"), screen: 1 },
  ];
  const kept = capPreglossPerScreen(entries, 2).map((entry) => entry.item.quote);
  assert.deepEqual(kept, ["a", "c", "d"]);
});

test("uniform line height never goes below the reader's own", () => {
  assert.equal(uniformGlossLineHeight(1.6), "max(1.6em, calc(1.35em + 13px))");
});
