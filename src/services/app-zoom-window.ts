import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { APP_ZOOM_STORAGE_KEY, DEFAULT_APP_ZOOM, parseAppZoom } from "./app-zoom";
import { platform } from "./platform";
import { MAIN_WINDOW_TRAFFIC_LIGHTS, mainWindowTrafficLights } from "./window-chrome";

/** One zoom for the whole app, so a change has to reach the other window. */
const APP_ZOOM_CHANGED_EVENT = "app-zoom-changed";

export function readAppZoom(): number {
  try {
    return parseAppZoom(localStorage.getItem(APP_ZOOM_STORAGE_KEY));
  } catch {
    return DEFAULT_APP_ZOOM;
  }
}

/**
 * Zoom through the webview rather than through a CSS transform, so the engine
 * handles everything a transform would quietly break: viewport units, media
 * queries, hit testing, and the book's own iframe.
 *
 * `--app-zoom` carries the same factor into CSS for the macOS top row. The
 * traffic lights are drawn by the system at a fixed size and do not zoom with
 * the page: the row around them grows with the zoom (never shrinking below the
 * lights' own row), and the lights are moved down to stay level with it —
 * `window-chrome.ts` has the numbers, `commands/traffic_lights.rs` the move.
 * Only the library window moves its lights; the command ignores the others.
 */
export function applyAppZoom(percent: number): void {
  const factor = percent / 100;
  document.documentElement.style.setProperty("--app-zoom", String(factor));
  try {
    getCurrentWebview().setZoom(factor).catch(() => {});
  } catch {
    // Reached before the webview handle exists, or outside Tauri entirely.
    // This runs before React mounts, so a throw here would cost the whole app.
  }
  if (platform.hasTitleBarInset) {
    const lights = mainWindowTrafficLights(factor);
    // The backend places them at the 100% spot at launch, so a window that
    // opens at 100% — nearly all of them — costs startup no call at all.
    if (lights.x !== lightsSent.x || lights.y !== lightsSent.y) {
      lightsSent = lights;
      invoke("set_traffic_light_position", lights).catch(() => {
        // Not there: forget it, so the next zoom change sends again.
        if (lightsSent === lights) lightsSent = { x: Number.NaN, y: Number.NaN };
      });
    }
  }
}

/** Where the lights were last sent; starts where the backend puts them. */
let lightsSent: { x: number; y: number } = MAIN_WINDOW_TRAFFIC_LIGHTS;

/** Apply it here, remember it, and tell the other windows. */
export function persistAppZoom(percent: number): void {
  applyAppZoom(percent);
  try {
    localStorage.setItem(APP_ZOOM_STORAGE_KEY, String(percent));
  } catch {
    // A store that refuses writes costs the setting its memory, not its effect.
  }
  emit(APP_ZOOM_CHANGED_EVENT, { percent }).catch(() => {});
}

/**
 * The emitting window hears its own event, which re-applies a factor it already
 * has — idempotent, and cheaper than teaching every window who sent what.
 */
export function listenForAppZoom(handler: (percent: number) => void): Promise<UnlistenFn> {
  return listen<{ percent: number }>(APP_ZOOM_CHANGED_EVENT, (event) => {
    const percent = event.payload?.percent;
    // Ignored rather than defaulted: an event that arrives without a level is
    // no reason to drag the window back to 100%.
    if (typeof percent !== "number" || !Number.isFinite(percent)) return;
    handler(parseAppZoom(String(percent)));
  });
}
