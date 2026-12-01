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
