import { invoke } from "@tauri-apps/api/core";
import { notifySettingsChanged, type SettingsChangedValues } from "../settings-events.ts";
import { notifyReadingAssistanceSettingsChanged } from "../reading-assistance-events.ts";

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
  if (!enabled) return { [enabledKey(jobId)]: "false" };
  return {
    [enabledKey(jobId)]: "true",
    [`auto_analysis_recommend_dismissed_${jobId}`]: null,
    [`auto_analysis_ever_enabled_${jobId}`]: "true",
  };
}
