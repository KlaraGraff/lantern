import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Row, { SettingsGroup } from "./SettingsRow";

interface FeatureRequestCount {
  feature: string;
  count: number;
}

interface MonthRequestCounts {
  month: string;
  total: number;
  byFeature: FeatureRequestCount[];
}

interface AiRequestCountsSummary {
  current: MonthRequestCounts;
  previousTotal: number;
}

/**
 * Slugs stored in `ai_request_counts.feature` (see
 * `crate::ai::request_counts::counted_feature`) — stable, never renamed once
 * chosen. A slug this build doesn't have a label for still shows, under its
 * raw name, rather than silently vanishing from the total.
 */
const FEATURE_LABEL_KEYS: Record<string, string> = {
  dictionary: "settings.ai.requestCounts.feature.dictionary",
  explain: "settings.ai.requestCounts.feature.explain",
  translate: "settings.ai.requestCounts.feature.translate",
  chat: "settings.ai.requestCounts.feature.chat",
  xray: "settings.ai.requestCounts.feature.xray",
  review: "settings.ai.requestCounts.feature.review",
  autoAnalysis: "settings.ai.requestCounts.feature.autoAnalysis",
  other: "settings.ai.requestCounts.feature.other",
};

/**
 * Quiet, read-only reassurance at the bottom of AI 配置 — not a dashboard.
 * Readers bring their own pay-per-use keys, so "how many times did this
 * actually call out this month" is worth showing without asking anyone to
 * reason about it from a token count.
 *
 * One request counts once no matter how many providers or keys the router
 * tried underneath it — a fallback retry after a failure is not a second
 * request from the reader's point of view. See `crate::ai::request_counts`.
 */
export default function AiRequestCountsSection() {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<AiRequestCountsSummary | null>(null);

  useEffect(() => {
    let active = true;
    invoke<AiRequestCountsSummary>("ai_request_counts_summary")
      .then((result) => {
        if (active) setSummary(result);
      })
      .catch(() => {
        // Quiet reassurance UI: a failed fetch just shows nothing, rather
        // than an error banner over a page about API keys.
      });
    return () => {
      active = false;
    };
  }, []);

  if (!summary) return null;

  const rows = summary.current.byFeature.filter((row) => row.count > 0);

  return (
    <SettingsGroup label={t("settings.ai.requestCounts.groupTitle")}>
      <Row
        title={t("settings.ai.requestCounts.total")}
        hint={summary.previousTotal > 0
          ? `${t("settings.ai.requestCounts.previousMonth", { count: summary.previousTotal })} · ${t("settings.ai.requestCounts.hint")}`
          : t("settings.ai.requestCounts.hint")}
        control={(
          <span className="shrink-0 text-callout font-medium tabular-nums text-text-primary">
            {t("settings.ai.requestCounts.count", { count: summary.current.total })}
          </span>
        )}
      />
      {rows.length === 0 ? (
        <Row
          title={<span className="text-text-muted">{t("settings.ai.requestCounts.empty")}</span>}
        />
      ) : rows.map((row) => (
        <Row
          key={row.feature}
          title={t(FEATURE_LABEL_KEYS[row.feature] ?? row.feature)}
          control={(
            <span className="shrink-0 text-body tabular-nums text-text-secondary">
              {t("settings.ai.requestCounts.count", { count: row.count })}
            </span>
          )}
        />
      ))}
    </SettingsGroup>
  );
}
