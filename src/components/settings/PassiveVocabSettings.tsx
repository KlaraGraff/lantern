import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import Row, { SettingsGroup, SettingsSubPageHeader } from "./SettingsRow";
import { PanelRightOpen } from "lucide-react";
import Toggle from "../ui/Toggle";
import Stepper from "../ui/Stepper";
import { nextRadioIndex } from "../ui/radio-group";
import {
  PASSIVE_VOCAB_MAX_LIMIT,
  PASSIVE_VOCAB_MIN_LIMIT,
  formatPassiveVocabSummary,
  parsePassiveVocabSettings,
  rollbackPassiveVocabSettings,
  updatePassiveVocabSettings,
  type PassiveVocabSettings as PassiveVocabSettingsValue,
  type PassiveVocabStyle,
} from "../passive-vocab";
import type { PassiveVocabPreviewState } from "./PassiveVocabPreview";
import { type SettingsProps } from "./types";
import { notifyReadingAssistanceSettingsChanged } from "../reading-assistance-events";

interface PassiveVocabSettingsProps extends SettingsProps {
  /** Back to the reading list. This view is a swap inside the section, not a route. */
  onBack: () => void;
  onPreviewChange?: (preview: PassiveVocabPreviewState | null) => void;
}

const STYLES: PassiveVocabStyle[] = ["ruby", "margin"];

/**
 * Arrow keys move and select inside a radio group, and focus follows the
 * selection. Focus is found by asking the group for its radios rather than by
 * index into its children, so wrapping either group in a layout element later
 * cannot quietly break the keyboard.
 */
function handleRadioKeys<T>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: T[],
  current: T,
  select: (value: T) => void,
) {
  const next = nextRadioIndex(event.key, options.indexOf(current), options.length);
  if (next === null) return;
  event.preventDefault();
  select(options[next]);
  const group = event.currentTarget.closest('[role="radiogroup"]');
  group?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
}

/** A grey bar standing in for a line of body text in the style illustrations. */
function TextBar({ className }: { className: string }) {
  return <span className={`block h-[3px] rounded-full bg-black/15 dark:bg-white/20 ${className}`} />;
}

function RubyIllustration({ word, gloss }: { word: string; gloss: string }) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-black/5 px-3 py-3" style={{ backgroundColor: "var(--color-reader-paper-bg)" }}>
      <TextBar className="w-full" />
      <span className="flex items-end gap-1.5" style={{ color: "#3f3a33" }}>
        <TextBar className="mb-[5px] w-8" />
        <ruby className="font-serif text-caption leading-[13px] underline decoration-dotted underline-offset-2 [ruby-align:center]">
          {word}
          {/* type-scale-exempt: a page drawn at thumbnail scale, its sizes are the miniature of the book's, not interface text */}
          <rt className="text-[7px] font-medium leading-none" style={{ color: "#8b7f6b" }}>{gloss}</rt>
        </ruby>
        <TextBar className="mb-[5px] w-10" />
      </span>
      <TextBar className="w-2/3" />
    </div>
  );
}

function MarginIllustration({ gloss }: { gloss: string }) {
  return (
    <div className="flex items-stretch gap-2 rounded-md border border-black/5 px-3 py-3" style={{ backgroundColor: "var(--color-reader-paper-bg)" }}>
      <span className="flex flex-1 flex-col gap-2 pt-[6px]">
        <TextBar className="w-full" />
        <span className="flex items-center gap-1.5">
          <TextBar className="w-10" />
          <span className="h-[3px] w-8 rounded-full bg-black/30" />
          <TextBar className="w-6" />
        </span>
        <TextBar className="w-2/3" />
      </span>
      {/* type-scale-exempt: a page drawn at thumbnail scale, its sizes are the miniature of the book's, not interface text */}
      <span className="flex w-[46px] shrink-0 items-start border-l border-black/15 pl-1.5 text-[8px] leading-[12px]" style={{ color: "#8b7f6b" }}>
        {gloss}
      </span>
    </div>
  );
}

