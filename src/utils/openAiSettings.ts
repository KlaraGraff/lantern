import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { platform } from "../services/platform";
import { requestSettingsFocus, type SettingsFocusRow } from "./settingsFocus";

/**
 * Open Settings · AI on the main window and bring it forward.
 *
 * A cross-window Tauri event rather than the same-window `openSettings()` DOM
 * event, because a reader window can be detached from main and the surface
 * asking for it can be mounted there. Focus is only asked for where a second
 * window can exist: on a single-window platform the caller already lives in
 * the window settings just opened in, and `getByLabel("main")` would reject
 * into an uncaught rejection for no gain — same guard as `notifyReaders.ts`.
 */
export async function openAiSettings(row?: SettingsFocusRow): Promise<void> {
  // A row is on the 模型 page; it scrolls into view once the page is up.
  if (row) requestSettingsFocus(row);
  await invoke("open_settings_on_main", row ? { section: "services", view: "models" } : { section: "services" });
  if (!platform.hasWindow) return;
  const main = await WebviewWindow.getByLabel("main");
  await main?.setFocus();
}
