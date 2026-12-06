export interface SettingsProps {
  settings: Record<string, string>;
  loading: boolean;
  refresh: () => Promise<void>;
  save: (key: string, value: string) => Promise<void>;
  saveBulk: (entries: Record<string, string>) => Promise<void>;
  showSavedToast: (msg?: string) => void;
}

/**
 * The settings row, two layers (docs/impls/settings-redesign.md S2): the title
 * and one control on the first, the hint under both on the second, spanning the
 * whole row and never wrapping on the desktop. 44px with a title alone, about
 * 62 with a hint; 73px on a phone, where a hint may wrap. Build a row with
 * `SettingsRow` (title, hint, control); this string is what it renders, and
 * what an older hand-written row still carries.
 *
 * The desktop layout is a grid (`.settings-grid` in index.css): the first child
 * — or the first child of a `SETTINGS_ROW_TEXT` wrapper, which dissolves — takes
 * the title cell, every other direct child the control cell, and whatever
 * follows the title inside the wrapper drops to the second layer. In the
 * settings pane consecutive rows group into one rounded block
 * (`.settings-pane .settings-row`).
 *
 * Below `md` (the phone layout) the row is a wrapping flex line. The title keeps
 * a 12rem basis, so a switch or a stepper still fits beside it, while a wide
 * control — anything sized with `ROW_CONTROL_WIDTH` — drops onto its own line
 * at full width. A lone control that wraps keeps to the right edge.
 */
export const SETTINGS_ROW =
  "settings-row settings-grid settings-row-wrap flex items-center justify-between gap-x-4 gap-y-2.5 min-h-[73px] py-3 md:min-h-[44px] md:gap-y-0 md:py-1.5 max-md:flex-wrap max-md:[&>*:last-child:not(:first-child):not(.settings-hint):not(.settings-row-extra)]:ml-auto";
export const SETTINGS_ROW_TEXT = "settings-row-text min-w-0 max-md:flex-[1_1_12rem]";
/**
 * A row whose control cannot sit beside its title — a segmented control of four
 * or more, a chip group, a slider, a swatch strip — stacks it underneath, full
 * width. The one answer to "it does not fit"; `SettingsRow stacked`.
 */
export const SETTINGS_ROW_STACKED =
  "settings-row settings-stack flex flex-col items-stretch gap-2 py-3 md:gap-1.5 md:py-2.5";

/** Fixed beside the label; full width once a phone-width `SETTINGS_ROW` wraps it under. */
export const ROW_CONTROL_WIDTH = "w-[180px] shrink-0 max-md:[.settings-row-wrap>&]:grow";
export const ROW_CONTROL_WIDTH_COMPACT = "w-[96px] shrink-0";
// Card design panel: every row control matches the compact/standard/detailed
// segmented control, which needs ~194px for its English labels.
export const ROW_CONTROL_WIDTH_CARD = "w-[200px] shrink-0";
