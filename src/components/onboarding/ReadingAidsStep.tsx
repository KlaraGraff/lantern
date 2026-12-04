import { useEffect, useState } from "react";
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

const PASSIVE_VOCAB_ENABLED_KEY = "passive_vocab_enabled";
const BOOK_OPEN_CARD_ENABLED_KEY = "book_open_card_enabled";

/** The three AI aids are auto-analysis jobs: switched through the job registry, as Settings does. */
const AI_JOBS: Record<"pregloss" | "sentenceGloss" | "weave", { jobId: string; key: string }> = {
  pregloss: { jobId: "pregloss", key: PREGLOSS_ENABLED_SETTING_KEY },
  sentenceGloss: { jobId: SENTENCE_GLOSS_JOB_ID, key: SENTENCE_GLOSS_ENABLED_SETTING_KEY },
  weave: { jobId: "weave", key: WEAVE_ENABLED_SETTING_KEY },
};

/**
 * 「读书时要哪些辅助？」 — the last card of onboarding, and the one-time card an
 * existing reader gets after upgrading (docs/impls/settings-redesign.md, 包 G).
 *
 * The same five rows as Settings → 阅读 → 阅读辅助 (`ReadingAidRows`), all on
 * unless already switched off, each switch saved the moment it moves. Without an
 * AI service the three AI rows stay visible but cannot be changed, and keep
 * their stored values so they simply start working once one is set up.
 */
export default function ReadingAidsStep({
  titleId,
  onDone,
  onConfigureAi,
}: {
  titleId?: string;
  onDone: () => void;
  onConfigureAi: () => void;
}) {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  const aiConfigured = useAiConfigured();
  const [vocab, setVocab] = useState(true);
  const [values, setValues] = useState<ReadingAidValues>({
    bookOpenCard: true,
    pregloss: true,
    sentenceGloss: true,
    weave: true,
  });

  useEffect(() => {
    setVocab(settings[PASSIVE_VOCAB_ENABLED_KEY] !== "false");
    setValues({
      bookOpenCard: settings[BOOK_OPEN_CARD_ENABLED_KEY] !== "false",
      pregloss: readingAidEnabled(settings[PREGLOSS_ENABLED_SETTING_KEY]),
      sentenceGloss: readingAidEnabled(settings[SENTENCE_GLOSS_ENABLED_SETTING_KEY]),
      weave: readingAidEnabled(settings[WEAVE_ENABLED_SETTING_KEY]),
    });
  }, [settings]);

  const setVocabEnabled = (enabled: boolean) => {
    setVocab(enabled);
    save(PASSIVE_VOCAB_ENABLED_KEY, String(enabled))
      .then(() => notifyReadingAssistanceSettingsChanged([PASSIVE_VOCAB_ENABLED_KEY]))
      .catch(() => setVocab(!enabled));
  };

  const onChange = (key: ReadingAidKey, enabled: boolean) => {
    setValues((current) => ({ ...current, [key]: enabled }));
    const revert = () => setValues((current) => ({ ...current, [key]: !enabled }));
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
