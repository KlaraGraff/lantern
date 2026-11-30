import assert from "node:assert/strict";
import test from "node:test";
import {
  insideSentence,
  isSentenceLookup,
  placeSentencesInBlocks,
  placeSentencesInText,
  type VisibleSentenceGloss,
} from "../src/components/sentence-gloss.ts";

function item(sentence: string, extra: Partial<VisibleSentenceGloss> = {}): VisibleSentenceGloss {
  return { key: sentence, sentence, translation: "译文", level: "C1", reason: "syntax", ...extra };
}

test("a sentence is found across the page's own line breaks", () => {
  const text = "He left.\n  Had she known,\n  she would never\nhave come. Then rain.";
  const [placed] = placeSentencesInText(text, [item("Had she known, she would never have come.")]);
  assert.equal(text.slice(placed.start, placed.end), "Had she known,\n  she would never\nhave come.");
});

test("equal sentences land on their own occurrences, in order", () => {
  const text = "No. Yes, I will. No. Yes, I will.";
  const placed = placeSentencesInText(text, [item("Yes, I will."), item("Yes, I will.")]);
  assert.deepEqual(placed.map((entry) => entry.start), [4, 21]);
});

test("a sentence that is not on the page is skipped without losing the rest", () => {
  const text = "First hard one. Second hard one.";
  const placed = placeSentencesInText(text, [item("First hard one."), item("Not here at all."), item("Second hard one.")]);
  assert.deepEqual(placed.map((entry) => entry.item.sentence), ["First hard one.", "Second hard one."]);
  assert.equal(insideSentence(placed, text.indexOf("hard")), true);
  assert.equal(insideSentence(placed, text.length), false);
});

test("text-book sentences are looked for from their own chunk, after earlier ones", () => {
  const blocks = [
    { start: 0, text: "Alpha. Hard one here." },
    { start: 100, text: "Hard one here. And another\nhard one." },
  ];
  const placed = placeSentencesInBlocks(blocks, [
    item("Hard one here.", { chunkCharStart: 100 }),
    item("And another hard one.", { chunkCharStart: 100 }),
  ]);
  assert.deepEqual(placed.map((entry) => [entry.block, entry.start]), [[100, 0], [100, 15]]);
  assert.equal(blocks[1].text.slice(placed[1].start, placed[1].end), "And another\nhard one.");
});

test("only a sentence-length hand translation counts as a lookup", () => {
  assert.equal(isSentenceLookup("put up with"), false);
  assert.equal(isSentenceLookup("Had she known, she would never have come."), true);
});
