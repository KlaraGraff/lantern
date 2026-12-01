/**
 * Where a floating card goes when it is anchored to something on the page — a
 * word, a gloss, a selection, a highlight — as data.
 *
 * Every text-anchored surface in the reader answers the same two questions:
 *
 *   1. Which part of the window may it stand in at all?
 *   2. Given that, which side of the anchor does it open on, and how far does
 *      it slide to stay whole?
 *
 * Before this module each card answered both on its own, with its own margin
 * and its own idea of "the window". None of them knew about the macOS title
 * bar, so a card opened near the top of the page could land on the traffic
 * lights; some knew about the iPhone status bar and home indicator and some
 * did not. Fixing that per card is how it drifted apart in the first place, so
 * both answers live here once:
 *
 *   - `safeBounds` is question 1: the viewport, less the window's own chrome
 *     (title bar / traffic lights on macOS, status bar and home indicator on a
 *     phone), less an edge margin, optionally narrowed to a container such as
 *     the reader pane.
 *   - `placeAnchored` is question 2: open on the preferred side if the card
 *     fits there, otherwise on the opposite side, otherwise on whichever side
 *     has more room; along the other axis, align with the anchor, flip the
 *     alignment if that overflows, and finally slide (clamp) into bounds.
 *
 * Pure arithmetic on rectangles — no DOM, no React — so it is tested directly.
 * The DOM side (reading the insets) is `viewport-bounds.ts`; the React side
 * (measure, place, re-place on resize) is `use-anchored-placement.ts`. The
 * Floating UI popovers (`popover-placement.ts`) take their padding from the
 * same insets, so every floating surface agrees on question 1.
 */

/** A rectangle by its edges, in viewport (CSS pixel) coordinates. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Space the window itself claims along each edge. */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

/** Clearance every floating card keeps from the edge of the space it may use. */
export const EDGE_MARGIN = 8;

/** Gap between the anchor and the card. */
export const ANCHOR_GAP = 8;

export type Side = "below" | "above" | "right" | "left";
export type Align = "start" | "end";

export interface Size {
  width: number;
  height: number;
}

export interface AnchoredPlacement {
  left: number;
  top: number;
  /** The side the card actually opened on, after any flip. */
  side: Side;
}

/** Anything with edges: a `DOMRect`, a `SerializableRect`, a `Box`. */
export type RectLike = Pick<Box, "left" | "top" | "right" | "bottom">;

