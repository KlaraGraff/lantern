import assert from "node:assert/strict";
import test from "node:test";

import {
  averageSecondsPerFraction,
  derivePaceStep,
  minutesLeft,
  PACE_MAX_ELAPSED_MS,
  PACE_MAX_SCREENS,
  PACE_MIN_ELAPSED_MS,
  PACE_MIN_SAMPLES,
  PACE_WINDOW_SIZE,
  type PaceSample,
  type PaceSnapshot,
  paceScreenPosition,
  pushPaceSample,
} from "../src/pages/reader/reading-pace.ts";

/** One screen of a 2,000-screen book (a long novel). */
const SCREEN = 1 / 2000;

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

function at(screens: number, seconds: number, screen = SCREEN): PaceSnapshot {
  return { fraction: screens * SCREEN, screen, timestampMs: seconds * 1000 };
}

/** Feeds snapshots through the same anchor logic as `useProgressReadout`. */
function readThrough(snapshots: PaceSnapshot[]): PaceSample[] {
  let anchor: PaceSnapshot | null = null;
  let window: PaceSample[] = [];
  for (const next of snapshots) {
    const step = derivePaceStep(anchor, next);
    if (step.kind === "wait") continue;
    anchor = next;
    if (step.kind === "sample") window = pushPaceSample(window, step.sample);
  }
  return window;
}

test("no anchor yet starts measuring from here", () => {
  assert.deepEqual(derivePaceStep(null, at(10, 0)), { kind: "reset" });
});

test("an ordinary page turn is a sample", () => {
  const step = derivePaceStep(at(10, 0), at(11, 12));
  assert.equal(step.kind, "sample");
  assert.equal(step.sample.elapsedMs, 12_000);
  assert.ok(close(step.sample.fractionDelta, SCREEN));
});

// The reported bug: in a long book eight turns rarely cross a whole percent,
// so book time sat on "calculating…" nearly all the time.
test("book time has an estimate in a long book after a few turns", () => {
  const turns = Array.from({ length: PACE_MIN_SAMPLES + 1 }, (_, i) => at(100 + i, i * 30));
  const window = readThrough(turns);
  assert.equal(window.length, PACE_MIN_SAMPLES);
  const secondsPerFraction = averageSecondsPerFraction(window);
  assert.ok(close(secondsPerFraction!, 30 / SCREEN));
  // 1,000 screens left at 30 s each = 500 minutes.
  assert.equal(minutesLeft(secondsPerFraction, 1000 * SCREEN), 500);
});

// The reported bug, scrolled mode: there are no pages to count, only
// positions. A scroll of a third of a screen every 10 s is reading.
test("scrolling feeds the pace window", () => {
  const scrolls = Array.from({ length: 6 }, (_, i) => at(50 + i / 3, i * 10));
  const window = readThrough(scrolls);
  assert.equal(window.length, 5);
  assert.equal(Math.round(averageSecondsPerFraction(window)! * SCREEN), 30);
});

// Short sections: each turn crosses into the next section. That used to drop
// every sample, so a book of one-page sections never got an estimate.
test("a turn into the next section still counts", () => {
  const step = derivePaceStep(at(10, 0), at(11, 20, SCREEN * 3));
  assert.equal(step.kind, "sample");
});

test("a jump (TOC, scrubber, search) is not reading", () => {
  const far = at(10 + PACE_MAX_SCREENS + 0.5, 20);
  assert.deepEqual(derivePaceStep(at(10, 0), far), { kind: "reset" });
});

test("a two-page spread turn is one screen, not a jump", () => {
  assert.equal(derivePaceStep(at(10, 0), at(11, 20)).kind, "sample");
});

test("going back resets", () => {
  assert.deepEqual(derivePaceStep(at(10, 0), at(9, 20)), { kind: "reset" });
});

test("an idle gap resets", () => {
  const idle = { ...at(11, 0), timestampMs: PACE_MAX_ELAPSED_MS + 1 };
  assert.deepEqual(derivePaceStep(at(10, 0), idle), { kind: "reset" });
});

