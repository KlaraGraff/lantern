/**
 * Global fault collectors. Installed by `harness/entry.ts` before `main.tsx`
 * runs, which is the whole reason the entry is injected ahead of it: an error
 * thrown at module top-level or during the first render happens before any
 * listener the sweep could add later.
 *
 * Fault sources:
 *  - `error` events (capture phase, so nothing can stop them first). React 19
 *    routes uncaught render errors through `reportError()`, which lands here —
 *    render errors that escape the app's error boundaries land here.
 *  - `unhandledrejection`.
 *  - `console.error` / `console.warn` wrappers.
 *  - resource load failures (a 404 on a chunk or a font), which arrive as
 *    `error` events with a non-window target.
 *  - ErrorBoundary's structured diagnostic IPC, observed by the mocked backend.
 *
 * `addEventListener` rather than assigning `window.onerror`, because the app's
 * own `installReaderDiagnostics()` installs handlers too and last-writer-wins
 * would silently disable one of us.
 */

export type FaultKind =
  | "error"
  | "unhandledrejection"
  | "console.error"
  | "console.warn"
  | "render-boundary"
  | "resource";

export interface Fault {
  kind: FaultKind;
  message: string;
  stack: string | null;
  /** Filled in by the sweep: the route that was on screen. */
  route: string | null;
  /** Filled in by the sweep: a description of the element acted on. */
  action: string | null;
  /**
   * Commands that were answered by the shape-guessed default stub while this
   * fault happened. Non-empty means "suspect the harness before the app" — a
   * `{}` where the real backend returns a populated struct is a harness gap,
   * not a bug in the component that dereferenced it.
   */
  stubsInFlight: string[];
  at: number;
}

const faults: Fault[] = [];
let installed = false;
let hiddenTabResizeNoise = 0;

/**
 * The sweep sets these so a fault can be attributed to what caused it.
 * `probeStubs` is installed by the sweep; collectors stay dependency-free.
 */
export const context: {
  route: string | null;
  action: string | null;
  probeStubs: (() => string[]) | null;
} = {
  route: null,
  action: null,
  probeStubs: null,
};

/**
 * Noise the harness produces itself, or that is a known consequence of running
 * without a Rust backend. Kept deliberately short and specific — a broad filter
 * here would hide the bugs this exists to find.
 */
const IGNORED = [
  /^\[harness\]/,
  // React's own dev-mode notices about the harness router/StrictMode, not app bugs.
  /Download the React DevTools/i,
];

function isIgnored(message: string): boolean {
  return IGNORED.some((pattern) => pattern.test(message));
}

/**
 * Chrome's "the resize loop did not settle this frame" report — and the one
 * fault that means nothing at all *while the document is hidden*.
 *
 * A hidden document gets no rendering opportunities, so the notifications a
 * `ResizeObserver` queues cannot be delivered on schedule and Chrome says so.
 * That is a statement about the tab being in the background, not about the app:
 * during a full hidden sweep every `ResizeObserver` callback in the app fires
 * exactly zero times, so no app code has run that could be looping. It arrives
 * in bursts of hundreds when a dev-server module load stretches a frame, which
 * is enough noise to bury a real fault underneath it.
 *
 * Deliberately conditioned on `document.hidden` rather than dropped outright.
 * In a visible window the same message means what it says — a layout that
 * re-triggers its own observer — and that is a bug this harness should report,
 * so there it stays a fault.
 *
 * Chromium-only wording, incidentally: WebKit never emits it, so it cannot
 * reach a macOS build at all. Windows (WebView2) is Chromium and could.
 */
const RESIZE_LOOP = /^ResizeObserver loop/;

function isHiddenTabResizeNoise(message: string): boolean {
  return RESIZE_LOOP.test(message) && document.hidden;
}

function stringify(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function stackOf(value: unknown): string | null {
  if (value instanceof Error && value.stack) return value.stack;
  return null;
}

export function record(kind: FaultKind, message: string, stack: string | null): void {
  if (isIgnored(message)) return;
  if (isHiddenTabResizeNoise(message)) {
    // Counted rather than dropped: a report that silently swallows hundreds of
    // events is the same trap in the other direction.
    hiddenTabResizeNoise += 1;
    return;
  }
  faults.push({
    kind,
    message: message.length > 2000 ? `${message.slice(0, 2000)}…` : message,
    stack,
    route: context.route,
    action: context.action,
    stubsInFlight: context.probeStubs ? context.probeStubs() : [],
    at: Date.now(),
  });
}

export function getFaults(): Fault[] {
  return faults;
}

export function faultCount(): number {
  return faults.length;
}

/** The same diagnostic contract used by app, page, region and silent boundaries. */
export function collectBoundaryDiagnostic(command: string, args: Record<string, unknown>): void {
  if (command !== "log_webview_warning" || args.scope !== "reader.diag") return;
  // One call can carry a batch of diagnostic lines (`readerDiagnostics.ts`), so look at each line.
  if (typeof args.message !== "string" || !/^ui\.boundary\.(app|page|region|silent) \| /m.test(args.message)) return;
  record("render-boundary", args.message, null);
}

/** How many hidden-tab resize reports were set aside, for the report's notes. */
export function hiddenTabResizeNoiseCount(): number {
  return hiddenTabResizeNoise;
}

export function installCollectors(): void {
  if (installed) return;
  installed = true;

  window.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (target && target !== window && (target as HTMLElement).tagName) {
        const element = target as HTMLElement & { src?: string; href?: string };
        record(
          "resource",
          `failed to load ${element.tagName.toLowerCase()}: ${element.src ?? element.href ?? "?"}`,
          null,
        );
        return;
      }
      record(
        "error",
        event.message || stringify(event.error),
        stackOf(event.error) ?? `${event.filename ?? "?"}:${event.lineno}:${event.colno}`,
      );
    },
    true,
  );

  window.addEventListener("unhandledrejection", (event) => {
    record("unhandledrejection", stringify(event.reason), stackOf(event.reason));
  });

  for (const level of ["error", "warn"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const message = args.map(stringify).join(" ");
      const stack = args.map(stackOf).find(Boolean) ?? null;
      record(`console.${level}` as FaultKind, message, stack);
      original(...args);
    };
  }
}
