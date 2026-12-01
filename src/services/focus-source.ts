/**
 * Which input the reader is driving the app with, so focus rings only appear
 * for the keyboard.
 *
 * Every modal moves focus into itself when it opens (`focusFirstElement`). The
 * browser's own `:focus-visible` heuristic then has to guess whether that
 * programmatic focus deserves a ring, and WebKit guesses "yes" whenever no
 * pointer has touched the page yet — which is exactly the first-launch
 * onboarding card. The result was a system-blue box around "A1" while "B1" was
 * the level actually chosen, and the same box on Settings' first tab.
 *
 * Patching each dialog would only move the problem to the next one, so the
 * decision is made once, here, from the last real input: a navigation key
 * (Tab, arrows, Home/End, Page Up/Down) puts the document into keyboard mode,
 * any pointer press takes it back out. `index.css` draws the one accent ring on
 * `:focus-visible` and suppresses it unless `html[data-focus-source="keyboard"]`.
 * The app starts in pointer mode, so nothing is ringed until a key asks for it.
 *
 * Shortcuts with ⌘/Ctrl/Alt (⌘K, ⌘,) do not count: they open a layer, they do
 * not walk through one, and a ring on the first control of a palette opened by
 * ⌘K would be the same bug again. Typing letters does not count either.
 */

export type FocusSource = "keyboard" | "pointer";

const NAVIGATION_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/** Just the parts of a keydown the decision reads. */
export interface FocusKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/** Whether this keydown is the reader moving focus by keyboard. Shift is fine (Shift+Tab). */
export function isKeyboardNavigation(event: FocusKeyEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return NAVIGATION_KEYS.has(event.key);
}

let installed = false;

function setSource(source: FocusSource): void {
  const root = document.documentElement;
  if (root.dataset.focusSource !== source) root.dataset.focusSource = source;
}

/**
 * Wire it up once, before React mounts. Capture phase on `window`, so the mode
 * flips before any dialog's own Tab handler moves focus — the element that Tab
 * lands on is already in keyboard mode when it receives focus.
 */
export function installFocusSource(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  setSource("pointer");
  window.addEventListener(
    "keydown",
    (event) => {
      if (isKeyboardNavigation(event)) setSource("keyboard");
    },
    true,
  );
  window.addEventListener("pointerdown", () => setSource("pointer"), true);
}
