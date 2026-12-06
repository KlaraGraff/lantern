/**
 * Pure decision logic for the first-launch onboarding card, kept free of
 * React and Tauri so it can run under the plain `node:test` runner the rest
 * of this repo's unit tests use (see tests/onboarding-state.test.ts) — there
 * is no component-rendering harness here, so anything that needs a unit test
 * has to be extractable like this.
 */

import type { BookSource } from "../book-sources";

/** A single settings key, `"done"` once the card has been completed or
 * skipped in full. Any other value (including absent/empty) means "show it."
 * There is no dedicated "unset a setting" command, so replaying onboarding
 * writes back an empty string rather than deleting the key. */
export const ONBOARDING_STATE_KEY = "onboarding_state";
export const ONBOARDING_DONE = "done";

export function shouldShowOnboarding(settings: Record<string, string>): boolean {
  return settings[ONBOARDING_STATE_KEY] !== ONBOARDING_DONE;
}

export type OnboardingStep = 1 | 2 | 3 | 4;

/**
 * Both "Next" and "Skip" move to the same next step — skipping only omits
 * that step's save, it never abandons the whole card. Finishing step 3 either
 * way reaches `"done"`. This is the one transition rule every step's footer
 * button drives, so it is tested once here instead of once per button.
 *
 * Step 4 is the reading-aids card (12-03): every run ends on it, whether the
 * AI step was completed or skipped.
 */
export function afterAdvance(step: OnboardingStep): OnboardingStep | "done" {
  return step >= 4 ? "done" : ((step + 1) as OnboardingStep);
}

/**
 * Which of the three header sentences the card shows, and the number it needs.
 *
 * `onboarding.progress.stepOf` counts four ("Step 1 of 4"); the fourth, the
 * reading-aids card, is named as the last step instead.
 */
export function onboardingProgressLabel(
  step: OnboardingStep,
  phase: "steps" | "review",
): { key: "onboarding.progress.done" }
  | { key: "onboarding.progress.last" }
  | { key: "onboarding.progress.stepOf"; step: number } {
  if (phase === "review") return { key: "onboarding.progress.done" };
  if (step >= 4) return { key: "onboarding.progress.last" };
  return { key: "onboarding.progress.stepOf", step };
}

/** Written once the reader has been told what runs on its own. */
export const AUTO_ANALYSIS_INTRO_KEY = "auto_analysis_intro_shown";

/**
 * Whether the auto-analysis disclosure still needs showing.
 *
 * It is said once and never again. Two surfaces can be the one to say it —
 * the last onboarding step, and the AI settings pane the moment a service
 * first connects there — and both consult this, so whichever happens first
 * retires the other. Someone who skips the AI step never sees it from
 * either place: with no service configured there is no quota to spend, and
 * a disclosure about spending nothing is noise.
 */
export function shouldIntroduceAutoAnalysis(settings: Record<string, string>): boolean {
  return settings[AUTO_ANALYSIS_INTRO_KEY] !== "true";
}

/** `cefr_level` is never seeded by the backend, so its absence in settings
 * reliably means the person has never confirmed an English level — distinct
 * from having chosen one and it happening to still be the default. */
export function isCefrLevelUnset(settings: Record<string, string>): boolean {
  return !settings.cefr_level;
}

export interface AiProfileLike {
  id: string;
  enabled: boolean;
}

export interface AiCredentialLike {
  profile_id: string;
  enabled: boolean;
  state: string;
}

/**
 * `ai_active_profile` on the backend only requires an *enabled profile row*
 * to exist — it does not check that the profile has a working credential. A
 * profile can be enabled with zero credentials, or with only credentials
 * that failed their last test (`state === "invalid"`), and still count as
 * "active" there. For onboarding and the library hint, "configured" has to
 * mean something a person can actually use: at least one enabled, non-invalid
 * credential attached to an enabled profile.
 */
export function isAiConfigured(profiles: AiProfileLike[], credentials: AiCredentialLike[]): boolean {
  const enabledProfileIds = new Set(profiles.filter((profile) => profile.enabled).map((profile) => profile.id));
  return credentials.some(
    (credential) =>
      credential.enabled
      && credential.state !== "invalid"
      && enabledProfileIds.has(credential.profile_id),
  );
}

/** The mockup's two book-source groups, in the mockup's order: free/public
 * sources first, third-party archives second. Grouping by `kind` rather than
 * relying on list order, because a user-added source can land anywhere. */
export function groupBookSources(sources: readonly BookSource[]): {
  library: BookSource[];
  thirdParty: BookSource[];
} {
  return {
    library: sources.filter((source) => source.kind === "library"),
    thirdParty: sources.filter((source) => source.kind === "thirdParty"),
  };
}

/**
 * The five reading aids the reading-aids card switches (Settings → 阅读 →
 * 阅读辅助). Written out rather than imported: this file runs under the plain
 * `node:test` runner, and the modules that own these keys pull in Tauri.
 */
export const READING_AID_SETTING_KEYS = [
  "passive_vocab_enabled",
  "book_open_card_enabled",
  "auto_analysis_enabled_pregloss",
  "auto_analysis_enabled_sentence_gloss",
  "auto_analysis_enabled_weave",
] as const;

export type ReadingAidSettingKey = (typeof READING_AID_SETTING_KEYS)[number];

/** This device has shown the reading-aids card (local only, never synced). */
export const READING_AIDS_OFFERED_STORAGE_KEY = "lantern-reading-aids-offered";

/**
 * What to write when the reading-aids card closes, so the aids the reader left
 * as they were read as chosen from then on, not as never seen (the 12-05 audit,
 * item 6): every switch still unwritten gets the value it showed. All five show
 * on until switched off. A switch moved on the card already wrote its own value;
 * writing what it shows again is the same value, so the two writes cannot
 * disagree whichever lands first.
 */
export function readingAidValuesToKeep(
  settings: Record<string, string>,
  choices: Partial<Record<ReadingAidSettingKey, boolean>>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const key of READING_AID_SETTING_KEYS) {
    if (settings[key] !== undefined) continue;
    values[key] = String(choices[key] ?? true);
  }
  return values;
}

/**
 * Whether someone who finished onboarding before the reading-aids card existed
 * gets it once now (12-03): only if they never wrote any of the five switches.
 * Anyone who touched one has already chosen, and is left alone.
 */
export function shouldOfferReadingAids(settings: Record<string, string>, offeredHere: boolean): boolean {
  if (offeredHere || shouldShowOnboarding(settings)) return false;
  return READING_AID_SETTING_KEYS.every((key) => settings[key] === undefined);
}

/** Written once every automatic AI job has been switched on for a new reader. */
export const AUTO_JOBS_ALL_ON_KEY = "auto_analysis_all_on_at_onboarding";

/**
 * Whether the reading-aids step turns every automatic AI job on first (H3,
 * maple 12-05: new readers start with all of them, 单词回顾整理 included, and
 * switch off what they don't want right there). Only a first run counts: the
 * onboarding key has never been written. Replaying onboarding from Settings
 * writes it back as "", and someone who finished onboarding long ago has
 * "done", so an existing reader's switches are never touched. Done once.
 */
export function shouldTurnAllAutoJobsOn(settings: Record<string, string>): boolean {
  return settings[ONBOARDING_STATE_KEY] === undefined && settings[AUTO_JOBS_ALL_ON_KEY] !== "true";
}
