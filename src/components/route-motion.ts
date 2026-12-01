/**
 * How the app moves between pages, decided in one place so a page never has
 * to know it is being animated.
 *
 * | kind         | when                                              |
 * | ------------ | ------------------------------------------------- |
 * | `peer`       | the rail's workspaces (a state change, not a route) |
 * | `push`/`pop` | `/` ↔ `/book/:id`, `/` ↔ `/flashcards`, by history direction |
 * | `book-open`  | into `/reader/*`: the cover grows into the page   |
 * | `book-close` | out of `/reader/*`: the page shrinks into its cover |
 *
 * `runRouteTransition` plays one as a view transition where the webview has
 * them: the old page stays on screen as a snapshot and leaves while the new one
 * arrives. The keyframes are in `index.css`, keyed on `data-route-motion` on
 * the root. Without view transitions (macOS 12's Safari 15) the update simply
 * happens, and `App` gives the arriving page its entrance with `element.animate`
 * — the touch slide of `routeKeyframes`, or a desktop slide.
 */
import { prefersReducedMotion } from "./motion.ts";

export type RouteMotion = "peer" | "push" | "pop" | "book-open" | "book-close";

const isReader = (path: string) => path.startsWith("/reader");

export function routeMotion(
  navigationType: "PUSH" | "POP" | "REPLACE",
  fromPath: string,
  toPath: string,
  { standalone = false }: { standalone?: boolean } = {},
): RouteMotion | null {
  if (fromPath === toPath || navigationType === "REPLACE") return null;
  if (isReader(toPath)) return isReader(fromPath) ? null : "book-open";
  // A reader in its own window has no shelf behind it to shrink back into.
  if (isReader(fromPath)) return standalone ? null : "book-close";
  return navigationType === "POP" ? "pop" : "push";
}

/** The touch push/pop: how far the incoming page travels. A short slide keeps the page it came from legible under it, as UIKit does. */
const TOUCH_TRAVEL = "28%";
/** The desktop push/pop without view transitions: the incoming page's half of the view-transition keyframes. */
const DESKTOP_TRAVEL = "14%";

export function routeKeyframes(direction: "push" | "pop", { touch = true }: { touch?: boolean } = {}): Keyframe[] {
  const travel = touch ? TOUCH_TRAVEL : DESKTOP_TRAVEL;
  const from = direction === "push" ? travel : `-${travel}`;
  return [
    { transform: `translateX(${from})`, opacity: 0 },
    { transform: "translateX(0)", opacity: 1 },
  ];
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
  updateCallbackDone: Promise<void>;
  skipTransition(): void;
}

type TransitionDocument = Document & {
  startViewTransition?: (update: () => Promise<void> | void) => ViewTransitionLike;
};

let active: ViewTransitionLike | null = null;

let committed: (() => void) | null = null;

/**
 * Resolves when the router has committed the next location (`App` reports it
 * from a layout effect), or after 400ms so a route that never reports in
 * cannot hold the page frozen. The router renders its location change as a
 * React transition, which `flushSync` does not flush, so a view transition's
 * update waits on this rather than assuming the new page is already there.
 */
export function waitForRouteCommit(): Promise<void> {
  return new Promise<void>((resolve) => {
    committed = resolve;
    window.setTimeout(resolve, 400);
  });
}

/** Called from `App` when a location change has committed. */
export function routeCommitted(): void {
  committed?.();
  committed = null;
}

/** Whether this webview can play a page change as a view transition right now. */
export function viewTransitionsAvailable(): boolean {
  const doc = document as TransitionDocument;
  // A hidden document aborts every transition.
  return typeof doc.startViewTransition === "function" && !doc.hidden;
}

/** Whether a page change is being played right now (the new page's own entrance should stand down). */
export function routeTransitionRunning(): boolean {
  return active !== null;
}

/**
 * Run `update` — the state change or navigation that swaps the page — as the
 * `kind` transition. Returns whether a view transition is carrying it; when it
 * is not, `update` has already run.
 *
 * A second call while one is running skips the first to its end and starts
 * from there: a quick double click lands on the second page without queueing.
 */
export function runRouteTransition(
  kind: RouteMotion,
  update: () => Promise<void> | void,
  { onFinish }: { onFinish?: () => void } = {},
): boolean {
  const doc = document as TransitionDocument;
  if (!viewTransitionsAvailable() || !doc.startViewTransition) {
    void update();
    onFinish?.();
    return false;
  }
  active?.skipTransition();
  const root = doc.documentElement;
  root.dataset.routeMotion = prefersReducedMotion() ? "reduced" : kind;
  const transition = doc.startViewTransition(update);
  active = transition;
  // A skipped transition rejects all three; the update has happened regardless.
  transition.ready.catch(() => {});
  transition.updateCallbackDone.catch(() => {});
  transition.finished.catch(() => {}).finally(() => {
    if (active !== transition) return;
    active = null;
    delete root.dataset.routeMotion;
    onFinish?.();
  });
  return true;
}

/** Change the shown route motion mid-update, e.g. a `book-close` that found no cover to land on. */
export function setRouteMotion(kind: RouteMotion): void {
  if (active) document.documentElement.dataset.routeMotion = prefersReducedMotion() ? "reduced" : kind;
}
