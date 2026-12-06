import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Activity, Trash2 } from "../icons.ts";
import Button from "../ui/Button";
import ComboField from "../ui/ComboField";
import DisclosureSummary from "../ui/Disclosure";
import Segmented from "../ui/Segmented";
import Slider from "../ui/Slider";
import Spinner from "../ui/Spinner";
import Toggle from "../ui/Toggle";
import {
  BUILT_IN_EFFORTS,
  formatHintDate,
  profileHealth,
  useCountdown,
  type AiConnectionTestResult,
  type AiEffortHints,
  type AiProfile,
} from "./ai-profile";

interface AiModelDetailProps {
  profile: AiProfile;
  /** Whether the service it comes from can authenticate on this device. */
  connected: boolean;
  learnedEfforts: AiEffortHints;
  testResult?: AiConnectionTestResult;
  healthStale: boolean;
  hasFallback: boolean;
  testing: boolean;
  busy: boolean;
  onChange: (patch: Partial<AiProfile>) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onTest: () => void;
  onDelete: () => void;
  onForgetEffortOptions: () => void;
}

/**
 * What one model in 我的模型 opens to: how it is doing, how hard it thinks,
 * a test and a delete. The address and key belong to its service and are set
 * there, once for every model it serves.
 */
export default function AiModelDetail({
  profile,
  connected,
  learnedEfforts,
  testResult,
  healthStale,
  hasFallback,
  testing,
  busy,
  onChange,
  onToggleEnabled,
  onTest,
  onDelete,
  onForgetEffortOptions,
}: AiModelDetailProps) {
  const { t } = useTranslation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remaining = useCountdown(profile.cooldown_until);
  const health = profileHealth(profile, connected, null, testing, testResult, healthStale, remaining, hasFallback, t);
  const latency = healthStale ? null : (testResult?.total_ms ?? profile.last_latency_ms);
  const effortGroups = useMemo(() => {
    const learned = learnedEfforts.options;
    return [
      ...(learned.length > 0 ? [{ label: t("settings.ai.reasoningEffortGroupReported"), options: learned }] : []),
      {
        label: t("settings.ai.reasoningEffortGroupBuiltIn"),
        options: BUILT_IN_EFFORTS.filter((level) => !learned.includes(level)),
        descriptions: Object.fromEntries(
          BUILT_IN_EFFORTS.map((level) => [level, t(`settings.ai.reasoningEffortDesc.${level}`)]),
        ),
      },
    ];
  }, [learnedEfforts.options, t]);

  return (
    <div className="flex flex-col gap-3" data-ai-model-detail={profile.id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex rounded-sm px-1.5 py-0.5 text-micro font-medium ${health.className}`}>
          {health.label}
          {latency != null && ` · ${latency} ms`}
        </span>
        <span className="min-w-0 truncate text-caption text-text-muted">{profile.model}</span>
      </div>

      <div>
        <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.ai.reasoningEffort")}</span>
        <ComboField
          label={t("settings.ai.reasoningEffort")}
          value={profile.reasoning_effort ?? ""}
          disabled={busy}
          maxLength={32}
          placeholder={t("settings.ai.reasoningEffortDefault")}
          emptyLabel={t("settings.ai.reasoningEffortDefaultOption")}
          emptyDescription={t("settings.ai.reasoningEffortDesc.default")}
          groups={effortGroups}
          onChange={(value) => onChange({ reasoning_effort: value.trim() || null })}
        />
        <div className="mt-2 flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <span className="min-w-0 text-caption text-text-secondary">{t("settings.ai.reasoningEffortScope")}</span>
          <Segmented
            label={t("settings.ai.reasoningEffortScope")}
            value={profile.reasoning_effort_all_features ? "all" : "chat"}
            onChange={(value) => onChange({ reasoning_effort_all_features: value === "all" })}
            options={[
              { value: "chat", label: t("settings.ai.reasoningEffortScopeChat") },
              { value: "all", label: t("settings.ai.reasoningEffortScopeAll") },
            ]}
          />
        </div>
        {learnedEfforts.options.length > 0 && (
          <span className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-caption leading-4 text-text-muted">
            {t("settings.ai.reasoningEffortSource", {
              count: learnedEfforts.options.length,
              model: profile.model,
              date: formatHintDate(learnedEfforts.updated_at),
            })}
            <button type="button" className="cursor-pointer text-accent-text hover:underline" onClick={onForgetEffortOptions}>
              {t("settings.ai.reasoningEffortForget")}
            </button>
          </span>
        )}
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-caption font-medium text-text-primary">{t("settings.models.modelEnabled")}</span>
          <span className="block text-caption text-text-muted">{t("settings.models.modelEnabledHint")}</span>
        </span>
        <Toggle
          checked={profile.enabled}
          disabled={busy}
          label={t("settings.models.modelEnabled")}
          onChange={onToggleEnabled}
        />
      </div>

      <details className="group">
        <DisclosureSummary className="text-caption text-text-secondary hover:text-text-primary">
          {t("settings.models.moreModelSettings")}
        </DisclosureSummary>
        <div className="mt-2">
          <Slider
            label={t("settings.ai.temperature")}
            min={0}
            max={200}
            value={Math.round(profile.temperature * 100)}
            onChange={(value) => onChange({ temperature: value / 100 })}
            displayValue={profile.temperature.toFixed(1)}
            hint={t("settings.ai.temperatureHint")}
          />
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy || testing} onClick={onTest}>
          {testing ? <Spinner size="sm" fallback={<Activity size={14} />} /> : <Activity size={14} />}
          {testing ? t("settings.ai.testingConnection") : t("settings.ai.testConnection")}
        </Button>
        <span className="flex-1" />
        {confirmDelete ? (
          <>
            <span className="text-caption text-danger-text">{t("settings.models.deleteModelConfirm")}</span>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={onDelete}>{t("common.delete")}</Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={14} />
            {t("settings.models.deleteModel")}
          </Button>
        )}
      </div>
    </div>
  );
}
