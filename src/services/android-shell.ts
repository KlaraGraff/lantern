/**
 * The web half of the Android shell (`MainActivity.kt` is the other half;
 * they talk through the `LanternAndroid` object it adds to the page).
 *
 * The phone layout is the iPhone's — the same narrow shells, tab bar and
 * bottom sheets. What Android needs on top of it is four things the system
 * does differently, each answered here and nowhere else:
 *
 * - **Safe area.** The app draws under the status bar and the navigation bar
 *   as it does on the iPhone, but Android's WebView reports every
 *   `env(safe-area-inset-*)` as 0 there. The shell measures the bars and
 *   pushes them in; they land on `--native-safe-*`, which `index.css` puts in
 *   front of `env()`. Every component already reads `--spacing-safe-*`, so
 *   nothing else changes.
 * - **Keyboard.** The shell shrinks the WebView above the keys (edge to edge
 *   turned `adjustResize` off) and zeroes the bottom inset while they are up;
 *   `keyboard-viewport.ts` does the rest exactly as on the iPhone.
 * - **Back.** One press closes one layer. The press is replayed as the Esc
 *   key, because Esc is already the app's "close the topmost thing" on the
 *   desktop — every card, menu, sheet and dialog answers it, and the reader
 *   walks its own layers with it. When nothing closes, back goes to the
 *   previous page; on the library page it goes to the shelf workspace, and
 *   on the shelf the app goes to the background.
 * - **Bar icons.** Dark or light icons to match what the page paints under
 *   the status bar and under the navigation bar — the reader's paper can be
 *   dark in a light app and the other way round, so the theme alone is not
 *   enough.
 *
 * Plus the glass tier: a phone the shell rates too slow for backdrop blur
 * gets `data-glass="solid"` on the root, and `index.css` swaps the glass for
 * opaque paper.
 */

import { invalidateSafeInsets } from "../utils/safe-inset.ts";

/** What `MainActivity.Bridge` exposes. Absent outside the Android app. */
interface AndroidBridge {
  insets(): string;
  setBarStyle(topDark: boolean, bottomDark: boolean): void;
  leaveApp(): void;
  solidGlass(): boolean;
}

interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  /** The bottom bar holds tappable buttons (three-button navigation), not a gesture handle. */
  buttons?: boolean;
}

declare global {
  interface Window {
    LanternAndroid?: AndroidBridge;
    __lanternAndroidInsets?: (insets: Insets) => void;
    __lanternSystemBack?: () => void;
  }
}

// ── Back ─────────────────────────────────────────────────────────────────

let systemBackDepth = 0;

/**
 * True while a back press is being replayed as Esc. The reader asks: on the
 * keyboard its bare page needs a second Esc to leave (a stray key must not
 * close the book), but the back button already means "leave".
 */
export function isSystemBack(): boolean {
  return systemBackDepth > 0;
}

function isTextEntry(el: Element | null): el is HTMLElement {
  if (el == null) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || (el as HTMLElement).isContentEditable === true;
}

/** What the back logic needs from the page, injectable for tests. */
export interface SystemBackDeps {
  document: Document;
  /** Resolves after the press has had time to change the page. */
  settle: () => Promise<void>;
  /** The router history index (0 = first entry this session). */
  historyIndex: () => number;
  pathname: () => string;
  goBack: () => void;
  goHome: () => void;
  /** On the library page: whether its shelf workspace is the one showing. */
  onShelf: () => boolean;
  showShelf: () => void;
}

function escapeEvent(view: (Window & typeof globalThis) | null): Event {
  const init = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
  const Ctor = view?.KeyboardEvent ?? globalThis.KeyboardEvent;
  if (Ctor) return new Ctor("keydown", init);
  // No keyboard events (a unit test under Node): a plain event that reads the same.
  const event = new Event("keydown", init);
  Object.defineProperty(event, "key", { value: "Escape" });
  return event;
}

/**
 * Sends one Esc at `target` and reports whether anything answered it: either
 * a handler claimed it (`preventDefault`), or the page lost or changed a
 * layer before it settled. Many of the app's Esc handlers just close
 * themselves without claiming the key, so the DOM is the only witness they
 * all leave. Attribute changes are limited to the ones a layer toggles, so a
 * page that merely re-renders a class does not swallow the press.
 */
/** Attributes a layer flips as it opens or closes (`presence.tsx` marks a closing layer `data-presence="closing"` and `inert`, and keeps it mounted through its exit). */
const LAYER_ATTRIBUTES = ["open", "hidden", "inert", "aria-hidden", "aria-expanded", "data-state", "data-open", "data-presence"];

