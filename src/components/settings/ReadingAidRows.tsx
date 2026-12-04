import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import Toggle from "../ui/Toggle";
import SettingsRow, { SettingsGroup } from "./SettingsRow";

export interface ReadingAidValues {
  bookOpenCard: boolean;
  pregloss: boolean;
  sentenceGloss: boolean;
  weave: boolean;
}

export type ReadingAidKey = keyof ReadingAidValues;

interface ReadingAidRowsProps {
  values: ReadingAidValues;
  onChange: (key: ReadingAidKey, enabled: boolean) => void;
  /**
   * The 生词辅助 row. Settings shows it as a link to its sub-page; the
   * first-run card shows a plain switch. Everything else is the same rows.
   */
  vocabRow: ReactNode;
  /** Shown under 中文书换英文词 while it is on (its ceiling). */
  weaveExtra?: ReactNode;
  /**
   * `false` greys the three AI rows out and says why; `null` (not known yet,
   * or the check failed) leaves them usable rather than guess.
   */
  aiConfigured: boolean | null;
  onConfigureAi?: () => void;
}

/**
 * 阅读辅助: the five reading aids, in the one shape both Settings → 阅读 →
 * 阅读辅助 and the first-run card use (docs/impls/settings-redesign.md, 包 C/G).
 *
 * Without an AI service the three AI rows stay on screen, switched as they are,
 * but cannot be changed: the stored values are left alone so they simply start
 * working once a service is set up.
 */
export default function ReadingAidRows({
  values,
  onChange,
  vocabRow,
  weaveExtra,
  aiConfigured,
  onConfigureAi,
}: ReadingAidRowsProps) {
  const { t } = useTranslation();
  const aiMissing = aiConfigured === false;
  const aiRow = (key: "pregloss" | "sentenceGloss" | "weave", title: string, hint: string) => (
    <SettingsRow
      title={title}
      hint={hint}
      className={aiMissing ? "settings-row-unavailable" : ""}
      control={(
        <Toggle
          label={aiMissing ? `${title} · ${t("settings.readingAids.aiMissing")}` : title}
          checked={values[key]}
          disabled={aiMissing}
          onChange={(enabled) => onChange(key, enabled)}
        />
      )}
    />
  );
  return (
    <>
      <SettingsGroup>
        {vocabRow}
        <SettingsRow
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
      <SettingsGroup
        label={t("settings.readingAids.groupAi")}
        footnote={aiMissing ? (
          <span>
            {t("settings.readingAids.aiMissing")}
            {onConfigureAi && (
              <>
                {" "}
                <button type="button" onClick={onConfigureAi} className="font-medium text-accent-text hover:underline">
                  {t("settings.readingAids.configureAi")}
                </button>
              </>
            )}
          </span>
        ) : t("settings.readingAids.aiFootnote")}
      >
        {aiRow("pregloss", t("settings.reading.pregloss.title"), t("settings.reading.pregloss.short"))}
        {aiRow("sentenceGloss", t("settings.reading.sentenceGloss.title"), t("settings.reading.sentenceGloss.short"))}
        {aiRow("weave", t("settings.reading.weave.title"), t("settings.reading.weave.short"))}
        {values.weave && !aiMissing && weaveExtra}
      </SettingsGroup>
    </>
  );
}
