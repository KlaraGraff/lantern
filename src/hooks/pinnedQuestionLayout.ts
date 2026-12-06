/** Breathing room above a pinned question — matches the list's top padding,
 *  so a question that already sits at the top does not shift when pinned. */
export const PIN_TOP_GAP = 16;

export interface PinnedLayoutInput {
  /** The scroller's clientHeight; 0 while it is hidden (display: none). */
  viewportHeight: number;
  /** Question top → list bottom, or undefined when there is no question. */
  questionToListEnd: number | undefined;
  /** Question top minus scroller top, or undefined when there is no question. */
  questionOffset: number | undefined;
  pinArmed: boolean;
}

export interface PinnedLayoutPlan {
  /** Height of the trailing spacer. */
  reserve: number;
  /** Amount to add to scrollTop; null = do not scroll. */
  scrollBy: number | null;
  /** Whether the pin request is spent. */
  pinArmed: boolean;
}

/** Pure decision for one layout pass. A hidden scroller has no geometry at
 *  all, so nothing may be measured and — crucially — the pin must stay armed:
 *  spending it on a zero-size layout is what left a cold-started panel at the
 *  top of the chat instead of its newest question. Returns null in that case. */
export function planPinnedLayout(input: PinnedLayoutInput): PinnedLayoutPlan | null {
  if (input.viewportHeight <= 0) return null;
  const reserve = input.questionToListEnd === undefined
    ? 0
    : Math.max(0, Math.round(input.viewportHeight - PIN_TOP_GAP - input.questionToListEnd));
  if (input.pinArmed && input.questionOffset !== undefined) {
    return { reserve, scrollBy: input.questionOffset - PIN_TOP_GAP, pinArmed: false };
  }
  return { reserve, scrollBy: null, pinArmed: input.pinArmed };
}