export function toBox(rect: RectLike): Box {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

/** A zero-size box at a point — for surfaces anchored at a click. */
export function pointBox(x: number, y: number): Box {
  return { left: x, top: y, right: x, bottom: y };
}

/**
 * The part of the window a floating card may occupy.
 *
 * `within` narrows it to a container (the reader pane, say) — but only ever
 * narrows: a container that runs under the title bar does not lend the card
 * the title bar. The result never inverts; a window too small to leave any
 * room collapses to a zero-size box at the safe top-left rather than to
 * negative width, so callers can clamp against it without special cases.
 */
export function safeBounds(
  viewport: Size,
  insets: Insets = NO_INSETS,
  within?: RectLike | null,
  margin = EDGE_MARGIN,
): Box {
  let left = insets.left;
  let top = insets.top;
  let right = viewport.width - insets.right;
  let bottom = viewport.height - insets.bottom;
  if (within) {
    left = Math.max(left, within.left);
    top = Math.max(top, within.top);
    right = Math.min(right, within.right);
    bottom = Math.min(bottom, within.bottom);
  }
  left += margin;
  top += margin;
  right = Math.max(left, right - margin);
  bottom = Math.max(top, bottom - margin);
  return { left, top, right, bottom };
}

/** Slide `start` so that `[start, start + length]` stays inside `[min, max]`. */
function clampSpan(start: number, length: number, min: number, max: number): number {
  // Too long to fit: pin to the leading edge, so the card's header (and its
  // close button) is the part that stays reachable.
  return Math.max(min, Math.min(start, max - length));
}

/** Keep a box of `size` whose top-left is `point` inside `bounds`. */
export function clampInto(
  point: { left: number; top: number },
  size: Size,
  bounds: Box,
): { left: number; top: number } {
  return {
    left: clampSpan(point.left, size.width, bounds.left, bounds.right),
    top: clampSpan(point.top, size.height, bounds.top, bounds.bottom),
  };
}

const OPPOSITE: Record<Side, Side> = { below: "above", above: "below", right: "left", left: "right" };

/** Room on one side of the anchor, inside bounds, after the gap. */
function room(side: Side, anchor: Box, bounds: Box, gap: number): number {
  switch (side) {
    case "below": return bounds.bottom - (anchor.bottom + gap);
    case "above": return (anchor.top - gap) - bounds.top;
    case "right": return bounds.right - (anchor.right + gap);
    case "left": return (anchor.left - gap) - bounds.left;
  }
}

function isVertical(side: Side): boolean {
  return side === "below" || side === "above";
}

/**
 * Where the card's leading edge goes along the cross axis: aligned with the
 * anchor's start, or — when that overflows the far edge — with its end, and
 * only then slid into bounds.
 */
function crossAxis(
  anchorStart: number,
  anchorEnd: number,
  length: number,
  min: number,
  max: number,
  align: Align,
): number {
  const atStart = anchorStart;
  const atEnd = anchorEnd - length;
  const fits = (start: number) => start >= min && start + length <= max;
  const preferred = align === "start" ? atStart : atEnd;
  const other = align === "start" ? atEnd : atStart;
  if (fits(preferred)) return preferred;
  if (fits(other)) return other;
  return clampSpan(preferred, length, min, max);
}

export interface PlaceOptions {
  anchor: Box;
  size: Size;
  bounds: Box;
  /** The side to open on when there is room. Default `below`. */
  side?: Side;
  /** Alignment with the anchor along the other axis. Default `start`. */
  align?: Align;
  gap?: number;
  /**
   * For `right`/`left`: when neither side has room, open `below`/`above`
   * instead of overlapping the anchor. Default true — a card beside a word
   * that cannot fit beside it is better under the line than on top of it.
   */
  fallbackToVertical?: boolean;
}

/**
 * Where a card of `size` opens against `anchor`, inside `bounds`.
 *
 * Main axis: the preferred side if the card fits whole; else the opposite side
 * if it fits there; else whichever side has more room, slid into bounds (the
 * one case where the card may cover its anchor, because there is nowhere it
 * would not). Cross axis: see `crossAxis`.
 */
export function placeAnchored({
  anchor,
  size,
  bounds,
  side = "below",
  align = "start",
  gap = ANCHOR_GAP,
  fallbackToVertical = true,
}: PlaceOptions): AnchoredPlacement {
  const along = isVertical(side) ? size.height : size.width;
  const opposite = OPPOSITE[side];
  let chosen: Side;
  if (room(side, anchor, bounds, gap) >= along) {
    chosen = side;
  } else if (room(opposite, anchor, bounds, gap) >= along) {
    chosen = opposite;
  } else if (!isVertical(side) && fallbackToVertical) {
    return placeAnchored({ anchor, size, bounds, side: "below", align, gap });
  } else {
    chosen = room(opposite, anchor, bounds, gap) > room(side, anchor, bounds, gap) ? opposite : side;
  }

  if (isVertical(chosen)) {
    const top = chosen === "below" ? anchor.bottom + gap : anchor.top - gap - size.height;
    return {
      side: chosen,
      top: clampSpan(top, size.height, bounds.top, bounds.bottom),
      left: crossAxis(anchor.left, anchor.right, size.width, bounds.left, bounds.right, align),
    };
  }
  const left = chosen === "right" ? anchor.right + gap : anchor.left - gap - size.width;
  return {
    side: chosen,
    left: clampSpan(left, size.width, bounds.left, bounds.right),
    // Beside the anchor the card hangs from the anchor's top line.
    top: crossAxis(anchor.top, anchor.bottom, size.height, bounds.top, bounds.bottom, align),
  };
}
