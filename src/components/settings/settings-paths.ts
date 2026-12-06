/**
 * Where a settings pane lives, spelled the way the settings window names it:
 * 设置 › 高级 › 自动分析.
 *
 * Copy never writes a path by hand (docs/design/copy.md#settings-paths; the
 * `copy-settings-path` rule in scripts/check-design.mjs). A string nests the
 * pane's key instead — `$t(settingsPath.autoAnalysis)` — and the path behind
 * that key is built here from SETTINGS_HOMES and the language's own labels.
 * A pane that is renamed or moves to another home takes every sentence that
 * points at it along, in both languages; there is no second copy to forget.
 */
import { SETTINGS_HOMES, defaultViewOf, homeOf, paneOf } from "./settings-sections.ts";
import type { SettingsSection, SettingsView } from "../settings-destination";

type Label = (key: string) => string;

/** Between the steps of a path, in every language. */
export const SETTINGS_PATH_SEPARATOR = " › ";

/** The key a string nests to name a pane: `settingsPath.<section>[.<view>]`. */
export function settingsPathKey(section: SettingsSection, view?: SettingsView): string {
  return view ? `settingsPath.${section}.${view}` : `settingsPath.${section}`;
}

/**
 * 设置, then the home, then the pane when its home holds more than one (a tab
 * of 阅读, a row of 高级's list). A one-pane home is named once.
 */
export function spellSettingsPath(label: Label, section: SettingsSection, view?: SettingsView): string {
  const home = homeOf(section, view);
  const steps = [label("settings.title"), label(home.labelKey)];
  const pane = home.layout === "single" ? undefined : paneOf(section, view);
  if (pane) steps.push(label(pane.labelKey));
  return steps.join(SETTINGS_PATH_SEPARATOR);
}

/** Every pane's path under the key a string nests, plus 高级's own list. */
export function settingsPathEntries(label: Label): Record<string, string> {
  const entries: Record<string, string> = {
    [settingsPathKey("advanced")]: spellSettingsPath(label, "advanced"),
  };
  for (const home of SETTINGS_HOMES) {
    for (const pane of home.panes) {
      entries[settingsPathKey(pane.section, pane.view)] = spellSettingsPath(label, pane.section, pane.view);
    }
  }
  return entries;
}

/**
 * A locale table with the paths added, spelled from that table's own labels.
 * src/i18n/index.ts runs every table through this as it loads.
 */
export function withSettingsPaths(table: Record<string, string>): Record<string, string> {
  return { ...table, ...settingsPathEntries((key) => table[key] ?? key) };
}

/**
 * A pane's path for a caller that only knows it at run time (the command
 * palette). A section on its own means the pane it opens on.
 */
export function settingsPath(
  t: Label,
  section: SettingsSection,
  view: SettingsView | undefined = defaultViewOf(section),
): string {
  return t(settingsPathKey(section, view));
}
