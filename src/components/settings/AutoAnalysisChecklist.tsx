import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import Toggle from "../ui/Toggle";
import Button from "../ui/Button";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";
import { formatYuan, modelDisplayName } from "./ai-prices";
import { bookCostYuan, bookTokens, groupJobs } from "./auto-analysis-cost";
import { compactTokens, tokenScaleFor, type AutoAnalysisJobView } from "./auto-analysis";

/**
 * 「哪些功能会自动用 AI」: every automatic job in three groups — while
 * reading, for a discussion, built up over time — with what one book costs
 * with the switches as they stand (H3). The same list is the last step of
 * first-run setup and Settings › 自动分析.
 *
 * The sum is at the background model's official price, from the measured
 * book in `auto-analysis-cost.ts`; a model Lantern does not recognise gets
 * the token count instead, and no model at all gets neither.
 */
export default function AutoAnalysisChecklist({
  jobs,
  backgroundModel,
  busy = false,
  disabled = false,
  rowHint,
  rowDetail,
  notice,
  grouped = false,
  onToggle,
  onToggleAll,
}: {
  jobs: AutoAnalysisJobView[];
  /** The model the background jobs use, or `null` while none is chosen. */
  backgroundModel: string | null;
  busy?: boolean;
  /** No AI service yet: the switches show their values but cannot move. */
  disabled?: boolean;
  /** Settings puts each job's usage first on its hint line. */
  rowHint?: (job: AutoAnalysisJobView) => ReactNode;
  /** Settings adds what the job does and sends under each row. */
  rowDetail?: (job: AutoAnalysisJobView) => ReactNode;
  /** The Luna suggestion, when it applies. */
  notice?: ReactNode;
  /** One switch per group instead of one per job (first-run option B). */
  grouped?: boolean;
  onToggle: (jobIds: string[], enabled: boolean) => void;
  onToggleAll: (enabled: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const enabled = jobs.filter((job) => job.enabled).map((job) => job.id);
  const scale = tokenScaleFor(i18n.language);
  const yuan = backgroundModel ? bookCostYuan(backgroundModel, enabled) : null;
  const tokens = bookTokens(enabled);
  const total = tokens.input + tokens.output;
  const summary = enabled.length === 0
    ? t("settings.autoAnalysis.book.none")
    : yuan !== null && backgroundModel
      ? t("settings.autoAnalysis.book.yuan", { yuan: formatYuan(Math.max(yuan, 0.01)), model: modelDisplayName(backgroundModel) })
      : t("settings.autoAnalysis.book.tokens", {
        tokens: t(`settings.autoAnalysis.tokens.${scale}`, { amount: compactTokens(total, scale) }),
      });
  const title = (id: string) => t(`settings.autoAnalysis.job.${id}.title`);

  return (
    <div className="flex flex-col">
      {notice}
      <SettingsNotice
        tone="neutral"
        className={notice ? "mt-3" : undefined}
        action={(
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || disabled}
            onClick={() => onToggleAll(enabled.length === 0)}
          >
            {enabled.length === 0 ? t("settings.autoAnalysis.turnAllOn") : t("settings.autoAnalysis.turnAllOff")}
          </Button>
        )}
      >
        {summary}
      </SettingsNotice>
      <p className="settings-footnote">
        {yuan !== null ? t("settings.autoAnalysis.book.footnotePrice") : t("settings.autoAnalysis.book.footnote")}
      </p>

      {groupJobs(jobs).map(([group, members]) => grouped ? null : (
        <SettingsGroup key={group} label={t(`settings.autoAnalysis.group.${group}`)}>
          {members.map((job) => (
            <SettingsRow
              key={job.id}
              title={title(job.id)}
              hint={rowHint ? rowHint(job) : t(`settings.autoAnalysis.job.${job.id}.short`)}
              className={disabled ? "settings-row-unavailable" : ""}
              control={(
                <Toggle
                  label={title(job.id)}
                  checked={job.enabled}
                  disabled={busy || disabled}
                  onChange={(next) => onToggle([job.id], next)}
                />
              )}
            >
              {rowDetail?.(job)}
            </SettingsRow>
          ))}
        </SettingsGroup>
      ))}

      {grouped && (
        <SettingsGroup>
          {groupJobs(jobs).map(([group, members]) => {
            const label = t(`settings.autoAnalysis.group.${group}`);
            const on = members.some((job) => job.enabled);
            return (
              <SettingsRow
                key={group}
                title={label}
                hint={members.map((job) => title(job.id)).join(t("settings.autoAnalysis.listSeparator"))}
                className={disabled ? "settings-row-unavailable" : ""}
                control={(
                  <Toggle
                    label={label}
                    checked={on}
                    disabled={busy || disabled}
                    onChange={(next) => onToggle(members.map((job) => job.id), next)}
                  />
                )}
              />
            );
          })}
        </SettingsGroup>
      )}
    </div>
  );
}

/**
 * The model the background jobs run on: the `ai_background_profile_id`
 * profile's model, or `null` when none is chosen or it is gone.
 */
export function useBackgroundModel(): string | null {
  const { settings } = useSettings();
  const id = settings.ai_background_profile_id || "";
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => {
    if (!id) {
      setModel(null);
      return;
    }
    let cancelled = false;
    invoke<{ id: string; model: string }[]>("ai_list_profiles")
      .then((profiles) => {
        if (!cancelled) setModel(profiles.find((profile) => profile.id === id)?.model ?? null);
      })
      .catch(() => {
        if (!cancelled) setModel(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return model;
}