export default function PassiveVocabSettings({
  settings,
  saveBulk,
  showSavedToast,
  onBack,
  onPreviewChange,
}: PassiveVocabSettingsProps) {
  const { t } = useTranslation();
  const [passive, setPassive] = useState<PassiveVocabSettingsValue>(() => parsePassiveVocabSettings(settings));
  const [saveFailed, setSaveFailed] = useState(false);
  // The preview is the point of this page, so it starts open rather than
  // waiting to be asked for the way the card designer's does.
  const [previewOpen, setPreviewOpen] = useState(true);
  const revision = useRef(0);

  useEffect(() => {
    setPassive(parsePassiveVocabSettings(settings));
    setSaveFailed(false);
  }, [settings]); // Settings events also make the reader shortcut update this form.

  useEffect(() => {
    if (!onPreviewChange) return;
    if (!passive.enabled || !previewOpen) {
      onPreviewChange(null);
      return;
    }
    onPreviewChange({
      style: passive.style,
      limit: passive.limit,
      onDismiss: () => setPreviewOpen(false),
    });
  }, [onPreviewChange, passive.enabled, passive.limit, passive.style, previewOpen]);

  useEffect(() => () => onPreviewChange?.(null), [onPreviewChange]);

  const update = (patch: Partial<PassiveVocabSettingsValue>) => {
    const mutation = updatePassiveVocabSettings(passive, patch);
    const request = ++revision.current;
    setSaveFailed(false);
    setPassive(mutation.next);
    void saveBulk(mutation.values)
      .then(() => {
        void notifyReadingAssistanceSettingsChanged(Object.keys(mutation.values)).catch((error) => {
          console.error("Failed to notify passive vocabulary settings change:", error);
        });
        showSavedToast();
      })
      .catch((error) => {
        console.error("Failed to save passive vocabulary settings:", error);
        if (request === revision.current) {
          setPassive((current) => rollbackPassiveVocabSettings(current, mutation));
          setSaveFailed(true);
        }
      });
  };

  return (
    <div className="w-full min-w-0 pb-8">
      <SettingsSubPageHeader
        backLabel={t("settings.reading.tabs.aids")}
        title={t("settings.passiveVocab.title")}
        onBack={onBack}
      />

      {saveFailed && (
        <p role="alert" className="mb-3 rounded-md bg-danger-bg px-3 py-2 text-caption text-danger-text">
          {t("settings.passiveVocab.saveFailed")}
        </p>
      )}

      <SettingsGroup footnote={t("settings.passiveVocab.hint")}>
        <Row
          title={t("settings.passiveVocab.masterTitle")}
          hint={formatPassiveVocabSummary(passive, (key, params) => t(key, params))}
          control={(
            <Toggle
              label={t("settings.passiveVocab.masterTitle")}
              checked={passive.enabled}
              onChange={(enabled) => update({ enabled })}
            />
          )}
        />
      </SettingsGroup>

      {passive.enabled ? (
        <>
          {/* Display style */}
          <SettingsGroup
            label={t("settings.passiveVocab.style")}
            action={onPreviewChange && !previewOpen ? (
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                title={t("settings.passiveVocab.showPreview")}
                aria-label={t("settings.passiveVocab.showPreview")}
                className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
              >
                <PanelRightOpen size={15} />
              </button>
            ) : undefined}
          >
            <div role="radiogroup" aria-label={t("settings.passiveVocab.style")} className="settings-row grid gap-2 p-2 sm:grid-cols-2">
              {STYLES.map((style) => {
                const selected = passive.style === style;
                return (
                  <button
                    key={style}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={t(style === "ruby" ? "settings.passiveVocab.styleRuby" : "settings.passiveVocab.styleMargin")}
                    tabIndex={selected ? 0 : -1}
                    onKeyDown={(event) => handleRadioKeys(event, STYLES, passive.style, (value) => update({ style: value }))}
                    onClick={() => update({ style })}
                    className={`flex flex-col gap-3 rounded-lg p-3 text-left transition-colors ${
                      selected ? "bg-accent-bg" : "hover:bg-bg-input"
                    }`}
                  >
                    {style === "ruby" ? (
                      <RubyIllustration word={t("settings.passiveVocab.previewWord1")} gloss={t("settings.passiveVocab.previewGloss1")} />
                    ) : (
                      <MarginIllustration gloss={t("settings.passiveVocab.previewGloss1")} />
                    )}
                    <span className="flex items-start gap-2">
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 flex size-[14px] shrink-0 items-center justify-center rounded-full ${
                          selected ? "bg-accent" : "border border-border"
                        }`}
                      >
                        {selected && <span className="size-[6px] rounded-full bg-white" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-body font-medium text-text-primary">
                          {t(style === "ruby" ? "settings.passiveVocab.styleRuby" : "settings.passiveVocab.styleMargin")}
                        </span>
                        <span className="mt-0.5 block text-caption leading-[17px] text-text-muted">
                          {t(style === "ruby" ? "settings.passiveVocab.styleRubyHint" : "settings.passiveVocab.styleMarginHint")}
                        </span>
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </SettingsGroup>

          {/* How many definitions one screen may carry */}
          <SettingsGroup footnote={`${t("settings.passiveVocab.privacyTitle")} · ${t("settings.passiveVocab.privacyBody")}`}>
            <Row
              title={t("settings.passiveVocab.limit")}
              hint={t("settings.passiveVocab.limitHint")}
              control={(
                // A count, not a density: the reader is choosing how many
                // definitions they will actually see.
                <Stepper
                  label={t("settings.passiveVocab.limit")}
                  min={PASSIVE_VOCAB_MIN_LIMIT}
                  max={PASSIVE_VOCAB_MAX_LIMIT}
                  value={passive.limit}
                  onChange={(limit) => update({ limit })}
                />
              )}
            >
            {/* The three stages, stated once. Without this the marker stage
                looks like a bug the first time a definition turns into a dotted
                line on its own. */}
            <ul className="settings-row-extra grid gap-1 pb-2.5">
              <li className="text-caption leading-[17px] text-text-muted">{t("settings.passiveVocab.stageDefinition")}</li>
              <li className="text-caption leading-[17px] text-text-muted">{t("settings.passiveVocab.stageMarker")}</li>
              <li className="text-caption leading-[17px] text-text-muted">{t("settings.passiveVocab.stageNone")}</li>
            </ul>
            </Row>
          </SettingsGroup>
        </>
      ) : (
        <p className="settings-footnote">{t("settings.passiveVocab.disabledHint")}</p>
      )}
    </div>
  );
}