/**
 * Whether a removed node could be a layer closing, rather than background
 * churn: a layout probe (`safe-inset.ts`), a toast or a live status line
 * finishing on its own does not answer a back press.
 */
function isLayerRemoval(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  if (el.hasAttribute("data-layout-probe")) return false;
  const role = el.getAttribute("role");
  if (role === "status" || role === "alert" || role === "progressbar" || el.hasAttribute("aria-live")) return false;
  return true;
}

function recordsAnswer(records: MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === "attributes") return true;
    for (const node of record.removedNodes) if (isLayerRemoval(node)) return true;
  }
  return false;
}

/**
 * Sends one Esc at `target` and reports whether anything answered it: either
 * a handler claimed it (`preventDefault`), or the page lost or changed a
 * layer before it settled. Many of the app's Esc handlers just close
 * themselves without claiming the key, so the DOM is the only witness they
 * all leave. Attribute changes are limited to the ones a layer toggles, so a
 * page that merely re-renders a class does not swallow the press.
 */
async function escapeAnswered(target: EventTarget, deps: SystemBackDeps): Promise<boolean> {
  const doc = deps.document;
  const view = doc.defaultView;
  let changed = false;
  const observer =
    view && "MutationObserver" in view
      ? new view.MutationObserver((records) => {
          if (recordsAnswer(records)) changed = true;
        })
      : null;
  observer?.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: LAYER_ATTRIBUTES,
  });
  const event = escapeEvent(view);
  systemBackDepth += 1;
  try {
    target.dispatchEvent(event);
  } finally {
    systemBackDepth -= 1;
  }
  await deps.settle();
  if (observer) {
    if (recordsAnswer(observer.takeRecords())) changed = true;
    observer.disconnect();
  }
  return event.defaultPrevented || changed;
}

/**
 * Where to send Esc when no field holds focus. Not `document`: an event sent
 * there never passes through React's root, so a dialog that closes from its
 * own `onKeyDown` would not hear it. The topmost open layer does, and the
 * event still bubbles on to the window listeners (the reader's).
 */
function escapeTarget(doc: Document): EventTarget {
  const active = doc.activeElement;
  if (active && active !== doc.body && active !== doc.documentElement) return active;
  if (typeof doc.querySelectorAll === "function") {
    const layers = doc.querySelectorAll(
      '[aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [data-presence="open"]',
    );
    const top = layers[layers.length - 1];
    if (top) return top;
  }
  return doc.body ?? doc;
}

/**
 * One back press. Returns false when there is nothing left to go back to —
 * the shelf, with nothing open — and the app should go to the background.
 */
export async function runSystemBack(deps: SystemBackDeps): Promise<boolean> {
  const doc = deps.document;
  const active = doc.activeElement;
  if (await escapeAnswered(escapeTarget(doc), deps)) return true;

  // A text field kept focus after the keyboard went down (the system closes
  // the keyboard itself and never tells the page). Its own Esc may mean
  // nothing, while the panel around it would close on an Esc from outside —
  // so let go of the field and ask once more from the page.
  if (isTextEntry(active)) {
    active.blur();
    if (await escapeAnswered(escapeTarget(doc), deps)) return true;
  }

  // The library page is the app's start: from another workspace back goes to
  // the shelf, and from the shelf it leaves — never back into a book closed
  // a moment ago, which is where the history would lead.
  if (deps.pathname() === "/") {
    if (deps.onShelf()) return false;
    deps.showShelf();
    return true;
  }
  if (deps.historyIndex() > 0) deps.goBack();
  else deps.goHome();
  return true;
}

/** Two frames: a React update flushed by the key lands in the first. */
function settleFrames(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    // rAF stalls while the page is not drawing; never hold the back press.
    setTimeout(finish, 120);
  });
}

// ── Bar icons ────────────────────────────────────────────────────────────

/** Relative luminance of an `rgb()`/`rgba()` string, or null if transparent. */
export function backgroundLuminance(color: string): number | null {
  const match = color.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/);
  if (!match) return null;
  const alphaText = match[4];
  const alpha =
    alphaText === undefined ? 1 : alphaText.endsWith("%") ? parseFloat(alphaText) / 100 : parseFloat(alphaText);
  // A see-through layer (the glass bars, a scrim) does not decide what the
  // bar sits on; the paper under it does.
  if (!(alpha >= 0.5)) return null;
  const channel = (v: string) => {
    const c = parseFloat(v) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(match[1]) + 0.7152 * channel(match[2]) + 0.0722 * channel(match[3]);
}

