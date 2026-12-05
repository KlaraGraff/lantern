import type { ReadingMode } from "../../components/ReaderSettings";

/**
 * A phone reads in continuous scroll by default; a computer or a tablet turns
 * pages (maple, 2026-12-05, direction 2 of the reading-mode study). Phone vs
 * tablet is `isPhoneFormFactor()` in `services/platform.ts`.
 */
export function defaultReadingModeFor(isPhone: boolean): ReadingMode {
  return isPhone ? "scrolling" : "paginated";
}

/** A local marker: this device has already had its reading-mode default settled. */
export const READING_MODE_DEFAULT_MARKER = "reading_mode_default_v1";

/**
 * The rows to write once on this device so that changing the phone default
 * does not change the reader under someone already reading. An install that
 * has finished onboarding and never picked a mode has been reading paginated,
 * the old default, so it gets that written down; a fresh install gets nothing
 * and falls through to `defaultReadingModeFor`. `null` when there is nothing
 * to do. `reading_mode` is a per-device setting (never synced), so this only
 * ever speaks for the device it runs on.
 */
export function readingModeDefaultRows(
  settings: Record<string, string | undefined>,
): Record<string, string> | null {
  if (settings[READING_MODE_DEFAULT_MARKER]) return null;
  const existingReader = settings.onboarding_state === "done";
  const picked = settings.reading_mode === "paginated" || settings.reading_mode === "scrolling";
  return existingReader && !picked
    ? { reading_mode: "paginated", [READING_MODE_DEFAULT_MARKER]: "1" }
    : { [READING_MODE_DEFAULT_MARKER]: "1" };
}
