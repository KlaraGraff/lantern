/**
 * Where a bottom sheet settles when the finger lets go of its grabber.
 *
 * Pure so the thresholds have tests; `BottomSheet` feeds it what the pointer
 * events measured and applies the answer.
 */

export type SheetDetent = "half" | "full";

export interface SheetReleaseInput {
  /** Whether the sheet has two stops, or only "open" and "closed". */
  detents: boolean;
  /** The stop the drag started from. */
  detent: SheetDetent;
  /** The sheet's height (px) when the drag started. */
  startHeight: number;
  /** How far the finger travelled, px, down positive. */
  dy: number;
  /** Finger speed at release, px/ms, down positive. */
  velocity: number;
  /** Height of the box the sheet rises into (the viewport above the keyboard). */
  containerHeight: number;
}

/** A flick this fast decides on its own, however short the drag. */
export const FLICK_VELOCITY = 0.5;
/** A plain drag has to travel this far down past the lowest stop to close. */
export const CLOSE_DISTANCE = 80;
/** Mirrors the sheet's `h-[55%]`. */
export const HALF_FRACTION = 0.55;

export function resolveSheetRelease(input: SheetReleaseInput): SheetDetent | "close" {
  const { detents, detent, startHeight, dy, velocity, containerHeight } = input;
  const flickDown = velocity > FLICK_VELOCITY;
  const flickUp = velocity < -FLICK_VELOCITY;

  if (!detents) {
    return flickDown || dy > CLOSE_DISTANCE ? "close" : detent;
  }

  const half = containerHeight * HALF_FRACTION;
  const end = startHeight - dy;

  if (flickUp) return "full";
  if (flickDown) {
    // A flick down from the tall stop lands on half, not straight off-screen:
    // one gesture, one step, the same as the drag that brought it up.
    return detent === "full" && end > half * 0.6 ? "half" : "close";
  }
  if (end < half - CLOSE_DISTANCE) return "close";
  const full = containerHeight;
  return end > (half + full) / 2 ? "full" : "half";
}

/**
 * How far a detented sheet has risen, 0 to 1, for the page behind it
 * (`sheet-recede.ts`): the tall stop is 1, the half stop `HALF_FRACTION`.
 * While dragging it follows the visible height from where the drag started,
 * so the page moves with the finger from the first frame and settles to the
 * stop's value when the finger lets go.
 */
export function sheetRecedeProgress(
  detent: SheetDetent,
  drag?: { startHeight: number; visibleHeight: number },
): number {
  const rest = detent === "full" ? 1 : HALF_FRACTION;
  if (!drag || drag.startHeight <= 0) return rest;
  return Math.min(1, Math.max(0, (rest * drag.visibleHeight) / drag.startHeight));
}