/**
 * Whether the page is dark at a point: the first fairly opaque background in
 * the stack there, top to bottom. Falls back to the app theme when nothing
 * on the stack paints.
 */
export function isDarkAt(doc: Document, x: number, y: number): boolean {
  const view = doc.defaultView;
  const stack = doc.elementsFromPoint(x, y);
  for (const element of stack) {
    const luminance = backgroundLuminance(view?.getComputedStyle(element).backgroundColor ?? "");
    if (luminance !== null) return luminance < 0.4;
  }
  return doc.documentElement.classList.contains("dark");
}

function installBarStyle(bridge: AndroidBridge): void {
  let last = "";
  let timer: number | undefined;
  const measure = () => {
    timer = undefined;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const topDark = isDarkAt(document, width / 2, 1);
    const bottomDark = isDarkAt(document, width / 2, height - 1);
    const key = `${topDark}/${bottomDark}`;
    if (key === last) return;
    last = key;
    bridge.setBarStyle(topDark, bottomDark);
  };
  // Throttled, not per mutation: a page turn or an animation would otherwise
  // sample the page dozens of times a second.
  const schedule = () => {
    if (timer !== undefined) return;
    timer = window.setTimeout(measure, 150);
  };
  new MutationObserver(schedule).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme"],
    childList: true,
    subtree: true,
  });
  window.addEventListener("resize", schedule);
  window.addEventListener("popstate", schedule);
  document.addEventListener("scroll", schedule, { capture: true, passive: true });
  measure();
}

// ── Install ──────────────────────────────────────────────────────────────

export type AndroidShellOptions = Pick<SystemBackDeps, "historyIndex" | "goBack" | "goHome" | "onShelf" | "showShelf">;

/** Inert unless the Android shell's bridge is on the page. */
export function installAndroidShell(options: AndroidShellOptions): void {
  if (typeof window === "undefined") return;
  const bridge = window.LanternAndroid;
  if (!bridge) return;
  const root = document.documentElement;

  // The shell zeroes the bottom inset itself while the keyboard is up, and
  // knows when it goes down even if a field keeps focus; keyboard-viewport.ts
  // leaves the bottom inset alone when this is set.
  root.dataset.nativeInsets = "true";
  const applyInsets = (insets: Insets) => {
    root.style.setProperty("--native-safe-top", `${insets.top}px`);
    root.style.setProperty("--native-safe-right", `${insets.right}px`);
    root.style.setProperty("--native-safe-bottom", `${insets.bottom}px`);
    root.style.setProperty("--native-safe-left", `${insets.left}px`);
    // A floating bar may ride inside a gesture handle's band, never over buttons (TabBar.tsx).
    if (insets.buttons) root.style.setProperty("--native-bottom-overlap", "0px");
    else root.style.removeProperty("--native-bottom-overlap");
    invalidateSafeInsets();
  };
  window.__lanternAndroidInsets = applyInsets;
  try {
    applyInsets(JSON.parse(bridge.insets()) as Insets);
  } catch {
    // The shell pushes them again on the next inset change.
  }

  try {
    if (bridge.solidGlass()) root.dataset.glass = "solid";
  } catch {
    // Keep the glass.
  }

  let busy = false;
  window.__lanternSystemBack = () => {
    // A second press while the first is still settling would replay Esc on a
    // half-closed layer; the first press's answer covers both.
    if (busy) return;
    busy = true;
    void runSystemBack({
      document,
      settle: settleFrames,
      historyIndex: options.historyIndex,
      pathname: () => window.location.pathname,
      goBack: options.goBack,
      goHome: options.goHome,
      onShelf: options.onShelf,
      showShelf: options.showShelf,
    })
      .then((handled) => {
        if (!handled) bridge.leaveApp();
      })
      .catch(() => bridge.leaveApp())
      .finally(() => {
        busy = false;
      });
  };

  // Tauri's own app plugin registers a back callback too (`AppPlugin.kt`),
  // added after MainActivity's and so asked first: with no JS listener it
  // runs the WebView's history back, which took the reader straight to the
  // shelf with a word card open (the Android smoke run's back-press trace:
  // a popstate and no Esc). With a listener it hands the press here instead,
  // so whichever callback Android asks, the press lands in the same place.
  void import("@tauri-apps/api/app")
    .then(({ onBackButtonPress }) => onBackButtonPress(() => window.__lanternSystemBack?.()))
    .catch(() => {
      // An older shell without the event: MainActivity's callback still answers.
    });

  installBarStyle(bridge);
}
