import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Toggle from "../ui/Toggle";
import Row from "../settings/SettingsRow";
import { type ReadingAidKey, type ReadingAidValues } from "../settings/ReadingAidRows";
import { SettingsGroup } from "../settings/SettingsRow";
import AutoAnalysisChecklist from "../settings/AutoAnalysisChecklist";
import { useBackgroundModel } from "../../hooks/useBackgroundModel";
import BackgroundLunaNotice from "../settings/BackgroundLunaNotice";
import { setAllAutoAnalysisJobsEnabled, setAutoAnalysisJobEnabled } from "../settings/auto-analysis-switch";
import type { AutoAnalysisConsoleData, AutoAnalysisJobView } from "../settings/auto-analysis";
import { useSettings } from "../../hooks/useSettings";
import {
  notifyReadingAssistanceSettingsChanged,
  PREGLOSS_ENABLED_SETTING_KEY,
  readingAidEnabled,
  WEAVE_ENABLED_SETTING_KEY,
} from "../reading-assistance-events";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY, SENTENCE_GLOSS_JOB_ID } from "../sentence-gloss";
import { useAiConfigured } from "./ai-configured";
import { AUTO_JOBS_ALL_ON_KEY, type ReadingAidSettingKey } from "./onboarding-state";

const PASSIVE_VOCAB_ENABLED_KEY = "passive_vocab_enabled";
const BOOK_OPEN_CARD_ENABLED_KEY = "book_open_card_enabled";

/** The three AI aids are auto-analysis jobs: switched through the job registry, as Settings does. */
const AI_JOBS: Record<"pregloss" | "sentenceGloss" | "weave", { jobId: string; key: ReadingAidSettingKey }> = {
  pregloss: { jobId: "pregloss", key: PREGLOSS_ENABLED_SETTING_KEY },
  sentenceGloss: { jobId: SENTENCE_GLOSS_JOB_ID, key: SENTENCE_GLOSS_ENABLED_SETTING_KEY },
  weave: { jobId: "weave", key: WEAVE_ENABLED_SETTING_KEY },
};

/** Each row's settings key. */
const SETTING_KEY: Record<ReadingAidKey, ReadingAidSettingKey> = {
  bookOpenCard: BOOK_OPEN_CARD_ENABLED_KEY,
  pregloss: AI_JOBS.pregloss.key,
  sentenceGloss: AI_JOBS.sentenceGloss.key,
  weave: AI_JOBS.weave.key,
};

export type ReadingAidChoices = Partial<Record<ReadingAidSettingKey, boolean>>;

/**
 * 「读书时要哪些辅助？」 — the last card of onboarding, and the one-time card an
 * existing reader gets after upgrading (docs/impls/settings-redesign.md, 包 G).
 *
 * The same five rows as Settings → 阅读 → 阅读辅助 (`ReadingAidRows`), all on
 * unless already switched off, each switch saved the moment it moves. Without an
 * AI service the three AI rows stay visible but cannot be changed, and keep
 * their stored values so they simply start working once one is set up.
 *
 * A switch shows what the reader chose here, else what settings hold. The AI
 * switches write through the job registry by way of `setAutoAnalysisJobEnabled`,
 * which also tells every settings snapshot the new value. The card that holds
 * this step keeps `choices`, because it writes down every switch's value when
 * the card closes (`readingAidValuesToKeep`).
 */
