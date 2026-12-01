/**
 * The largest font size, stepping down from `max` to `min`, at which `fits`
 * says the text fits. Falls back to `min` when nothing does — the caller still
 * truncates past that, so a label can never break the layout, but at the floor
 * every label the app ships fits (see `FitLabel`).
 *
 * Pure so it is unit-testable without a DOM: `fits` is the only thing that
 * touches layout.
 */
export function fitFontSize(
  fits: (sizePx: number) => boolean,
  max: number,
  min: number,
  step = 0.25,
): number {
  for (let size = max; size > min; size = Math.round((size - step) * 100) / 100) {
    if (fits(size)) return size;
  }
  return min;
}

/**
 * The floor. Below this the nav label stops reading as text at arm's length on
 * a 1x display; every shipped locale's labels fit above it.
 */
export const FIT_LABEL_MIN_PX = 8.5;

/**
 * How much room, in CSS px, a label must leave to count as fitting.
 *
 * The browser decides the ellipsis on the text's fractional width, but
 * `scrollWidth`/`clientWidth` are rounded to whole pixels — text 0.3px too wide
 * reads as "fits" (56 <= 56) and still shows "Vocabula…". So the check uses
 * fractional widths, and this slack absorbs the last sub-pixel differences
 * between how a range measures text and how the line lays it out.
 */
export const FIT_LABEL_SLACK_PX = 0.5;

/**
 * Whether text of `textWidth` shows in full in `availableWidth` (both
 * fractional px, in the same space). Pure for the same reason as
 * `fitFontSize`.
 */
export function textFits(textWidth: number, availableWidth: number, slack = FIT_LABEL_SLACK_PX): boolean {
  return textWidth <= availableWidth - slack;
}

/**
 * Whether a `FitLabel`'s text shows in full at its current font size, from
 * fractional layout widths. The room is the parent's content box less the
 * label's own padding — what `max-width: 100%` gives the label — so the answer
 * does not depend on the label shrink-wrapping its text. Rects include any
 * transform on the way up (a press scale, a page transition); paddings are
 * scaled by the same factor so the two sides stay in one space.
 */
export function measureFit(el: HTMLElement): boolean {
  const parent = el.parentElement;
  const range = document.createRange();
  range.selectNodeContents(el);
  const text = range.getBoundingClientRect().width;
  range.detach?.();
  if (!parent) return textFits(text, el.getBoundingClientRect().width);
  const outer = parent.getBoundingClientRect().width;
  if (outer === 0) return true; // not laid out yet; the ResizeObserver re-fits when it is
  const scale = parent.offsetWidth > 0 ? outer / parent.offsetWidth : 1;
  const ps = getComputedStyle(parent);
  const ls = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  const inset =
    px(ps.paddingLeft) + px(ps.paddingRight) + px(ps.borderLeftWidth) + px(ps.borderRightWidth) +
    px(ls.paddingLeft) + px(ls.paddingRight) + px(ls.borderLeftWidth) + px(ls.borderRightWidth);
  return textFits(text, outer - inset * scale, FIT_LABEL_SLACK_PX * scale);
}

/**
 * The width, in the label's own CSS px, that it needs to show its text in full
 * at its current font size: the text, its padding and border, and the slack.
 * `FitLabel` measures it at the floor size and makes it the label's
 * `min-width`, which a flexible parent slot then honours.
 */
export function floorWidth(el: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  const text = range.getBoundingClientRect().width;
  range.detach?.();
  const rect = el.getBoundingClientRect().width;
  const scale = rect > 0 && el.offsetWidth > 0 ? rect / el.offsetWidth : 1;
  const ls = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  const inset = px(ls.paddingLeft) + px(ls.paddingRight) + px(ls.borderLeftWidth) + px(ls.borderRightWidth);
  return Math.ceil((text / scale + inset + FIT_LABEL_SLACK_PX) * 4) / 4;
}
