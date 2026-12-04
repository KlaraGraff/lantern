import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY } from "./sentence-gloss.ts";

/** The pregloss switch is an auto-analysis job, so its key follows that registry's naming. */
export const PREGLOSS_ENABLED_SETTING_KEY = "auto_analysis_enabled_pregloss";
/** The Chinese-book weave switch, an auto-analysis job like pregloss. */
export const WEAVE_ENABLED_SETTING_KEY = "auto_analysis_enabled_weave";
/** The most of a Chinese section weave may swap, in percent of its words. */
export const WEAVE_MAX_PERCENT_SETTING_KEY = "weave_max_percent";

/**
 * The AI reading aids (pregloss, sentence gloss, weave) ship on (2026-12-03,
 * matching `default_enabled` in auto_analysis.rs `JOBS`): a key nobody has
 * written reads as on, only an explicit "false" is off.
 */
export function readingAidEnabled(value: string | undefined): boolean {
  return value !== "false";
}

export const READING_ASSISTANCE_SETTINGS_CHANGED = "reading-assistance-settings-changed";

export interface ReadingAssistanceSettingsChangedPayload {
  keys: string[];
}

export const READING_ASSISTANCE_SETTING_KEYS = [
  "double_click_quick_lookup",
  "triple_click_quick_select",
  "triple_click_scope",
  "auto_highlight_lookup_words",
  "marker_style_config",
  "learning_card_config",
  "reader_bindings",
  "show_menu_shortcuts",
  "passive_vocab_enabled",
  "passive_vocab_style",
  "passive_vocab_limit",
  PREGLOSS_ENABLED_SETTING_KEY,
  SENTENCE_GLOSS_ENABLED_SETTING_KEY,
  WEAVE_ENABLED_SETTING_KEY,
  WEAVE_MAX_PERCENT_SETTING_KEY,
] as const;

export async function notifyReadingAssistanceSettingsChanged(keys: string[]) {
  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  if (uniqueKeys.length === 0) return;
  const payload = { keys: uniqueKeys } satisfies ReadingAssistanceSettingsChangedPayload;
  await emit(READING_ASSISTANCE_SETTINGS_CHANGED, payload);
}

export function listenForReadingAssistanceSettingsChanged(
  handler: (payload: ReadingAssistanceSettingsChangedPayload) => void,
): Promise<UnlistenFn> {
  return listen<ReadingAssistanceSettingsChangedPayload>(READING_ASSISTANCE_SETTINGS_CHANGED, (event) => {
    handler(event.payload);
  });
}

export function readingAssistanceSettingsChanged(
  current: Record<string, string>,
  previous: Record<string, string>,
) {
  return READING_ASSISTANCE_SETTING_KEYS.some((key) => current[key] !== previous[key]);
}