export default function ReadingAidsStep({
  titleId,
  choices,
  onChoose,
  onDone,
  onConfigureAi,
  turnAllAutoJobsOn = false,
}: {
  titleId?: string;
  choices: ReadingAidChoices;
  onChoose: (key: ReadingAidSettingKey, enabled: boolean) => void;
  onDone: () => void;
  onConfigureAi: () => void;
  /** A new reader: switch every automatic job on before showing them (once). */
  turnAllAutoJobsOn?: boolean;
}) {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  const aiConfigured = useAiConfigured();
  const shows = (key: ReadingAidSettingKey) => choices[key] ?? readingAidEnabled(settings[key]);
  const vocab = shows(PASSIVE_VOCAB_ENABLED_KEY);
  const values: ReadingAidValues = {
    bookOpenCard: shows(SETTING_KEY.bookOpenCard),
    pregloss: shows(SETTING_KEY.pregloss),
    sentenceGloss: shows(SETTING_KEY.sentenceGloss),
    weave: shows(SETTING_KEY.weave),
  };

  const setVocabEnabled = (enabled: boolean) => {
    onChoose(PASSIVE_VOCAB_ENABLED_KEY, enabled);
    save(PASSIVE_VOCAB_ENABLED_KEY, String(enabled))
      .then(() => notifyReadingAssistanceSettingsChanged([PASSIVE_VOCAB_ENABLED_KEY]))
      .catch(() => onChoose(PASSIVE_VOCAB_ENABLED_KEY, !enabled));
  };

  const backgroundModel = useBackgroundModel();
  const [jobs, setJobs] = useState<AutoAnalysisJobView[] | null>(null);
  const loadJobs = useCallback(() => {
    invoke<AutoAnalysisConsoleData>("auto_analysis_console", { sinceMs: Date.now() })
      .then((console_) => setJobs(console_.jobs))
      .catch(() => {});
  }, []);
  // Read at mount only: the all-on write lands in settings and would flip the prop mid-step.
  const [allOnFirst] = useState(turnAllAutoJobsOn);
  useEffect(() => {
    if (!allOnFirst) {
      loadJobs();
      return;
    }
    setAllAutoAnalysisJobsEnabled(true)
      .then(() => save(AUTO_JOBS_ALL_ON_KEY, "true"))
      .catch(() => {})
      .finally(loadJobs);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, [allOnFirst, loadJobs]);
  const toggleJobs = async (ids: string[], enabled: boolean) => {
    setJobs((current) => current?.map((job) => (ids.includes(job.id) ? { ...job, enabled } : job)) ?? current);
    for (const id of ids) await setAutoAnalysisJobEnabled(id, enabled).catch(() => {});
    loadJobs();
  };
  const toggleAll = async (enabled: boolean) => {
    setJobs((current) => current?.map((job) => ({ ...job, enabled })) ?? current);
    await setAllAutoAnalysisJobsEnabled(enabled).catch(() => {});
    loadJobs();
  };

  const onChange = (key: ReadingAidKey, enabled: boolean) => {
    const settingKey = SETTING_KEY[key];
    onChoose(settingKey, enabled);
    const revert = () => onChoose(settingKey, !enabled);
    if (key === "bookOpenCard") {
      save(BOOK_OPEN_CARD_ENABLED_KEY, String(enabled)).catch(revert);
      return;
    }
    setAutoAnalysisJobEnabled(AI_JOBS[key].jobId, enabled).catch(revert);
  };

  return (
    <div>
      <h2 id={titleId} className="text-title font-semibold text-text-primary">{t("onboarding.readingAids.title")}</h2>
      <p className="mt-1.5 text-body leading-5 text-text-secondary">{t("onboarding.readingAids.why")}</p>

      {/* `settings-pane` lends the rows the same blocks they have in Settings. */}
      <div className="settings-pane mt-2">
        <SettingsGroup>
          <Row
            title={t("settings.passiveVocab.title")}
            hint={t("settings.readingAids.vocabHint")}
            control={<Toggle label={t("settings.passiveVocab.title")} checked={vocab} onChange={setVocabEnabled} />}
          />
          <Row
            title={t("bookOpenCard.settingsTitle")}
            hint={t("settings.readingAids.openCardHint")}
            control={(
              <Toggle
                label={t("bookOpenCard.settingsTitle")}
                checked={values.bookOpenCard}
                onChange={(enabled) => onChange("bookOpenCard", enabled)}
              />
            )}
          />
        </SettingsGroup>
        <h3 className="mt-5 text-callout font-semibold text-text-primary">{t("onboarding.readingAids.autoTitle")}</h3>
        <p className="mt-1 mb-2 text-caption leading-5 text-text-secondary">{t("onboarding.readingAids.autoWhy")}</p>
        {jobs && (
          <AutoAnalysisChecklist
            jobs={jobs}
            backgroundModel={backgroundModel}
            disabled={aiConfigured === false}
            grouped
            notice={<BackgroundLunaNotice onAddLuna={onConfigureAi} />}
            onToggle={(ids, enabled) => void toggleJobs(ids, enabled)}
            onToggleAll={(enabled) => void toggleAll(enabled)}
          />
        )}
      </div>

      <div className="mt-5 flex justify-end border-t border-border-light pt-4">
        <Button variant="primary" size="md" onClick={onDone}>
          {t("onboarding.readingAids.start")}
        </Button>
      </div>
    </div>
  );
}
