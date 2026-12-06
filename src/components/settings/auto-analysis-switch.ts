import { invoke } from "@tauri-apps/api/core";
import { notifySettingsChanged, type SettingsChangedValues } from "../settings-events.ts";
import { notifyReadingAssistanceSettingsChanged } from "../reading-assistance-events.ts";
import { BOOK_SUMMARY_JOB_ID, LEGACY_SUMMARIES_AUTO_KEY } from "./book-summary-auto.ts";

export { BOOK_SUMMARY_JOB_ID, bookSummaryAutoEnabled } from "./book-summary-auto.ts";

/**
 * The one way to flip an automatic-analysis job's switch.
 *
 * The switch is written by `set_auto_analysis_enabled`, not through
 * `useSettings`, so nothing told the screens holding a settings snapshot that
 * it had moved. Settings › 阅读 › 阅读辅助 showed the click, and the next
 * unrelated save on the same page handed it the old snapshot back: the switch
 * jumped to 「开」 while the job stayed off (second-batch audit, H0).
 *
 * After the write this broadcasts the same keys the backend wrote, so every
 * `useSettings` folds them in, and tells an open reader through the
 * reading-assistance event as before. Every caller goes through here; a
 * caller with its own `invoke` is how the snapshot fell behind.
 */
export async function setAutoAnalysisJobEnabled<T = unknown>(jobId: string, enabled: boolean): Promise<T> {
  const view = await invoke<T>("set_auto_analysis_enabled", { jobId, enabled });
  const values = autoAnalysisSwitchChange(jobId, enabled);
  await Promise.all([
    notifySettingsChanged(values).catch(() => {}),
    notifyReadingAssistanceSettingsChanged([enabledKey(jobId)]).catch(() => {}),
  ]);
  return view;
}

function enabledKey(jobId: string): string {
  return `auto_analysis_enabled_${jobId}`;
}

/**
 * What `set_enabled_inner` (`commands/auto_analysis.rs`) leaves in the
 * settings table: the switch itself, and on the way on, the recommendation
 * dismissal cleared and the 「ever enabled」 mark set.
 */
export function autoAnalysisSwitchChange(jobId: string, enabled: boolean): SettingsChangedValues {
  // Writing the summaries job's own switch removes the setting it replaced.
  const legacy: SettingsChangedValues = jobId === BOOK_SUMMARY_JOB_ID ? { [LEGACY_SUMMARIES_AUTO_KEY]: null } : {};
  if (!enabled) return { ...legacy, [enabledKey(jobId)]: "false" };
  return {
    ...legacy,
    [enabledKey(jobId)]: "true",
    [`auto_analysis_recommend_dismissed_${jobId}`]: null,
    [`auto_analysis_ever_enabled_${jobId}`]: "true",
  };
}

/**
 * Every job's switch at once: the checklist's 「全部关闭」, and the end of
 * first-run setup turning the whole list on for a new reader. `jobIds` is the
 * list the backend just switched (the console it returns), so every screen
 * holding a settings snapshot hears of each one.
 */
export async function setAllAutoAnalysisJobsEnabled<T extends { jobs: { id: string }[] }>(enabled: boolean): Promise<T> {
  const console_ = await invoke<T>("set_all_auto_analysis_enabled", { enabled });
  const ids = console_.jobs.map((job) => job.id);
  const values = Object.assign({}, ...ids.map((id) => autoAnalysisSwitchChange(id, enabled))) as SettingsChangedValues;
  await Promise.all([
    notifySettingsChanged(values).catch(() => {}),
    notifyReadingAssistanceSettingsChanged(ids.map(enabledKey)).catch(() => {}),
  ]);
  return console_;
}
