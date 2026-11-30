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

test("text-book candidates are looked for from their own chunk onwards", async () => {
  const { placePreglossInBlocks } = await import("../src/components/pregloss.ts");
  const blocks = [
    { start: 0, text: "A gaunt man came in." },
    { start: 100, text: "Another gaunt figure, put up\nwith nothing." },
  ];
  const placed = placePreglossInBlocks(blocks, [
    item("gaunt", { chunkCharStart: 100 }),
    item("put up with", { chunkCharStart: 100, kind: "idiom" }),
    item("gaunt", { chunkCharStart: 0 }),
    item("gaunt", { chunkCharStart: 0, lookedUp: true }),
    item("absent", { chunkCharStart: 0 }),
  ]);
  assert.deepEqual(
    placed.map((entry) => [entry.item.quote, entry.block, entry.start, entry.end, entry.saved]),
    [
      ["gaunt", 100, 8, 13, false],
      // The quote's space matches the rendered line break.
      ["put up with", 100, 22, 33, false],
      ["gaunt", 0, 2, 7, false],
      // Both "gaunt"s are taken; the third finds none and is dropped.
    ],
  );
});

test("text-book candidates never overlap and saved words are marked", async () => {
  const { placePreglossInBlocks } = await import("../src/components/pregloss.ts");
  const blocks = [{ start: 0, text: "She would not put up with it." }];
  const placed = placePreglossInBlocks(
    blocks,
    [item("put up with", { kind: "idiom" }), item("put"), item("would")],
    ["WOULD"],
  );
  assert.deepEqual(placed.map((entry) => [entry.item.quote, entry.saved]), [["put up with", false], ["would", true]]);
});
