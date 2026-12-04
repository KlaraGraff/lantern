import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink } from "lucide-react";
import Toggle from "../ui/Toggle";
import Stepper from "../ui/Stepper";
import Button from "../ui/Button";
import DetailedHint from "../ui/DetailedHint";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";
import { presetFor } from "./aiPresets";
import { notifyReadingAssistanceSettingsChanged } from "../reading-assistance-events";
import {
  compactTokens,
  consoleWindowStart,
  groupJobsByFamily,
  needsUnit,
  tokenScaleFor,
  type AutoAnalysisConsoleData,
  type AutoAnalysisJobView,
} from "./auto-analysis";

/**
 * The one place a system-initiated AI call can be authorised or refused.
 * See docs/impls/auto-analysis-console-mockup.html.
 *
 * Three things carry this screen, and none of them is the switch:
 *
 * - **The headline ratio.** Not a currency figure — cache hits, off-peak
 *   pricing and tiered first-input rates are things only the provider can
 *   compute, and a quietly wrong number about someone's bill is worse than
 *   no number. Token counts are exact because the provider returned them,
 *   and comparing them to the reader's own manual spend answers what they
 *   were really asking: is this costing me anything.
 * - **What leaves this device, on every row.** These calls happen without
 *   anyone pressing anything, so what they send is stated on the row itself,
 *   one click away under 「详细说明」 (12-03: out of the one-line summary),
 *   not buried in a privacy page.
 * - **What switching off leaves behind**, in the same detail. Turning a job
 *   off removes the automatic trigger, never the feature.
 */
export default function AutoAnalysisSettings() {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<AutoAnalysisConsoleData | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { settings, save } = useSettings();
  const [limitError, setLimitError] = useState(false);
  const [draftLimit, setDraftLimit] = useState("20");
  const saveLimit = (raw: string) => {
    const parsed = Number(raw);
    const next = String(Number.isFinite(parsed) ? Math.max(5, Math.min(100, Math.trunc(parsed))) : 20);
    setDraftLimit(next);
    setLimitError(false);
    if (next !== (settings.ai_cloud_concurrency || "20")) {
      void save("ai_cloud_concurrency", next).catch(() => setLimitError(true));
    }
  };
  useEffect(() => {
    setDraftLimit(settings.ai_cloud_concurrency || "20");
  }, [settings.ai_cloud_concurrency]);
  const scale = tokenScaleFor(i18n.language);

  const load = useCallback(async () => {
    const console_ = await invoke<AutoAnalysisConsoleData>("auto_analysis_console", {
      sinceMs: consoleWindowStart(Date.now()),
    });
    setData(console_);
  }, []);

  useEffect(() => {
    let cancelled = false;
    invoke<AutoAnalysisConsoleData>("auto_analysis_console", {
      sinceMs: consoleWindowStart(Date.now()),
    })
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const setEnabled = async (jobId: string, enabled: boolean) => {
    setBusy(jobId);
    try {
      await invoke("set_auto_analysis_enabled", { jobId, enabled });
      // A reader-facing job (pregloss) is switched from here as well as from
      // Reading settings; an open reader learns of either through this event.
      void notifyReadingAssistanceSettingsChanged([`auto_analysis_enabled_${jobId}`]).catch(() => {});
    } catch (error) {
      console.error("Failed to change an automatic analysis switch:", error);
    } finally {
      // Re-read either way: after a failure the stored value is unchanged, so
      // the row has to fall back to it rather than keep showing the click.
      await load().catch(() => {});
      setBusy(null);
    }
  };

  const turnEverythingOff = async () => {
    if (!data) return;
    setBusy("*");
    try {
      for (const job of data.jobs) {
        if (!job.enabled) continue;
        try {
          await invoke("set_auto_analysis_enabled", { jobId: job.id, enabled: false });
          void notifyReadingAssistanceSettingsChanged([`auto_analysis_enabled_${job.id}`]).catch(() => {});
        } catch (error) {
          // One job failing must not leave the rest of the switches on.
          console.error("Failed to switch off an automatic analysis job:", error);
        }
      }
    } finally {
      await load().catch(() => {});
      setBusy(null);
    }
  };

  // Loading renders nothing rather than a skeleton. This is a settings pane
  // the reader navigated to on purpose; a flash of grey bars where the
  // numbers will be is worse than a beat of nothing.
  if (!data) return null;

  const anyEnabled = data.jobs.some((job) => job.enabled);
  const tokenLabel = (tokens: number) =>
    needsUnit(tokens, scale)
      ? t(`settings.autoAnalysis.tokens.${scale}`, { amount: compactTokens(tokens, scale) })
      : t("settings.autoAnalysis.tokens.plain", { amount: compactTokens(tokens, scale) });
  const billingLinks = data.providers
    .map((provider) => ({ provider, url: presetFor(provider)?.usagePage ?? null }))
    .filter((entry): entry is { provider: string; url: string } => entry.url !== null);

  const concurrency = Number(settings.ai_cloud_concurrency || 20);
  return (
    <div className="flex flex-col">
      <SettingsGroup
        footnote={(
          <DetailedHint
            detail={t("settings.autoAnalysis.cloudConcurrency.description", {
              index: Math.min(Math.floor((concurrency * 95) / 100), concurrency - 3),
            })}
          />
        )}
      >
        <SettingsRow
          title={t("settings.autoAnalysis.cloudConcurrency.title")}
          hint={t("settings.autoAnalysis.cloudConcurrency.short")}
          control={(
            <Stepper
              label={t("settings.autoAnalysis.cloudConcurrency.title")}
              min={5}
              max={100}
              value={Math.max(5, Math.min(100, Math.trunc(Number(draftLimit)) || 20))}
              onChange={(next) => setDraftLimit(String(next))}
              onBlur={() => saveLimit(draftLimit)}
              onStep={(next) => saveLimit(String(next))}
            />
          )}
        >
          {limitError && <p role="alert" className="settings-row-extra pb-2 text-caption text-danger-text">{t("settings.autoAnalysis.cloudConcurrency.error")}</p>}
        </SettingsRow>
      </SettingsGroup>

      {/* The ratio leads when there is one. With no manual spend to compare
          against it is not "0%" — it is a question that has no answer yet, so
          the total stands alone instead. A state line, so a tinted strip (S4). */}
      <SettingsNotice
        className="mt-4"
        action={anyEnabled ? (
          <Button variant="secondary" size="sm" onClick={turnEverythingOff} disabled={busy !== null}>
            {t("settings.autoAnalysis.turnAllOff")}
          </Button>
        ) : undefined}
      >
        {data.ratioPercent !== null
          ? t("settings.autoAnalysis.spend.summary", { tokens: tokenLabel(data.autoTokens), percent: data.ratioPercent })
          : t("settings.autoAnalysis.spend.total", { tokens: tokenLabel(data.autoTokens) })}
      </SettingsNotice>
      <p className="settings-footnote">{t("settings.autoAnalysis.lede")}</p>

      {groupJobsByFamily(data.jobs).map(([family, jobs]) => (
        <SettingsGroup
          key={family}
          label={t(`settings.autoAnalysis.family.${family}`, {
            defaultValue: t("settings.autoAnalysis.family.other"),
          })}
        >
          {jobs.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              busy={busy !== null}
              tokenLabel={tokenLabel}
              onToggle={(enabled) => setEnabled(job.id, enabled)}
            />
          ))}
        </SettingsGroup>
      ))}

      <div className="settings-footnote mt-4 flex flex-col gap-1">
        <p>
          {t("settings.autoAnalysis.footer.noMoney")}
          {billingLinks.map((entry) => (
            <button
              key={entry.provider}
              type="button"
              onClick={() => openUrl(entry.url).catch(() => {})}
              className="ml-1.5 inline-flex items-center gap-0.5 hover:underline cursor-pointer"
            >
              {t("settings.autoAnalysis.footer.usagePage", {
                provider: t(presetFor(entry.provider)?.nameKey ?? "", {
                  defaultValue: entry.provider,
                }),
              })}
              <ExternalLink size={10} className="shrink-0" />
            </button>
          ))}
        </p>
        <p>{t("settings.autoAnalysis.footer.silentFailure")}</p>
      </div>
    </div>
  );
}

