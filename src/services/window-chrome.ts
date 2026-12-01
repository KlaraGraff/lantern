import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

/**
 * Where the macOS traffic lights sit in the library window, and the room the
 * page leaves around them. One place, because four things have to agree:
 *
 * - `tauri.conf.json` → `app.windows[0].trafficLightPosition` places the
 *   buttons (a test holds the two numbers equal — the config cannot import);
 * - `--spacing-titlebar` is the top row they sit in: page headers start under
 *   it, `TitlebarActions` centres a page's buttons on it, and the floating
 *   cards (`viewport-bounds.ts`, #163) keep out of it;
 * - `--spacing-titlebar-slim` is what the reader keeps clear when it runs in
 *   this window;
 * - `--spacing-rail-inset` floats the navigation rail as a card the lights sit inside
 *   (macOS 26 style: the sidebar is a panel, not a column).
 *
 * A standalone reader window keeps the system's own placement: it has no rail
 * to sit in, and its slimmer header was laid out around the default spot. So
 * the overrides below are scoped to `:root[data-window="main"]` in index.css,
 * and `markWindowChrome()` sets that attribute.
 *
 * The system draws the buttons at a fixed size that page zoom does not touch,
 * which is why every one of these CSS lengths divides `--app-zoom` back out.
 */
export const MAIN_WINDOW_TRAFFIC_LIGHTS = { x: 20, y: 20 } as const;

/** Height of the library window's top row, in screen px (see index.css). */
export const MAIN_WINDOW_TITLEBAR_PX = 52;

/** Tag the root with this window's role so index.css can pick its chrome. */
export function markWindowChrome(): void {
  let label = "main";
  try {
    label = getCurrentWebviewWindow().label;
  } catch {
    // Outside Tauri (a browser tab, the harness without its mock): the one
    // window there is is the library.
  }
  document.documentElement.dataset.window = label.startsWith("reader-") ? "reader" : "main";
}
