import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  dockMorphFrames,
  dockMorphTiming,
  morphLayer,
  READER_SHELL_ATTRIBUTE,
  shouldMorph,
  type MorphRect,
} from "../src/pages/reader/dock-morph.ts";

const card: MorphRect = { left: 420, top: 260, width: 360, height: 236 };
const rightCard: MorphRect = { left: 888, top: 64, width: 380, height: 700 };

test("a docked card on a wide screen moves", () => {
  assert.equal(shouldMorph({ from: card, narrow: false, reducedMotion: false }), true);
});

test("reduced motion opens the right card without the move", () => {
  assert.equal(shouldMorph({ from: card, narrow: false, reducedMotion: true }), false);
});

test("below the breakpoint the right side is a sheet with no card to land on", () => {
  assert.equal(shouldMorph({ from: card, narrow: true, reducedMotion: false }), false);
});

test("a card the reader never saw has nowhere to move from", () => {
  assert.equal(shouldMorph({ from: null, narrow: false, reducedMotion: false }), false);
  assert.equal(shouldMorph({ from: { ...card, width: 0 }, narrow: false, reducedMotion: false }), false);
  assert.equal(shouldMorph({ from: { ...card, height: 0 }, narrow: false, reducedMotion: false }), false);
});

test("the box starts squeezed onto the answer card and ends as the right card", () => {
  const frames = dockMorphFrames(card, rightCard);
  assert.ok(frames);
  const [first, last] = frames;
  const sx = 360 / 380;
  const sy = 236 / 700;
  assert.deepEqual(first, { transform: `translate(-468px, 196px) scale(${sx}, ${sy})` });
  assert.deepEqual(last, { transform: "translate(0px, 0px) scale(1, 1)" });
});

test("the move is transform only, so the compositor can run it", () => {
  const frames = dockMorphFrames(card, rightCard) ?? [];
  for (const frame of frames) assert.deepEqual(Object.keys(frame), ["transform"]);
});

test("a right card with no box on screen gets no move", () => {
  assert.equal(dockMorphFrames(card, { ...rightCard, width: 0 }), null);
  assert.equal(dockMorphFrames(card, { ...rightCard, height: 0 }), null);
});

test("the move reads the motion tokens: travel 440ms on the smooth spring, the exit fade", () => {
  const timing = dockMorphTiming();
  assert.equal(timing.move, 440);
  assert.equal(timing.fade, 150);
  assert.equal(timing.easing, "cubic-bezier(0.16, 1, 0.3, 1)");
});

// The fading copy of the answer card takes its colours from the reader
// theme's variables, which the reader shell sets on itself. Put in
// \`document.body\`, the copy fell back to the app's own colours (a peach
// header and an orange accent) for the first frames of the move.
const fakeElement = (shell: Element | null, body: Element) =>
  ({
    closest: (selector: string) => (selector === `[${READER_SHELL_ATTRIBUTE}]` ? shell : null),
    ownerDocument: { body },
  }) as unknown as Element;

test("the stand-ins go into the reader shell, where the reader theme's colours are", () => {
  const shell = { name: "shell" } as unknown as Element;
  const body = { name: "body" } as unknown as Element;
  assert.equal(morphLayer(fakeElement(shell, body)), shell);
});

test("outside a reader shell the stand-ins go into the page", () => {
  const body = { name: "body" } as unknown as Element;
  assert.equal(morphLayer(fakeElement(null, body)), body);
});

test("the reader shell is marked, and the move puts its stand-ins there", () => {
  const reader = readFileSync(new URL("../src/pages/Reader.tsx", import.meta.url), "utf8");
  const shell = reader.indexOf("<div\n      data-reader-shell\n");
  assert.ok(shell > 0, "the reader shell carries data-reader-shell");
  assert.match(reader.slice(shell, shell + 600), /getReaderThemeVars\(/, "the marked element is the one with the theme's colours");
  const hook = readFileSync(new URL("../src/pages/reader/useDockMorph.ts", import.meta.url), "utf8");
  assert.match(hook, /morphLayer\(target\)\.append\(box, words\)/);
  assert.doesNotMatch(hook, /document\.body\.append/);
});
