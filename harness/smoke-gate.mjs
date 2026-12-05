// Unlike report.ok (errors.length === 0), handled backend errors and warnings
// remain diagnostic. A caught render still broke UI and must fail the build.
const FAILING_KINDS = new Set([
  "error", "unhandledrejection", "click-threw", "resource", "render-boundary", "label-clipped", "hint-overflow", "low-contrast", "contrast-setup", "off-center", "centering-setup",
]);

export function gate(report) {
  const failures = report.errors.filter((error) => FAILING_KINDS.has(error.kind) || error.fatal);
  if (report.mode === "reader-visible" && !report.readerRendered) {
    failures.push({ kind: "reader-not-rendered", message: "Foreground EPUB has no verified visible body layout", fatal: false });
  }
  const warnings = report.errors.filter((error) => !failures.includes(error));
  return { failures, warnings };
}

/**
 * Backend commands the app may issue in its first 3 seconds, counted on the
 * production harness build with the default fixture library (diagnostic logging
 * excluded). Pinned at what startup issues today (2026-12-02: 29; 2026-12-03: 20,
 * after concurrent settings reads were shared and the dashboard stopped reading
 * twice on mount); it may only go down. Lowering it is the point of the startup work in
 * docs/reviews/archive/performance-architecture-review-2026-12-02.md — when a change
 * removes calls, lower this number in the same change.
 */
export const STARTUP_CALL_BUDGET = 20;
export const STARTUP_WINDOW_MS = 3000;
const NOT_STARTUP_WORK = new Set(["log_webview_warning"]);

/** `calls` are harness invoke records ({ command, at }) since navigation. */
export function startupGate(calls, budget = STARTUP_CALL_BUDGET) {
  const counted = calls.filter((call) => !NOT_STARTUP_WORK.has(call.command));
  const tally = {};
  for (const call of counted) tally[call.command] = (tally[call.command] ?? 0) + 1;
  return { count: counted.length, budget, ok: counted.length <= budget, tally };
}
