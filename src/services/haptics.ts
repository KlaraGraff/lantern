import { invoke } from "@tauri-apps/api/core";
import { platform } from "./platform.ts";
import { listenForSettingsChanged } from "../components/settings-events.ts";

/**
 * Taptic feedback, driven by markup rather than by calls.
 *
 * An element opts in with `data-haptic="light" | "medium" | "select"`; one
 * document-level listener fires the matching feedback when it is clicked. Pages
 * never import this module — they only carry the attribute, which is inert
 * where nothing is listening (desktop, a browser, a build without the plugin).
 *
 * Click rather than pointerdown: a touch that turns into a scroll never becomes
 * a click, so a swipe across a row of buttons does not buzz.
 */

export type HapticKind = "light" | "medium" | "select";

/** The settings key behind 通用 → 触感反馈. Unset means on. */
export const HAPTIC_FEEDBACK_SETTING_KEY = "haptic_feedback";

export function hapticsEnabledFrom(value: string | null | undefined): boolean {
  return value !== "false";
}

/** The plugin command (and its arguments) a kind maps to; null for anything unknown. */
export function hapticCommand(kind: string | null | undefined): { cmd: string; args?: Record<string, unknown> } | null {
  switch (kind) {
    case "light":
      return { cmd: "plugin:haptics|impact_feedback", args: { style: "light" } };
    case "medium":
      return { cmd: "plugin:haptics|impact_feedback", args: { style: "medium" } };
    case "select":
      return { cmd: "plugin:haptics|selection_feedback" };
    default:
      return null;
  }
}

/** The opted-in element a click landed on, unless it is disabled. */
function hapticTarget(event: Event): HTMLElement | null {
  const start = event.target instanceof Element ? event.target : null;
  const el = start?.closest<HTMLElement>("[data-haptic]") ?? null;
  if (!el) return null;
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return null;
  return el;
}

let installed = false;

/** Call once at startup. A no-op where the platform has no Taptic engine. */
export function installHaptics(): void {
  if (installed || !platform.hasHaptics || typeof document === "undefined") return;
  installed = true;

  let enabled = true;
  invoke<Record<string, string>>("get_all_settings")
    .then((settings) => {
      enabled = hapticsEnabledFrom(settings[HAPTIC_FEEDBACK_SETTING_KEY]);
    })
    .catch(() => {});
  listenForSettingsChanged((values) => {
    if (HAPTIC_FEEDBACK_SETTING_KEY in values) {
      enabled = hapticsEnabledFrom(values[HAPTIC_FEEDBACK_SETTING_KEY]);
    }
  }).catch(() => {});

  document.addEventListener(
    "click",
    (event) => {
      if (!enabled) return;
      const command = hapticCommand(hapticTarget(event)?.dataset.haptic);
      // Feedback is garnish: a failed call must never surface or block the tap.
      if (command) invoke(command.cmd, command.args).catch(() => {});
    },
    { capture: true, passive: true },
  );
}
