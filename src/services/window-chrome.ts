import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

/**
 * Where the macOS traffic lights sit in the library window, and the room the
 * page leaves around them. One place, because four things have to agree:
 *
 * - `commands/traffic_lights.rs` places the buttons: at launch from its own
 *   `DEFAULT_X` / `DEFAULT_Y` (a test holds them equal to the numbers here),
 *   then wherever `mainWindowTrafficLights` says for the current zoom;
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
 * The system draws the buttons at a fixed size that page zoom does not touch.
 * The top row does zoom — its buttons grow with the page, so the row has to as
 * well — but never shrinks below the lights' own row, and the lights move down
 * to stay level with its middle (`mainWindowTrafficLights`). The lengths that
 * only make room for the lights (the left clearance, the rail inset) divide
 * `--app-zoom` back out and stay the same number of screen pixels.
 */
// Measured on the macOS 26 runner (e2e-window-chrome.yml): x is the close
// button's left edge, and the buttons' centre lands about 1.5 px above y.
// x 16 centres the 60 px group in the 76 px rail card that starts 8 px in;
// y 28 puts the centre at ~26, the middle of the 52 px top row, level with
// the page's top-row buttons.
export const MAIN_WINDOW_TRAFFIC_LIGHTS = { x: 16, y: 28 } as const;

/**
 * How far a page that has no rail (the reader, a book's page, review) keeps
 * its top row's first control from the window's left edge, in screen px: the
 * lights' x, the 60 px group, and a 16 px gap. `--spacing-lights-clear` in
 * index.css is this number.
 */
export const MAIN_WINDOW_LIGHTS_CLEARANCE_PX = MAIN_WINDOW_TRAFFIC_LIGHTS.x + 60 + 16;

/** Height of the library window's top row at 100%, in px (see index.css). */
export const MAIN_WINDOW_TITLEBAR_PX = 52;

/**
 * The library window's top row in screen px at a zoom factor: it zooms with
 * everything else above 100%, and below it holds at the lights' 52 px.
 * `--spacing-titlebar` in index.css is this, written in CSS px.
 */
export function mainWindowTitlebarScreenPx(zoom: number): number {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return MAIN_WINDOW_TITLEBAR_PX * Math.max(1, factor);
}

/**
 * Where the lights go at a zoom factor: x never moves (the left clearance is
 * fixed in screen px), and y keeps their middle on the row's middle — the row
 * grows downward, so the lights come down by half of what it gained.
 */
export function mainWindowTrafficLights(zoom: number): { x: number; y: number } {
  const grown = mainWindowTitlebarScreenPx(zoom) - MAIN_WINDOW_TITLEBAR_PX;
  return { x: MAIN_WINDOW_TRAFFIC_LIGHTS.x, y: MAIN_WINDOW_TRAFFIC_LIGHTS.y + Math.round(grown / 2) };
}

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