/**
 * One job: its name, when it runs and what it cost on the first layer, one
 * sentence of what it does under that. What it sends and what switching it off
 * leaves behind sit behind 「详细说明」 — still stated, never removed, but no
 * longer five lines on every row (maple 12-03).
 */
function JobRow({
  job,
  busy,
  tokenLabel,
  onToggle,
}: {
  job: AutoAnalysisJobView;
  busy: boolean;
  tokenLabel: (tokens: number) => string;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const title = t(`settings.autoAnalysis.job.${job.id}.title`);
  const when = t(`settings.autoAnalysis.trigger.${job.trigger}`, {
    defaultValue: t("settings.autoAnalysis.trigger.unknown"),
  });
  const usage = job.autoCalls > 0
    ? t("settings.autoAnalysis.ranTimes", { times: job.autoCalls, tokens: tokenLabel(job.autoTokens) })
    : t("settings.autoAnalysis.neverRan");
  return (
    <SettingsRow
      title={title}
      hint={`${when} · ${usage}`}
      control={<Toggle checked={job.enabled} disabled={busy} onChange={onToggle} label={title} />}
    >
      <div className="settings-row-extra pb-2">
        <p className="text-caption leading-[1.55] text-text-secondary">{t(`settings.autoAnalysis.job.${job.id}.short`)}</p>
        <DetailedHint
          className="mt-0.5"
          detail={[
            t(`settings.autoAnalysis.job.${job.id}.what`),
            t(`settings.autoAnalysis.job.${job.id}.sends`),
            t(`settings.autoAnalysis.job.${job.id}.offButManual`),
          ].join("\n")}
        />
      </div>
    </SettingsRow>
  );
}
