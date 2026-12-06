/**
 * A row to bring into view when settings next opens — 「去换」 on the lookup
 * card lands on 模型 › 查词和解释 rather than the top of the page.
 *
 * Settings may open in another window (the main one, from a detached reader),
 * and the backend's `open_settings_on_main` carries only a section and a view.
 * Same-origin windows share localStorage, so the row travels beside the event:
 * written just before asking, read once by the page that owns the row.
 */
const KEY = "lantern.settingsFocus";

export type SettingsFocusRow = "ai-role-lookup";

export function requestSettingsFocus(row: SettingsFocusRow): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ row, at: Date.now() }));
  } catch {
    // Storage may be unavailable; the page then simply opens at its top.
  }
}

/** Whether `row` was asked for in the last few seconds; asking again needs a new request. */
export function takeSettingsFocus(row: SettingsFocusRow): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return false;
    const asked = JSON.parse(raw) as { row?: string; at?: number };
    if (asked.row !== row) return false;
    localStorage.removeItem(KEY);
    return typeof asked.at === "number" && Date.now() - asked.at < 10_000;
  } catch {
    return false;
  }
}
