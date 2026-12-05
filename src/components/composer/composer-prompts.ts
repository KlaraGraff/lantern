/**
 * What the discussion composer says before anything is typed, and what an
 * empty discussion is titled. A few quiet lines that rotate, picked by what the
 * reader is doing (just opened, a passage selected, at a chapter's end) and by
 * the hour (late at night). Pure so it can be tested; the panel passes the
 * clock and a seed that changes once per new discussion, so the line does not
 * flicker while the reader types.
 */

export type ComposerScene = "open" | "selection" | "chapterEnd";

export const PLACEHOLDER_KEYS: Record<ComposerScene | "night", readonly string[]> = {
  open: ["ai.prompt.open.1", "ai.prompt.open.2", "ai.prompt.open.3", "ai.prompt.open.4"],
  selection: ["ai.prompt.selection.1", "ai.prompt.selection.2", "ai.prompt.selection.3"],
  chapterEnd: ["ai.prompt.chapterEnd.1", "ai.prompt.chapterEnd.2"],
  night: ["ai.prompt.night.1", "ai.prompt.night.2", "ai.prompt.night.3"],
};

/** 22:00 to 04:59 counts as night. */
export function isNight(hour: number): boolean {
  return hour >= 22 || hour < 5;
}

/**
 * The placeholder's i18n key. A selection always speaks to the selection; at
 * night the night lines replace the plain opening ones, and a chapter's end
 * keeps its own.
 */
export function placeholderKey(scene: ComposerScene, hour: number, seed: number): string {
  const pool = scene === "open" && isNight(hour) ? PLACEHOLDER_KEYS.night : PLACEHOLDER_KEYS[scene];
  const index = ((Math.floor(seed) % pool.length) + pool.length) % pool.length;
  return pool[index];
}

/** The empty discussion's title: 晨读 in the early morning, 夜读时分 at night, otherwise 和这本书聊聊. */
export function emptyTitleKey(hour: number): string {
  if (isNight(hour)) return "ai.startChatNight";
  if (hour >= 5 && hour < 9) return "ai.startChatMorning";
  return "ai.startChat";
}
