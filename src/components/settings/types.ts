export interface SettingsProps {
  settings: Record<string, string>;
  loading: boolean;
  refresh: () => Promise<void>;
  save: (key: string, value: string) => Promise<void>;
  saveBulk: (entries: Record<string, string>) => Promise<void>;
  showSavedToast: (msg?: string) => void;
}

/**
 * The settings row: label + hint on the left, one control on the right, 73px
 * tall. Every pane builds its rows from these two strings, so a row is one
 * place to change.
 *
 * Below `md` (the phone layout) the row may wrap. The label keeps a 12rem
 * basis, so a switch or a stepper still fits beside it, while a wide control —
 * anything sized with `ROW_CONTROL_WIDTH` — drops onto its own line at full
 * width instead of squeezing the label into a three-line column. A lone control
 * that wraps keeps to the right edge.
 */
export const SETTINGS_ROW =
  "settings-row flex items-center justify-between gap-x-4 gap-y-2.5 min-h-[73px] py-3 max-md:flex-wrap max-md:[&>*:last-child:not(:first-child)]:ml-auto";
export const SETTINGS_ROW_TEXT = "min-w-0 max-md:flex-[1_1_12rem]";

/** Fixed beside the label; full width once a phone-width row wraps it under. */
export const ROW_CONTROL_WIDTH = "w-[180px] shrink-0 max-md:[.settings-row>&]:grow";
export const ROW_CONTROL_WIDTH_COMPACT = "w-[96px] shrink-0";
// Card design panel: every row control matches the compact/standard/detailed
// segmented control, which needs ~194px for its English labels.
export const ROW_CONTROL_WIDTH_CARD = "w-[200px] shrink-0";
