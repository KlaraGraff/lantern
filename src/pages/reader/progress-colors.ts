/**
 * The reading progress marks — the spine down the left edge, the track along
 * the foot — in the theme's own ink rather than the app's amber: the text
 * colour at about a quarter for what has been read and a little under that
 * for what has not, so they sit on any page colour the way the text does.
 */
export const PROGRESS_FILL_ALPHA = "40"; // 25%
export const PROGRESS_TRACK_ALPHA = "24"; // 14%

export function progressVars(text: string | undefined): Record<string, string> {
  const hex = /^#([0-9a-f]{6})$/i.exec(text?.trim() ?? "")?.[1];
  if (!hex) return {};
  return {
    "--color-progress-fill": `#${hex}${PROGRESS_FILL_ALPHA}`,
    "--color-progress-track": `#${hex}${PROGRESS_TRACK_ALPHA}`,
  };
}
