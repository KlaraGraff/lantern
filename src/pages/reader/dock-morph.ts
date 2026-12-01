/**
 * 「停靠」 (design §10–11): the answer card beside the sentence turns into the
 * right card. A box the size of the right card starts drawn over the answer
 * card and travels to where the right card stands; the answer's words fade
 * where they were, and the right card's own content comes up when the box
 * lands.
 *
 * The box is a stand-in: the two cards are separate elements with separate
 * content, and scaling either into the other would squash its text for the
 * length of the move. The stand-in has nothing inside it, so it moves by
 * `transform` alone, which the compositor runs even while the reader is busy
 * opening the right card (motion rule ①: only transform and opacity move).
 */

import { motionDuration, motionEasing } from "../../components/motion.ts";

/**
 * The move's timing, read from the motion tokens: `--motion-travel` on
 * `--spring-smooth` for the box crossing the window (it covers most of the
 * distance early and settles without overshoot), `--motion-exit` for the
 * answer's words leaving.
 */
export function dockMorphTiming(): { move: number; fade: number; easing: string } {
  return {
    move: motionDuration("travel"),
    fade: motionDuration("exit"),
    easing: motionEasing("spring-smooth"),
  };
}

/**
 * Marks the reader's shell, the element that carries the reader theme's
 * colour variables. The move's stand-ins are put in it rather than in
 * `document.body`, so the fading copy of the answer card keeps the reader
 * theme's colours instead of falling back to the app's.
 */
export const READER_SHELL_ATTRIBUTE = "data-reader-shell";

/** Where the move's stand-ins go: the reader shell around `target`, else the page. */
export function morphLayer(target: Element): Element {
  return target.closest(`[${READER_SHELL_ATTRIBUTE}]`) ?? target.ownerDocument.body;
}

export interface MorphRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const hasArea = (rect: MorphRect | null): rect is MorphRect =>
  Boolean(rect && rect.width > 0 && rect.height > 0);

/**
 * Whether the hand-off is shown as a move at all. Under reduced motion the
 * right card simply opens, as it does from every other entry point; below the
 * breakpoint the right side is a full-screen sheet with no card to land on;
 * a card with no size on screen has nowhere to start from.
 */
export function shouldMorph({
  from,
  narrow,
  reducedMotion,
}: {
  from: MorphRect | null;
  narrow: boolean;
  reducedMotion: boolean;
}): boolean {
  return !narrow && !reducedMotion && hasArea(from);
}

/**
 * The move, as a transform on a box laid out where the right card stands
 * (origin at its top left): it starts squeezed onto the answer card's box and
 * ends untransformed. `null` when the right card has no box to land on.
 */
export function dockMorphFrames(from: MorphRect, to: MorphRect): Keyframe[] | null {
  if (!hasArea(from) || !hasArea(to)) return null;
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  return [
    { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
    { transform: "translate(0px, 0px) scale(1, 1)" },
  ];
}