test("a move under the minimum keeps the anchor, so quick moves add up", () => {
  const quick = { ...at(10.2, 0), timestampMs: PACE_MIN_ELAPSED_MS - 1 };
  assert.deepEqual(derivePaceStep(at(10, 0), quick), { kind: "wait" });
  // Five quick scroll steps, then the reader keeps going: one sample covering all.
  const window = readThrough([
    at(10, 0),
    { ...at(10.2, 0), timestampMs: 100 },
    { ...at(10.4, 0), timestampMs: 200 },
    at(10.6, 8),
  ]);
  assert.equal(window.length, 1);
  assert.equal(window[0].elapsedMs, 8000);
});

test("a relocate that doesn't move keeps the anchor and its time", () => {
  assert.deepEqual(derivePaceStep(at(10, 0), at(10, 5)), { kind: "wait" });
});

test("pushPaceSample keeps only the most recent PACE_WINDOW_SIZE samples", () => {
  let window: PaceSample[] = [];
  for (let i = 0; i < PACE_WINDOW_SIZE + 3; i++) {
    window = pushPaceSample(window, { elapsedMs: i, fractionDelta: SCREEN });
  }
  assert.equal(window.length, PACE_WINDOW_SIZE);
  assert.equal(window[0].elapsedMs, 3);
});

test("no estimate below PACE_MIN_SAMPLES", () => {
  const window = Array.from({ length: PACE_MIN_SAMPLES - 1 }, () => ({ elapsedMs: 10_000, fractionDelta: SCREEN }));
  assert.equal(averageSecondsPerFraction(window), null);
  assert.equal(minutesLeft(null, 0.5), null);
});

test("pace weighs total time over total distance", () => {
  const window = [
    { elapsedMs: 10_000, fractionDelta: 0.001 },
    { elapsedMs: 20_000, fractionDelta: 0.002 },
    { elapsedMs: 30_000, fractionDelta: 0.001 },
  ];
  assert.equal(averageSecondsPerFraction(window), 60 / 0.004);
});

test("minutesLeft rounds and floors at zero", () => {
  assert.equal(minutesLeft(6000, 0.05), 5);
  assert.equal(minutesLeft(6000, -0.1), 0);
});

test("paceScreenPosition: paginated screen is one page of the section", () => {
  const position = paceScreenPosition({
    fraction: 0.3, sectionStart: 0.2, sectionEnd: 0.4,
    renderer: { pages: 12 }, reflowable: true, scrolled: false,
  });
  assert.ok(position);
  assert.equal(position.sectionEnd, 0.4);
  assert.ok(Math.abs(position.screen - 0.2 / 10) < 1e-12);
});

test("paceScreenPosition: scrolled screen is the viewport over the section's length", () => {
  const position = paceScreenPosition({
    fraction: 0.3, sectionStart: 0.2, sectionEnd: 0.4,
    renderer: { size: 800, viewSize: 8000 }, reflowable: true, scrolled: true,
  });
  assert.ok(position);
  assert.ok(Math.abs(position.screen - 0.02) < 1e-12);
});

test("paceScreenPosition: a fixed-layout section is one screen", () => {
  const position = paceScreenPosition({
    fraction: 0.3, sectionStart: 0.25, sectionEnd: 0.3,
    renderer: {}, reflowable: false, scrolled: false,
  });
  assert.ok(position);
  assert.ok(Math.abs(position.screen - 0.05) < 1e-12);
});

test("paceScreenPosition: nothing to measure gives null", () => {
  const base = { renderer: { pages: 12 }, reflowable: true, scrolled: false };
  assert.equal(paceScreenPosition({ ...base, fraction: undefined, sectionStart: 0, sectionEnd: 1 }), null);
  assert.equal(paceScreenPosition({ ...base, fraction: 0.5, sectionStart: 0.5, sectionEnd: 0.5 }), null);
  assert.equal(paceScreenPosition({ ...base, fraction: 0.5, sectionStart: 0.4, sectionEnd: 0.6, renderer: { pages: 2 } }), null);
});
