import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import Button from "../ui/Button";
import Toggle from "../ui/Toggle";
import Row from "../settings/SettingsRow";
import ReadingAidRows, { type ReadingAidKey, type ReadingAidValues } from "../settings/ReadingAidRows";
import { useSettings } from "../../hooks/useSettings";
import {
  notifyReadingAssistanceSettingsChanged,
  PREGLOSS_ENABLED_SETTING_KEY,
  readingAidEnabled,
  WEAVE_ENABLED_SETTING_KEY,
} from "../reading-assistance-events";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY, SENTENCE_GLOSS_JOB_ID } from "../sentence-gloss";
import { useAiConfigured } from "./ai-configured";
import type { ReadingAidSettingKey } from "./onboarding-state";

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
 * switches write through the job registry, which tells no settings reader the
 * new value, so the choice must outrank a settings snapshot that has not heard
 * of it. The card that holds this step keeps `choices`, because it writes down
 * every switch's value when the card closes (`readingAidValuesToKeep`).
 */
export default function ReadingAidsStep({
  titleId,
  choices,
  onChoose,
  onDone,
  onConfigureAi,
}: {
  titleId?: string;
  choices: ReadingAidChoices;
  onChoose: (key: ReadingAidSettingKey, enabled: boolean) => void;
  onDone: () => void;
  onConfigureAi: () => void;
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

  const onChange = (key: ReadingAidKey, enabled: boolean) => {
    const settingKey = SETTING_KEY[key];
    onChoose(settingKey, enabled);
    const revert = () => onChoose(settingKey, !enabled);
    if (key === "bookOpenCard") {
      save(BOOK_OPEN_CARD_ENABLED_KEY, String(enabled)).catch(revert);
      return;
    }
    const job = AI_JOBS[key];
    invoke("set_auto_analysis_enabled", { jobId: job.jobId, enabled })
      .then(() => notifyReadingAssistanceSettingsChanged([job.key]))
      .catch(revert);
  };

  return (
    <div>
      <h2 id={titleId} className="text-title font-semibold text-text-primary">{t("onboarding.readingAids.title")}</h2>
      <p className="mt-1.5 text-body leading-5 text-text-secondary">{t("onboarding.readingAids.why")}</p>

      {/* `settings-pane` lends the rows the same blocks they have in Settings. */}
      <div className="settings-pane mt-2">
        <ReadingAidRows
          values={values}
          onChange={onChange}
          aiConfigured={aiConfigured}
          onConfigureAi={onConfigureAi}
          vocabRow={(
            <Row
              title={t("settings.passiveVocab.title")}
              hint={t("settings.readingAids.vocabHint")}
              control={<Toggle label={t("settings.passiveVocab.title")} checked={vocab} onChange={setVocabEnabled} />}
            />
          )}
        />
      </div>

      <p className="mt-3 text-caption leading-5 text-text-muted">{t("onboarding.readingAids.background")}</p>

      <div className="mt-5 flex justify-end border-t border-border-light pt-4">
        <Button variant="primary" size="md" onClick={onDone}>
          {t("onboarding.readingAids.start")}
        </Button>
      </div>
    </div>
  );
}
