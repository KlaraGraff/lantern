import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink } from "../icons.ts";
import Stepper from "../ui/Stepper";
import DetailedHint from "../ui/DetailedHint";
import SettingsRow, { SettingsGroup } from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";
import { presetFor } from "./aiPresets";
import { setAllAutoAnalysisJobsEnabled, setAutoAnalysisJobEnabled } from "./auto-analysis-switch";
import AutoAnalysisChecklist from "./AutoAnalysisChecklist";
import { useBackgroundModel } from "../../hooks/useBackgroundModel";
import BackgroundLunaNotice from "./BackgroundLunaNotice";
import BackgroundStartCard from "./BackgroundStartCard";
import { openSettings } from "../settings-open";
import {
  compactTokens,
  consoleWindowStart,
  needsUnit,
  tokenScaleFor,
  type AutoAnalysisConsoleData,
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
  const backgroundModel = useBackgroundModel();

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

  const setEnabled = async (jobIds: string[], enabled: boolean) => {
    setBusy(jobIds.join(","));
    try {
      for (const jobId of jobIds) {
        // One job failing must not leave the rest where they were.
        await setAutoAnalysisJobEnabled(jobId, enabled).catch((error) => {
          console.error("Failed to change an automatic analysis switch:", error);
        });
      }
    } finally {
      // Re-read either way: after a failure the stored value is unchanged, so
      // the row has to fall back to it rather than keep showing the click.
      await load().catch(() => {});
      setBusy(null);
    }
  };

  const setAll = async (enabled: boolean) => {
    setBusy("*");
    try {
      await setAllAutoAnalysisJobsEnabled(enabled);
    } catch (error) {
      console.error("Failed to switch every automatic analysis job:", error);
    } finally {
      await load().catch(() => {});
      setBusy(null);
    }
  };

  // Loading renders nothing rather than a skeleton. This is a settings pane
  // the reader navigated to on purpose; a flash of grey bars where the
  // numbers will be is worse than a beat of nothing.
  if (!data) return null;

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

      <BackgroundStartCard />

      <AutoAnalysisChecklist
        jobs={data.jobs}
        backgroundModel={backgroundModel}
        busy={busy !== null}
        notice={<BackgroundLunaNotice onAddLuna={() => openSettings({ section: "services", view: "models" })} />}
        rowHint={(job) => {
          const when = t(`settings.autoAnalysis.trigger.${job.trigger}`, { defaultValue: t("settings.autoAnalysis.trigger.unknown") });
          const usage = job.autoCalls > 0
            ? t("settings.autoAnalysis.ranTimes", { times: job.autoCalls, tokens: tokenLabel(job.autoTokens) })
            : t("settings.autoAnalysis.neverRan");
          return `${when} · ${usage}`;
        }}
        rowDetail={(job) => (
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
        )}
        onToggle={(ids, enabled) => void setEnabled(ids, enabled)}
        onToggleAll={(enabled) => void setAll(enabled)}
      />

      {/* What actually ran: the reader's own tokens, against what they spent by hand. */}
      <p className="settings-footnote mt-4">
        {data.ratioPercent !== null
          ? t("settings.autoAnalysis.spend.summary", { tokens: tokenLabel(data.autoTokens), percent: data.ratioPercent })
          : t("settings.autoAnalysis.spend.total", { tokens: tokenLabel(data.autoTokens) })}
      </p>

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
