/**
 * Purely local reading-speed estimator (P1.5): a sliding window over the time
 * between consecutive *ordinary* moves through the book — a page turn, or a
 * scroll — used to project "minutes left in this section" and "time left in
 * the book". No telemetry, no backend — every sample lives only in memory for
 * the current reading session and resets on every book switch.
 *
 * Distance is measured in whole-book fraction (0–1, unrounded), the one unit
 * every layout reports on every move. It used to be pages within a section
 * plus the integer book percentage, which left the time-left modes on
 * "calculating…" for good wherever those didn't move: in scrolled mode
 * (there are no pages), in books whose sections are a page or two long
 * (every turn crossed a section), and — for book time — in long books, where
 * eight turns rarely cross a whole percent.
 */

/** Where the reader is, taken on every relocate. */
export interface PacePosition {
  /** Whole-book position, 0–1, unrounded. */
  fraction: number;
  /** Whole-book fraction at which the current section ends. */
  sectionEnd: number;
  /** How much of the whole book one screen shows: the yardstick that tells
   * an ordinary turn or scroll from a jump (TOC, scrubber, search, link). */
  screen: number;
}

export interface PaceSnapshot {
  fraction: number;
  screen: number;
  /** `Date.now()` when the position was reached. */
  timestampMs: number;
}

export interface PaceSample {
  elapsedMs: number;
  /** Whole-book fraction covered by this move. */
  fractionDelta: number;
}

/** Samples kept in the sliding window. Small enough that a change in pace
 * (skimming, then settling into slow reading) shows up within a few turns. */
export const PACE_WINDOW_SIZE = 8;

/**
 * Elapsed time above this is treated as the app having sat idle — closed on a
 * desk overnight, a long interruption — rather than continuous reading, and
 * the sample is dropped instead of poisoning the average with an outlier.
 */
export const PACE_MAX_ELAPSED_MS = 5 * 60 * 1000;

/** Below this, a move is not yet a sample: the anchor stays put and the next
 * move is measured from it, so quick successive turns or scroll steps add up
 * instead of each being thrown away. */
export const PACE_MIN_ELAPSED_MS = 250;

/** A move longer than this many screens is a jump, not reading. A two-page
 * spread is one screen; a long scroll stays under it. */
export const PACE_MAX_SCREENS = 2.5;

/** Below this many qualifying samples, an estimate would be noise — the
 * caller should show "calculating…" instead of a number. */
export const PACE_MIN_SAMPLES = 3;

/**
 * What a move from `previous` to `next` means for the window:
 * - `sample`: an ordinary forward move — record it and measure from `next`.
 * - `wait`: too soon after the anchor (a duplicate event, a scroll still
 *   going) or no movement at all — keep measuring from `previous`.
 * - `reset`: not reading — a jump, a backward move, an idle gap, or no
 *   anchor yet — start measuring afresh from `next`.
 */
export type PaceStep =
  | { kind: "sample"; sample: PaceSample }
  | { kind: "wait" }
  | { kind: "reset" };

export function derivePaceStep(previous: PaceSnapshot | null, next: PaceSnapshot): PaceStep {
  if (!previous) return { kind: "reset" };
  if (![next.fraction, previous.fraction].every(Number.isFinite)) return { kind: "reset" };

  const fractionDelta = next.fraction - previous.fraction;
  const elapsedMs = next.timestampMs - previous.timestampMs;
  if (fractionDelta < 0) return { kind: "reset" };
  if (elapsedMs > PACE_MAX_ELAPSED_MS) return { kind: "reset" };

  const screen = Math.max(previous.screen, next.screen);
  if (!(screen > 0) || fractionDelta > screen * PACE_MAX_SCREENS) return { kind: "reset" };

  if (fractionDelta === 0 || elapsedMs < PACE_MIN_ELAPSED_MS) return { kind: "wait" };
  return { kind: "sample", sample: { elapsedMs, fractionDelta } };
}

/** Appends a sample, keeping only the most recent `PACE_WINDOW_SIZE`. */
export function pushPaceSample(
  window: readonly PaceSample[],
  sample: PaceSample,
): PaceSample[] {
  const next = [...window, sample];
  return next.length > PACE_WINDOW_SIZE ? next.slice(next.length - PACE_WINDOW_SIZE) : next;
}

/**
 * Average seconds per whole-book fraction across the window: all the time read
 * over all the distance moved, so a short move doesn't weigh like a long one.
 */
export function averageSecondsPerFraction(window: readonly PaceSample[]): number | null {
  if (window.length < PACE_MIN_SAMPLES) return null;
  const totalSeconds = window.reduce((sum, sample) => sum + sample.elapsedMs / 1000, 0);
  const totalFraction = window.reduce((sum, sample) => sum + sample.fractionDelta, 0);
  return totalFraction > 0 ? totalSeconds / totalFraction : null;
}

/** Minutes to cover `fractionLeft` at the window's pace; `null` when there
 * isn't yet a usable estimate — the caller shows "calculating…". */
export function minutesLeft(
  secondsPerFraction: number | null,
  fractionLeft: number,
): number | null {
  if (secondsPerFraction === null) return null;
  return Math.max(0, Math.round((Math.max(0, fractionLeft) * secondsPerFraction) / 60));
}

/** The parts of foliate's renderer (paginator) the screen size is read from. */
interface PaceRenderer {
  /** Screen length along the reading direction, in px. */
  size?: unknown;
  /** The open section's whole length along it, in px (scrolled mode). */
  viewSize?: unknown;
  /** The open section's page count, plus foliate's two blank edge pages
   * (paginated mode). */
  pages?: unknown;
}

/**
 * The position a relocate reports, in the units the pace estimate needs, or
 * `null` when the section has no measurable extent (a non-linear section, or
 * a layout that hasn't settled yet).
 */
export function paceScreenPosition({
  fraction,
  sectionStart,
  sectionEnd,
  renderer,
  reflowable,
  scrolled,
}: {
  fraction: unknown;
  sectionStart: number | undefined;
  sectionEnd: number | undefined;
  renderer: PaceRenderer | null | undefined;
  /** False for fixed-layout books, where one section is one screen. */
  reflowable: boolean;
  scrolled: boolean;
}): PacePosition | null {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  if (sectionStart === undefined || sectionEnd === undefined) return null;
  if (!Number.isFinite(sectionStart) || !Number.isFinite(sectionEnd)) return null;
  const span = sectionEnd - sectionStart;
  if (!(span > 0)) return null;

  let screenInSection = 1;
  if (reflowable && scrolled) {
    const size = Number(renderer?.size);
    const viewSize = Number(renderer?.viewSize);
    screenInSection = size > 0 && viewSize > 0 ? Math.min(1, size / viewSize) : Number.NaN;
  } else if (reflowable) {
    const pages = Number(renderer?.pages) - 2;
    screenInSection = pages > 0 ? 1 / pages : Number.NaN;
  }
  if (!(screenInSection > 0)) return null;
  return { fraction, sectionEnd, screen: screenInSection * span };
}
