import { createSettingsSaveFeedback, runSettingsSave } from "./settings-save-feedback";
import { Presence } from "../presence";
import { useCallback, useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, Download, Minus, Plus, RotateCcw, Trash2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import Select from "../ui/Select";
import Toggle from "../ui/Toggle";
import ColorControl from "../ui/ColorControl";
import {
  customFontFamily,
  fonts,
  FONT_SIZE_MIN,
  FONT_SIZE_MAX,
  getDefaultReaderTheme,
  parseReaderBackground,
  parseReaderCustomTheme,
  getThemeStyles,
  serializeReaderBackground,
  type ReaderBackground,
  type ReaderCustomTheme,
  type ReaderTheme,
} from "../reader-settings";
import { getReaderCjkFontOptions } from "../reader-cjk-font-options";
import {
  AUTO_LINE_SPACING_THUMB,
  isAutoLineSpacing,
  paragraphStyleMode,
  parseLineSpacing,
  withFirstLineIndent,
  withParagraphSpacing,
  type LineSpacing,
} from "../reader-paragraph-settings";
import { loadCustomFonts, type CustomFontRecord } from "../custom-fonts";
import {
  PREGLOSS_ENABLED_SETTING_KEY,
  WEAVE_ENABLED_SETTING_KEY,
  WEAVE_MAX_PERCENT_SETTING_KEY,
  notifyReadingAssistanceSettingsChanged,
  readingAidEnabled,
} from "../reading-assistance-events";
import { WEAVE_MAX_PERCENT, WEAVE_MIN_PERCENT, clampWeavePercent, parseWeavePercent } from "../weave";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY, SENTENCE_GLOSS_JOB_ID } from "../sentence-gloss";
import { SETTINGS_ROW_TEXT, SETTINGS_ROW, ROW_CONTROL_WIDTH, type SettingsProps } from "./types";
import { platform } from "../../services/platform";
import {
  PageTurnBindingButton,
  type BindingDirection,
  type PageTurnAnimation,
  type ParagraphSpacing,
  type ReadingMode,
} from "../ReaderSettings";
import { DEFAULT_NEXT_PAGE_BINDING, DEFAULT_PREVIOUS_PAGE_BINDING } from "../reader-bindings";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import PassiveVocabSettings from "./PassiveVocabSettings";
import type { PassiveVocabPreviewState } from "./PassiveVocabPreview";
import { formatPassiveVocabSummary, parsePassiveVocabSettings } from "../passive-vocab";
import type { SettingsView } from "../settings-destination";
import EnhancedFontSettings from "./EnhancedFontSettings";
import ReaderBackgroundSettings from "./ReaderBackgroundSettings";
import Button from "../ui/Button";
import ConfirmDialog from "./ConfirmDialog";
import { buildReadingDefaultSettings } from "./reading-defaults";
import Stepper from "../ui/Stepper";
import { createDefaultReaderSettings } from "../../pages/reader/useReaderSettingsSync";
import {
  addPendingWrites,
  appliedSnapshot,
  groupsToRehydrate,
  rehydrationKeys,
  removePendingWrites,
} from "./settings-rehydration";
import {
  groupsHoldingUncommittedNumber,
  READING_REHYDRATION_GROUPS,
  READING_REHYDRATION_KEYS,
} from "./reading-rehydration";

const READER_THEME_OPTIONS: {
  value: ReaderTheme;
  labelKey: string;
  swatchClass: string;
  checkClass: string;
}[] = [
  {
    value: "original",
    labelKey: "readerSettings.themeOriginal",
    swatchClass: "bg-reader-original-bg border border-reader-original-border",
    checkClass: "text-accent",
  },
  {
    value: "paper",
    labelKey: "readerSettings.themeSepia",
    swatchClass: "bg-reader-paper-bg",
    checkClass: "text-accent",
  },
  {
    value: "eye-care-green",
    labelKey: "readerSettings.themeEyeCareGreen",
    swatchClass: "border border-reader-original-border",
    checkClass: "text-accent",
  },
  {
    value: "quiet",
    labelKey: "readerSettings.themeGray",
    swatchClass: "bg-reader-quiet-bg",
    checkClass: "text-white",
  },
  {
    value: "dark",
    labelKey: "readerSettings.themeDark",
    swatchClass: "bg-reader-dark-bg border border-reader-dark-border",
    checkClass: "text-white",
  },
  {
    value: "custom",
    labelKey: "readerSettings.themeCustom",
    swatchClass: "border border-reader-original-border",
    checkClass: "text-accent",
  },
];

const CUSTOM_THEME_PRESETS = ["#F4E6C7", "#DDE8D8", "#DDE7F1", "#E7DDEC", "#D8D9DC"] as const;

/** The section shows either its own list or the vocabulary-assist sub-page. */
type ReadingView = "list" | "passiveVocab";

interface ReadingSettingsProps extends SettingsProps {
  /** A deep link can land straight on the vocabulary-assist sub-page. */
  initialView?: SettingsView;
  onPassiveVocabPreviewChange?: (preview: PassiveVocabPreviewState | null) => void;
  /**
   * Reports the way out of a sub-page, so Escape can leave the sub-page before
   * it closes the whole modal. Null while the section shows its own list.
   */
  onSubPageChange?: (back: (() => void) | null) => void;
}

export default function ReadingSettings({
  settings,
  loading,
  refresh,
  save,
  saveBulk,
  showSavedToast,
  initialView,
  onPassiveVocabPreviewChange,
  onSubPageChange,
}: ReadingSettingsProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<ReadingView>(initialView === "passiveVocab" ? "passiveVocab" : "list");
  // Pregloss is an auto-analysis job; this row and the job's row in
  // 自动分析 are two doors to the same switch.
  const [preglossEnabled, setPreglossEnabled] = useState(false);
  useEffect(() => {
    setPreglossEnabled(readingAidEnabled(settings[PREGLOSS_ENABLED_SETTING_KEY]));
  }, [settings]);
  const setPregloss = (enabled: boolean) => {
    setPreglossEnabled(enabled);
    invoke("set_auto_analysis_enabled", { jobId: "pregloss", enabled })
      .then(() => {
        void notifyReadingAssistanceSettingsChanged([PREGLOSS_ENABLED_SETTING_KEY]).catch(() => {});
        showSavedToast();
      })
      .catch((error) => {
        console.error("Failed to switch pregloss:", error);
        setPreglossEnabled(!enabled);
      });
  };
  const [sentenceGlossEnabled, setSentenceGlossEnabled] = useState(false);
  useEffect(() => {
    setSentenceGlossEnabled(readingAidEnabled(settings[SENTENCE_GLOSS_ENABLED_SETTING_KEY]));
  }, [settings]);
  const setSentenceGloss = (enabled: boolean) => {
    setSentenceGlossEnabled(enabled);
    invoke("set_auto_analysis_enabled", { jobId: SENTENCE_GLOSS_JOB_ID, enabled })
      .then(() => {
        void notifyReadingAssistanceSettingsChanged([SENTENCE_GLOSS_ENABLED_SETTING_KEY]).catch(() => {});
        showSavedToast();
      })
      .catch((error) => {
        console.error("Failed to switch sentence translations:", error);
        setSentenceGlossEnabled(!enabled);
      });
  };
  // Weave (中文书里换英文词) is an auto-analysis job too, switched the same way.
  const [weaveEnabled, setWeaveEnabled] = useState(false);
  useEffect(() => {
    setWeaveEnabled(readingAidEnabled(settings[WEAVE_ENABLED_SETTING_KEY]));
  }, [settings]);
  const setWeave = (enabled: boolean) => {
    setWeaveEnabled(enabled);
    invoke("set_auto_analysis_enabled", { jobId: "weave", enabled })
      .then(() => {
        void notifyReadingAssistanceSettingsChanged([WEAVE_ENABLED_SETTING_KEY]).catch(() => {});
        showSavedToast();
      })
      .catch((error) => {
        console.error("Failed to switch weave:", error);
        setWeaveEnabled(!enabled);
      });
  };
  // Its ceiling: a percent of the section's words, never a quota.
  const [weavePercent, setWeavePercentState] = useState(() => parseWeavePercent(settings[WEAVE_MAX_PERCENT_SETTING_KEY]));
  useEffect(() => {
    setWeavePercentState(parseWeavePercent(settings[WEAVE_MAX_PERCENT_SETTING_KEY]));
  }, [settings]);
  const [readerTheme, setReaderTheme] = useState<ReaderTheme>(getDefaultReaderTheme());
  const [customTheme, setCustomTheme] = useState<ReaderCustomTheme>(() => parseReaderCustomTheme(null));
  const [readerBackground, setReaderBackground] = useState<ReaderBackground | null>(null);
  const [fontFamily, setFontFamily] = useState(() => createDefaultReaderSettings().font);
  const [cjkFontFamily, setCjkFontFamily] = useState("system");
  const [fontSize, setFontSize] = useState(() => createDefaultReaderSettings().fontSize);
  const [narrowFontShrink, setNarrowFontShrink] = useState(true);
  const [lineSpacing, setLineSpacing] = useState<LineSpacing>("auto");
  const [charSpacing, setCharSpacing] = useState(0);
  const [wordSpacing, setWordSpacing] = useState(0);
  // Derived, not a second copy of the default — same reason as `margins` below.
  const [textJustification, setTextJustification] = useState(
    () => createDefaultReaderSettings().textJustification,
  );
  const [paragraphSpacing, setParagraphSpacing] = useState<ParagraphSpacing>(() => createDefaultReaderSettings().paragraphSpacing);
  const [firstLineIndent, setFirstLineIndent] = useState(false);
  // Same default as `createDefaultReaderSettings()` — read from there instead
  // of a second hard-coded number, so the pre-hydration row and the reader's
  // own default cannot drift apart.
  const [margins, setMargins] = useState(() => createDefaultReaderSettings().margins);
  const [readingMode, setReadingMode] = useState<ReadingMode>(() => createDefaultReaderSettings().readingMode);
  const [pageLayout, setPageLayout] = useState<"1" | "2">("2");
  const [pageTurnAnimation, setPageTurnAnimation] = useState<PageTurnAnimation>("slide");
  const [oneHandMode, setOneHandMode] = useState(false);
  const [edgePeek, setEdgePeek] = useState(true);
  const [showChapterProgress, setShowChapterProgress] = useState(true);
  const [showBookProgress, setShowBookProgress] = useState(() => createDefaultReaderSettings().showBookProgress);
  const [showPageNumbers, setShowPageNumbers] = useState(false);
  const [previousPageBinding, setPreviousPageBinding] = useState(DEFAULT_PREVIOUS_PAGE_BINDING);
  const [nextPageBinding, setNextPageBinding] = useState(DEFAULT_NEXT_PAGE_BINDING);
  const [capturingBinding, setCapturingBinding] = useState<BindingDirection | null>(null);
  // The input device, not the window width: a desktop window dragged narrow
  // still has the keyboard these two rows are about. See `useCoarsePointer`.
  const coarsePointer = useCoarsePointer();
  const [customFonts, setCustomFonts] = useState<CustomFontRecord[]>([]);
  const [fontBusy, setFontBusy] = useState(false);
  const [fontError, setFontError] = useState<string | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // 行为 rows moved in from 通用. Plain settings, not part of the layout
  // rehydration system below — they were never part of "restore defaults",
  // and a per-book value never overrides them, so there is nothing for a
  // group id or an outside-write echo to track.
  const [autoSave, setAutoSave] = useState(true);
  const [skipFrontMatter, setSkipFrontMatter] = useState(true);
  const [bookOpenCardEnabled, setBookOpenCardEnabled] = useState(false);
  // What the rows on screen were built from, and which keys this pane is
  // writing right now. Together they tell an outside change apart from the
  // pane's own — only the first may replace a control the user can see.
  const hydratedRef = useRef(false);
  const appliedRef = useRef<Record<string, string | undefined>>({});
  const pendingWritesRef = useRef(new Map<string, number>());
  // The number row the caret is in, if any. Held as state, not a ref, because
  // losing focus is one of the two events that let a held-back group through.
  const [focusedNumberKey, setFocusedNumberKey] = useState<string | null>(null);
  // The other one: a write of this pane's own settling. Nothing else would
  // re-run the effect below afterwards, so a change that arrived from outside
  // while the write was in flight would sit unread until the next one.
  const [writesSettled, setWritesSettled] = useState(0);

  const fontOptions = [
    ...fonts.filter((font) => font.group === "system").map((font) => ({ value: font.id, label: font.label, group: t("settings.layout.fontGroupSystem") })),
    ...fonts.filter((font) => font.group === "built-in").map((font) => ({ value: font.id, label: font.label, group: t("settings.layout.fontGroupBuiltIn") })),
    ...fonts.filter((font) => font.group === "custom").map((font) => ({ value: font.id, label: font.label, group: t("settings.layout.fontGroupMine") })),
  ];

  /**
   * One block of rows read out of the settings map. The first pass asks for
   * every group; after that only the groups an outside change actually moved
   * come through here, so a control the user is working in is left alone.
   */
  const applyGroups = useCallback((ids: readonly string[], values: Record<string, string>) => {
    for (const id of ids) {
      switch (id) {
        case "theme":
          setReaderTheme((values.reader_theme as ReaderTheme) || getDefaultReaderTheme());
          setCustomTheme(parseReaderCustomTheme(values.reader_custom_theme));
          break;
        case "background":
          setReaderBackground(parseReaderBackground(values.reader_background));
          break;
        case "fontFamily":
          if (values.font_family) setFontFamily(values.font_family);
          break;
        case "cjkFontFamily":
          if (values.cjk_font_family) setCjkFontFamily(values.cjk_font_family);
          break;
        case "fontSize":
          if (values.font_size) setFontSize(parseInt(values.font_size));
          break;
        case "narrowFontShrink":
          setNarrowFontShrink(values.narrow_font_shrink !== "false");
          break;
        case "lineSpacing":
          if (values.line_spacing) setLineSpacing(parseLineSpacing(values.line_spacing));
          break;
        case "charSpacing":
          if (values.char_spacing) setCharSpacing(parseInt(values.char_spacing));
          break;
        case "wordSpacing":
          if (values.word_spacing) setWordSpacing(parseInt(values.word_spacing));
          break;
        case "paragraph":
          // Guarded, like every other row here: an absent row means "never
          // touched", which must leave the toggle at its default, not force it
          // off. Unguarded this read showed 两端对齐 as off on a fresh install
          // while the reader was in fact justifying. A row that is present but
          // reads "false" is still a non-empty string, so it still applies.
          if (values.text_justification) setTextJustification(values.text_justification === "true");
          if (["original", "none", "compact", "comfortable", "loose"].includes(values.paragraph_spacing)) {
            setParagraphSpacing(values.paragraph_spacing as ParagraphSpacing);
          }
          if (values.first_line_indent) setFirstLineIndent(values.first_line_indent === "true");
          break;
        case "margins":
          if (values.margins) setMargins(parseInt(values.margins));
          break;
        case "pageFlow":
          if (values.reading_mode === "paginated" || values.reading_mode === "scrolling") {
            setReadingMode(values.reading_mode);
          }
          if (values.page_columns === "1" || values.page_columns === "2") {
            setPageLayout(values.page_columns);
          }
          if (
            values.page_turn_animation === "none"
            || values.page_turn_animation === "slide"
            || values.page_turn_animation === "fade"
            || values.page_turn_animation === "cover"
          ) {
            setPageTurnAnimation(values.page_turn_animation);
          }
          if (values.one_hand_mode !== undefined) {
            setOneHandMode(values.one_hand_mode === "true");
          }
          break;
        case "edgePeek":
          setEdgePeek(values.reader_edge_peek !== "false");
          break;
        case "progress":
          if (values.show_chapter_progress !== undefined) {
            setShowChapterProgress(values.show_chapter_progress !== "false");
          }
          if (values.show_book_progress !== undefined) {
            setShowBookProgress(values.show_book_progress === "true");
          }
          if (values.show_page_numbers !== undefined) {
            setShowPageNumbers(values.show_page_numbers === "true");
          }
          break;
        case "autoSave":
          setAutoSave(values.auto_save !== "false");
          break;
        case "skipFrontMatter":
          setSkipFrontMatter(values.skip_front_matter !== "false");
          break;
        case "bookOpenCard":
          setBookOpenCardEnabled(values.book_open_card_enabled !== "false");
          break;
        case "bindings":
          if (values.previous_page_binding) setPreviousPageBinding(values.previous_page_binding);
          if (values.next_page_binding) setNextPageBinding(values.next_page_binding);
          break;
      }
    }
  }, []);

  useEffect(() => {
    if (loading || hydratedRef.current) return;
    applyGroups(READING_REHYDRATION_GROUPS.map((group) => group.id), settings);
    appliedRef.current = appliedSnapshot(READING_REHYDRATION_KEYS, settings);
    hydratedRef.current = true;
  }, [applyGroups, loading, settings]);

  // Reading on from there: the modal outlives the values it is showing. On the
  // desktop the reader is a window of its own, so anything it writes — 「设为
  // 全局默认」 above all — arrives here as a settings change while this pane is
  // open, and the rows have to follow it.
  //
  // What they must not follow is the pane's own echo, or a change that lands
  // mid-keystroke. The first is handled by recording every write as applied at
  // the moment it goes out; the second by holding back the one group whose
  // number input currently holds digits nobody has committed.
  useEffect(() => {
    if (loading || !hydratedRef.current) return;
    const stale = groupsToRehydrate({
      groups: READING_REHYDRATION_GROUPS,
      stored: settings,
      applied: appliedRef.current,
      pending: pendingWritesRef.current.keys(),
      blocked: groupsHoldingUncommittedNumber({
        focusedKey: focusedNumberKey,
        values: {
          font_size: String(fontSize),
          line_spacing: String(lineSpacing),
          char_spacing: String(charSpacing),
          word_spacing: String(wordSpacing),
          margins: String(margins),
        },
        applied: appliedRef.current,
      }),
    });
    if (stale.length === 0) return;
    applyGroups(stale, settings);
    appliedRef.current = {
      ...appliedRef.current,
      ...appliedSnapshot(rehydrationKeys(READING_REHYDRATION_GROUPS, stale), settings),
    };
  }, [
    applyGroups,
    charSpacing,
    focusedNumberKey,
    fontSize,
    lineSpacing,
    loading,
    margins,
    settings,
    wordSpacing,
    writesSettled,
  ]);

  /**
   * Every write this pane makes. The keys are claimed before the write starts
   * and released once it has settled, so the echo coming back cannot be mistaken
   * for someone else's change — and `writesSettled` gives the effect above the
   * re-run it needs to pick up anything that did arrive meanwhile.
   *
   * `repaint` is for the write whose whole point is to move rows the user is not
   * touching (restore defaults). Recording those as already applied would
   * explain the echo away and leave every row showing its old value.
   */
  const saveFeedbackRef = useRef(createSettingsSaveFeedback());
  const persist = useCallback((entries: Record<string, string>, options?: { repaint?: boolean; toast?: boolean }) => {
    const keys = Object.keys(entries);
    addPendingWrites(pendingWritesRef.current, keys);
    if (!options?.repaint) appliedRef.current = { ...appliedRef.current, ...entries };
    return runSettingsSave(saveFeedbackRef.current, keys, () => saveBulk(entries), () => {
      showSavedToast(t("readerSettings.scope.actionFailed"));
    }, options?.toast ? () => showSavedToast() : undefined)
      .finally(() => {
        removePendingWrites(pendingWritesRef.current, keys);
        setWritesSettled((count) => count + 1);
      });
  }, [saveBulk, showSavedToast, t]);

  // The reader redraws its swaps when told; the number is clamped here so a
  // fast double tap cannot step past the range the buttons show.
  const setWeavePercent = (value: number) => {
    const next = clampWeavePercent(value);
    if (next === weavePercent) return;
    setWeavePercentState(next);
    void persist({ [WEAVE_MAX_PERCENT_SETTING_KEY]: String(next) }, { toast: true }).then((saved) => {
      if (saved) void notifyReadingAssistanceSettingsChanged([WEAVE_MAX_PERCENT_SETTING_KEY]).catch(() => {});
      else setWeavePercentState(weavePercent);
    });
  };

  // One write for all twenty rows, and deliberately not recorded as applied:
  // `saveBulk` pushes the new values back into `settings`, and the effect above
  // repaints every group at once instead of the section flickering key by key.
  const restoreReadingDefaults = useCallback(async () => {
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const saved = await persist(
        buildReadingDefaultSettings(createDefaultReaderSettings()),
        { repaint: true, toast: true },
      );
      // The dialog closes either way: a failure message belongs next to the row
      // that still says 「恢复默认」, and a modal left open over the page hides the
      // very settings the user is being told did not change.
      setRestoreConfirm(false);
      if (!saved) setRestoreError(t("settings.layout.restoreDefaultsFailed"));
    } finally {
      setRestoreBusy(false);
    }
  }, [persist, t]);

  // A number row commits on blur and only on blur (Enter blurs it), so blur is
  // also where the hold on its group is lifted: by then the digits are on their
  // way to the store and recorded as applied, and the same render that clears
  // the focus re-runs the effect above.
  // A typed value is written at blur (Enter blurs too); a −/+ press is final at
  // once and written straight away, without ever focusing the number.
  const numberRow = (key: string, value: number) => ({
    onFocus: () => setFocusedNumberKey(key),
    onBlur: () => {
      setFocusedNumberKey(null);
      void persist({ [key]: String(value) });
    },
    onStep: (next: number) => void persist({ [key]: String(next) }),
  });

  const refreshCustomFonts = useCallback(async () => {
    const records = await loadCustomFonts();
    setCustomFonts(records);
    return records;
  }, []);

  const selectedCustomFontIsMissing = (records: CustomFontRecord[]) => (
    fontFamily.startsWith("custom-")
    && !records.some((record) => record.id === fontFamily)
  );

  useEffect(() => {
    if (loading) return;
    refreshCustomFonts().catch((error) => console.error("Failed to load custom fonts:", error));
  }, [loading, refreshCustomFonts]);

  useEffect(() => {
    if (initialView === "passiveVocab") setView("passiveVocab");
  }, [initialView]);

  useEffect(() => {
    onSubPageChange?.(view === "passiveVocab" ? () => setView("list") : null);
  }, [onSubPageChange, view]);

  useEffect(() => () => onSubPageChange?.(null), [onSubPageChange]);

  if (view === "passiveVocab") {
    return (
      <PassiveVocabSettings
        settings={settings}
        loading={loading}
        refresh={refresh}
        save={save}
        saveBulk={saveBulk}
        showSavedToast={showSavedToast}
        onBack={() => setView("list")}
        onPreviewChange={onPassiveVocabPreviewChange}
      />
    );
  }

  return (
    <div>
      {/* 排版 — everything about how a page of text looks: theme, font, size,
          spacing, margins. No divider above it; it is the first group. */}
      <div className="mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.layout.groupTypography")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      {/* Theme */}
      {/* The swatch row is the widest control in Settings: on a phone it always
          wraps under its label, and spreads across the line once it has. */}
      <div className="settings-row flex items-center justify-between gap-x-4 gap-y-2.5 min-h-[88px] py-2 max-md:flex-wrap">
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.theme")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.themeHint")}</p>
        </div>
        <div className="grid grid-cols-6 gap-1 shrink-0 max-md:grow">
          {READER_THEME_OPTIONS.map((theme) => (
            <button
              key={theme.value}
              type="button"
              onClick={() => {
                setReaderTheme(theme.value);
                void persist({ reader_theme: theme.value }, { toast: true });
              }}
              className="w-[44px] flex flex-col items-center gap-1.5 cursor-pointer"
            >
              <span
                className={`size-8 rounded-full ${theme.swatchClass} flex items-center justify-center ${
                  readerTheme === theme.value ? "ring-2 ring-accent ring-offset-2 ring-offset-bg-surface" : ""
                }`}
                style={theme.value === "custom" || theme.value === "eye-care-green"
                  ? { backgroundColor: getThemeStyles(theme.value, customTheme).body }
                  : undefined}
              >
                {readerTheme === theme.value && <Check size={14} className={theme.checkClass} />}
              </span>
              <span className="text-micro font-medium text-text-muted leading-none">{t(theme.labelKey)}</span>
            </button>
          ))}
        </div>
      </div>
      {readerTheme === "custom" && (
        <div className="settings-row border-b border-border-light pb-4">
          <ColorControl
            color={customTheme.color}
            opacity={customTheme.opacity}
            minOpacity={0}
            presets={CUSTOM_THEME_PRESETS}
            colorLabel={t("settings.layout.customThemeColor")}
            pickerLabel={t("settings.layout.customThemePicker")}
            hexLabel={t("settings.layout.customThemeHex")}
            opacityLabel={t("settings.layout.customThemeOpacity")}
            onChange={(next) => {
              setCustomTheme(next);
              void persist({
                reader_theme: "custom",
                reader_custom_theme: JSON.stringify(next),
              }, { toast: true });
            }}
          />
        </div>
      )}
      {platform.hasReaderBackgroundImport && (
        <ReaderBackgroundSettings
          background={readerBackground}
          pageColor={getThemeStyles(readerTheme, customTheme).body}
          onChange={(next) => {
            setReaderBackground(next);
            void persist({ reader_background: serializeReaderBackground(next) }, { toast: true });
          }}
        />
      )}
      {/* Font Family */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.fontFamily")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.fontFamilyHint")}</p>
        </div>
        <Select
          className={ROW_CONTROL_WIDTH}
          value={fontFamily}
          onChange={(v) => { setFontFamily(v); void persist({ font_family: v }, { toast: true }); }}
          options={fontOptions}
        />
      </div>
      {/* 中文字体 —— 和西文分开选。CSS 的字体匹配是逐字符的，一条链里排在
          通用关键字前面的中文字族会抢走它能渲染的西文字符，所以两边必须各自
          成链，不能共用一个下拉。 */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.cjkFontFamily")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.cjkFontFamilyHint")}</p>
        </div>
        <Select
          className={ROW_CONTROL_WIDTH}
          value={cjkFontFamily}
          onChange={(v) => { setCjkFontFamily(v); void persist({ cjk_font_family: v }, { toast: true }); }}
          options={getReaderCjkFontOptions(t)}
        />
      </div>
      <EnhancedFontSettings />
      {/* Importing needs a native file picker. Without one there is no way to
          put a font here, so the whole group goes rather than leaving a list
          that can only ever be empty. Fonts already chosen stay selectable in
          the Font Family list above either way. */}
      {platform.hasFontImport && (
        <div className="settings-row border-t border-border-light py-3">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-body font-medium text-text-primary">{t("settings.layout.customFonts")}</p>
              <p className="mt-0.5 text-caption leading-[17px] text-text-muted">{t("settings.layout.customFontsHint")}</p>
            </div>
            <button
              type="button"
              disabled={fontBusy}
              onClick={async () => {
                setFontBusy(true);
                setFontError(null);
                try {
                  await invoke<CustomFontRecord[]>("import_custom_fonts");
                  await refreshCustomFonts();
                  showSavedToast();
                } catch (error) {
                  console.error("Failed to import fonts:", error);
                  setFontError(t("settings.layout.fontImportFailed"));
                  // Files picked alongside the one that failed are still
                  // imported, so show them.
                  await refreshCustomFonts().catch(() => null);
                } finally {
                  setFontBusy(false);
                }
              }}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border px-2.5 text-caption font-medium text-text-secondary hover:bg-bg-input disabled:opacity-50 touch:h-11"
            >
              <Download size={13} />
              {t("settings.layout.importFonts")}
            </button>
          </div>
          {customFonts.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {customFonts.map((font) => (
                <div key={font.id} className="flex min-h-9 items-center justify-between gap-3 rounded-md bg-bg-input px-3">
                  <span className="min-w-0 truncate text-caption text-text-primary" style={{ fontFamily: customFontFamily(font.id) }}>
                    {font.family_name}
                  </span>
                  <button
                    type="button"
                    title={t("settings.layout.deleteFont")}
                    aria-label={t("settings.layout.deleteFont")}
                    disabled={fontBusy}
                    onClick={async () => {
                      setFontBusy(true);
                      setFontError(null);
                      try {
                        await invoke("delete_custom_font", { id: font.id });
                        const records = await refreshCustomFonts();
                        if (selectedCustomFontIsMissing(records)) setFontFamily("system");
                        await refresh();
                        await notifyReadingAssistanceSettingsChanged([
                          "font_family",
                          "marker_style_config",
                        ]);
                        showSavedToast();
                      } catch (error) {
                        console.error("Failed to delete font:", error);
                        // Re-read the backend after any failure. This also heals
                        // the UI when an older backend reports an error after
                        // already deleting its database row.
                        const records = await refreshCustomFonts().catch(() => null);
                        await refresh().catch(() => {});
                        if (records && selectedCustomFontIsMissing(records)) {
                          setFontFamily("system");
                          await notifyReadingAssistanceSettingsChanged([
                            "font_family",
                            "marker_style_config",
                          ]).catch(() => {});
                        }
                        setFontError(t("settings.layout.fontDeleteFailed"));
                      } finally {
                        setFontBusy(false);
                      }
                    }}
                    className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-surface hover:text-danger-text disabled:cursor-not-allowed disabled:opacity-50 touch:size-11"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {fontError && (
            <p role="alert" className="mt-2 text-caption leading-4 text-danger-text">
              {fontError}
            </p>
          )}
        </div>
      )}
      {/* Font Size */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.fontSize")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.fontSizeHint")}</p>
        </div>
        <Stepper label={t("settings.layout.fontSize")} value={fontSize} onChange={setFontSize} {...numberRow("font_size", fontSize)} suffix="px" min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} />
      </div>
      {/* Shrink the font on narrow windows */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.narrowFontShrink")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.narrowFontShrinkHint")}</p>
        </div>
        <Toggle
          label={t("settings.layout.narrowFontShrink")}
          checked={narrowFontShrink}
          onChange={(v) => {
            setNarrowFontShrink(v);
            void persist({ narrow_font_shrink: String(v) }, { toast: true });
          }}
        />
      </div>
      {/* Line Spacing —— 默认「自动」，按脚本分（中文 1.8 / 西文 1.6）。数字
          框没法表达「自动」，所以自动态下它显示两个默认值之间的落点，右边挂
          一句说明；一旦手输数字就接管成具体值，再想回自动点行尾的链接。 */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.lineSpacing")}</p>
          <p className="text-caption text-text-muted mt-0.5">
            {isAutoLineSpacing(lineSpacing) ? t("settings.layout.lineSpacingAutoHint") : t("settings.layout.lineSpacingHint")}
          </p>
          {!isAutoLineSpacing(lineSpacing) && (
            <button
              type="button"
              className="mt-1 text-caption text-accent-text underline underline-offset-2"
              onClick={() => { setLineSpacing("auto"); void persist({ line_spacing: "auto" }, { toast: true }); }}
            >
              {t("settings.layout.lineSpacingUseAuto")}
            </button>
          )}
        </div>
        <Stepper
          label={t("settings.layout.lineSpacing")}
          value={isAutoLineSpacing(lineSpacing) ? AUTO_LINE_SPACING_THUMB : lineSpacing}
          onChange={setLineSpacing}
          onFocus={() => setFocusedNumberKey("line_spacing")}
          // 不能借 `numberRow`：它在 blur 时无条件写下渲染时的那个数字，而自动
          // 态渲染出来的是落点值。只是点进框里再点出去，就会把「自动」悄悄写成
          // 1.7。只有真的改成了数字才落盘。
          onBlur={() => {
            setFocusedNumberKey(null);
            if (!isAutoLineSpacing(lineSpacing)) void persist({ line_spacing: String(lineSpacing) });
          }}
          // A press leaves 自动 for a real number, so it is written like any other.
          onStep={(next) => void persist({ line_spacing: String(next) })}
          suffix="x"
          step={0.1}
          min={1}
          max={3}
        />
      </div>
      {/* Character Spacing */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.charSpacing")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.charSpacingHint")}</p>
        </div>
        <Stepper label={t("settings.layout.charSpacing")} value={charSpacing} onChange={setCharSpacing} {...numberRow("char_spacing", charSpacing)} suffix="%" min={-5} max={20} />
      </div>
      {/* Word Spacing */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.wordSpacing")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.wordSpacingHint")}</p>
        </div>
        <Stepper label={t("settings.layout.wordSpacing")} value={wordSpacing} onChange={setWordSpacing} {...numberRow("word_spacing", wordSpacing)} suffix="%" min={-10} max={50} />
      </div>
      {/* Margins */}
      <div className="settings-row border-y border-border-light py-4">
        <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.paragraph")}</p>
        <div className="mt-3 flex items-center justify-between gap-4">
          <div>
            <p className="text-callout font-medium text-text-primary">{t("settings.layout.justify")}</p>
            <p className="mt-0.5 text-caption text-text-muted">{t("settings.layout.justifyHint")}</p>
          </div>
          <Toggle label={t("settings.layout.justify")} checked={textJustification} onChange={(value) => {
            setTextJustification(value); void persist({ text_justification: String(value) }, { toast: true });
          }} />
        </div>
        <div className="mt-3 flex items-center justify-between gap-4">
          <div>
            <p className="text-callout font-medium text-text-primary">{t("settings.layout.firstLineIndent")}</p>
            <p className="mt-0.5 text-caption text-text-muted">{t("settings.layout.firstLineIndentHint")}</p>
          </div>
          <Toggle label={t("settings.layout.firstLineIndent")} checked={firstLineIndent} onChange={(value) => {
            const next = withFirstLineIndent(value, { paragraphSpacing, firstLineIndent });
            setFirstLineIndent(next.firstLineIndent);
            setParagraphSpacing(next.paragraphSpacing);
            void persist({
              first_line_indent: String(next.firstLineIndent),
              paragraph_spacing: next.paragraphSpacing,
            }, { toast: true });
          }} />
        </div>
        <div className="mt-3">
          <p className="text-callout font-medium text-text-primary">{t("settings.layout.paragraphSpacing")}</p>
          <div className="mt-2 grid grid-cols-5 gap-1 rounded-lg bg-bg-input p-1" role="group" aria-label={t("settings.layout.paragraphSpacing")}>
            {(["original", "none", "compact", "comfortable", "loose"] as const).map((value) => (
              <button key={value} type="button" aria-pressed={paragraphSpacing === value} onClick={() => {
                const next = withParagraphSpacing(value, { paragraphSpacing, firstLineIndent });
                setParagraphSpacing(next.paragraphSpacing);
                setFirstLineIndent(next.firstLineIndent);
                void persist({
                  paragraph_spacing: next.paragraphSpacing,
                  first_line_indent: String(next.firstLineIndent),
                }, { toast: true });
              }} className={`h-8 rounded-full text-caption touch:h-11 ${paragraphSpacing === value ? "bg-bg-surface font-medium text-text-primary shadow-sm" : "text-text-muted hover:text-text-primary"}`}>
                {t(`readerSettings.paragraphSpacing.${value}`)}
              </button>
            ))}
          </div>
          {paragraphSpacing === "original" && <p className="mt-1.5 text-caption text-text-muted">{t("settings.layout.publisherDefault")}</p>}
        </div>
        {/* 互斥说明。不禁用对方控件——禁用会读成「坏了」；直接改掉再解释一句，
            用户能看懂刚才发生了什么。 */}
        {paragraphStyleMode({ paragraphSpacing, firstLineIndent }) !== "neutral" && (
          <p className="mt-2 text-caption leading-[18px] text-text-muted">
            {t(paragraphStyleMode({ paragraphSpacing, firstLineIndent }) === "indent"
              ? "settings.layout.paragraphExclusive.indent"
              : "settings.layout.paragraphExclusive.spacing")}
          </p>
        )}
      </div>
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.margins")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.marginsHint")}</p>
        </div>
        <Stepper label={t("settings.layout.margins")} value={margins} onChange={setMargins} {...numberRow("margins", margins)} suffix="%" min={0} max={30} />
      </div>
      {/* 翻页与进度 — the five "set once and forget" rows Aa used to duplicate
          as per-book overrides. This section is now their only home; Aa keeps
          nothing of its own for any of them. */}
      <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.layout.groupPageFlow")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      {/* Default Page Flow */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.readingMode")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.readingModeHint")}</p>
        </div>
        <Select
          className={ROW_CONTROL_WIDTH}
          value={readingMode}
          onChange={(value) => {
            const next = value as ReadingMode;
            setReadingMode(next);
            void persist({ reading_mode: next }, { toast: true });
          }}
          options={[
            { value: "scrolling", label: t("readerSettings.scrolling") },
            { value: "paginated", label: t("readerSettings.pageTurning") },
          ]}
        />
      </div>
      {/* Default Page Layout */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.pageLayout")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.pageLayoutHint")}</p>
        </div>
        <Select
          className={ROW_CONTROL_WIDTH}
          value={pageLayout}
          onChange={(value) => {
            const next = value as "1" | "2";
            setPageLayout(next);
            void persist({ page_columns: next }, { toast: true });
          }}
          options={[
            { value: "1", label: t("readerSettings.singlePage") },
            { value: "2", label: t("readerSettings.twoPages") },
          ]}
        />
      </div>
      {/* Page-turn Animation */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.pageTurnAnimation")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.pageTurnAnimationHint")}</p>
        </div>
        <Select
          className={ROW_CONTROL_WIDTH}
          value={pageTurnAnimation}
          onChange={(value) => {
            const next = value as PageTurnAnimation;
            setPageTurnAnimation(next);
            void persist({ page_turn_animation: next }, { toast: true });
          }}
          options={[
            { value: "slide", label: t("readerSettings.animationSlide") },
            { value: "fade", label: t("readerSettings.animationFade") },
            { value: "cover", label: t("readerSettings.animationCover") },
            { value: "none", label: t("readerSettings.animationNone") },
          ]}
        />
      </div>
      {/* One-handed mode — phone tap zones only, so the row shows where the
          binding rows below hide: under a coarse pointer. A mouse reader has
          no tap zones to redirect, and offering the toggle there would promise
          a behavior the click never has. */}
      {coarsePointer && (
        <div className={SETTINGS_ROW}>
          <div className={SETTINGS_ROW_TEXT}>
            <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.oneHandMode")}</p>
            <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.oneHandModeHint")}</p>
          </div>
          <Toggle
            label={t("settings.layout.oneHandMode")}
            checked={oneHandMode}
            onChange={(v) => {
              setOneHandMode(v);
              void persist({ one_hand_mode: String(v) }, { toast: true });
            }}
          />
        </div>
      )}
      {/* Peek the contents from the left edge — a mouse gesture, so the row
          is shown only where there is a mouse to rest. */}
      {!coarsePointer && (
        <div className={SETTINGS_ROW}>
          <div className={SETTINGS_ROW_TEXT}>
            <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.edgePeek")}</p>
            <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.edgePeekHint")}</p>
          </div>
          <Toggle
            label={t("settings.layout.edgePeek")}
            checked={edgePeek}
            onChange={(v) => {
              setEdgePeek(v);
              void persist({ reader_edge_peek: String(v) }, { toast: true });
            }}
          />
        </div>
      )}
      {/* Previous-page and Next-page Control.
          Both rows are gone under a finger, and this is a gate rather than the
          "default, not a gate" treatment `menuShortcutsVisible` gives the menu
          shortcuts. The difference is that a hidden hint is still reachable —
          the toggle stays there — while these rows are not merely uninformative
          on touch but inoperable: `PageTurnBindingButton` records a binding from
          `keydown` and `mousedown` only, so tapping it opens a capture that no
          touch can ever close except by tapping it again. The hint said as much
          in words nobody on a phone can act on ("press a key, or any mouse
          button other than the left one"), which is how this was found.
          The trade this accepts: an iPad with a Magic Keyboard reports a coarse
          pointer, so it loses the ability to *re-bind* here. It keeps the
          bindings themselves — ←/→ still turn pages, because `usePageTurnInput`
          reads the stored setting and never asks what the pointer is. */}
      {!coarsePointer && (
      <>
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.previousPageBinding")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("readerSettings.pageTurnBindingsHint")}</p>
        </div>
        <PageTurnBindingButton
          direction="previous"
          value={previousPageBinding}
          active={capturingBinding === "previous"}
          onActivate={setCapturingBinding}
          onChange={(value) => {
            const swapsNext = value === nextPageBinding;
            const previous = previousPageBinding;
            setPreviousPageBinding(value);
            if (swapsNext) setNextPageBinding(previous);
            void persist(swapsNext
                ? { previous_page_binding: value, next_page_binding: previous }
                : { previous_page_binding: value }, { toast: true });
          }}
        />
      </div>
      {/* Next-page Control */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.nextPageBinding")}</p>
        </div>
        <PageTurnBindingButton
          direction="next"
          value={nextPageBinding}
          active={capturingBinding === "next"}
          onActivate={setCapturingBinding}
          onChange={(value) => {
            const swapsPrevious = value === previousPageBinding;
            const previous = nextPageBinding;
            setNextPageBinding(value);
            if (swapsPrevious) setPreviousPageBinding(previous);
            void persist(swapsPrevious
                ? { next_page_binding: value, previous_page_binding: previous }
                : { next_page_binding: value }, { toast: true });
          }}
        />
      </div>
      </>
      )}
      {/* Progress Display — a multi-select, not three independent toggles:
          the three displays are peers (all can be lit, or none), so the row
          reads better as chips than as a stack of on/off switches. */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.progressDisplay")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.progressDisplayHint")}</p>
        </div>
        <div className="flex flex-wrap justify-end gap-1.5 shrink-0">
          {(
            [
              { key: "chapter", labelKey: "readerSettings.chapterProgressAlways", checked: showChapterProgress, settingKey: "show_chapter_progress", setter: setShowChapterProgress },
              { key: "book", labelKey: "readerSettings.bookProgress", checked: showBookProgress, settingKey: "show_book_progress", setter: setShowBookProgress },
              { key: "pageNumbers", labelKey: "readerSettings.pageNumbers", checked: showPageNumbers, settingKey: "show_page_numbers", setter: setShowPageNumbers },
            ] as const
          ).map((chip) => (
            <button
              key={chip.key}
              type="button"
              aria-pressed={chip.checked}
              onClick={() => {
                const next = !chip.checked;
                chip.setter(next);
                void persist({ [chip.settingKey]: String(next) }, { toast: true });
              }}
              className={`h-8 rounded-full border px-3 text-caption font-medium transition-colors touch:h-11 ${
                chip.checked
                  ? "border-accent bg-accent-bg text-accent-text"
                  : "border-border text-text-secondary hover:border-accent/50"
              }`}
            >
              {t(chip.labelKey)}
            </button>
          ))}
        </div>
      </div>
      {/* 行为 — reading behavior that isn't about how a page looks. Moved in
          from 通用, which had nothing else in common with these two rows. */}
      <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.layout.groupBehavior")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      {/* Auto Save */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.reading.autoSave")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.reading.autoSaveHint")}</p>
        </div>
        <Toggle
          label={t("settings.reading.autoSave")}
          checked={autoSave}
          onChange={(v) => {
            setAutoSave(v);
            void persist({ auto_save: String(v) }, { toast: true });
          }}
        />
      </div>
      {/* Skip front matter on first open */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.reading.skipFrontMatter")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.reading.skipFrontMatterHint")}</p>
        </div>
        <Toggle
          label={t("settings.reading.skipFrontMatter")}
          checked={skipFrontMatter}
          onChange={(v) => {
            setSkipFrontMatter(v);
            void persist({ skip_front_matter: String(v) }, { toast: true });
          }}
        />
      </div>
      {/* 打开一本书时 — the open card's one master switch. The card's own
          "不再显示开书卡" button and this row write the same
          `book_open_card_enabled` key, so they never need to be told apart:
          `useSettings`'s shared change bus keeps them in sync on its own. */}
      <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.layout.groupOpenCard")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("bookOpenCard.settingsTitle")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("bookOpenCard.settingsBody")}</p>
          <p className="text-caption text-text-muted mt-1">
            {bookOpenCardEnabled ? t("bookOpenCard.settingsMetaOn") : t("bookOpenCard.settingsMetaOff")}
          </p>
        </div>
        <Toggle
          label={t("bookOpenCard.settingsTitle")}
          checked={bookOpenCardEnabled}
          onChange={(v) => {
            setBookOpenCardEnabled(v);
            void persist({ book_open_card_enabled: String(v) }, { toast: true });
          }}
        />
      </div>
      {/* 学习辅助 — Aa keeps its own jump-link to this same sub-page; this is
          the other entry point, for someone who never opened Aa at all. */}
      <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.layout.groupLearningAid")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      {/* Vocabulary assist has a sub-page of its own — style, density and a
          live preview do not fit a single row. */}
      <button
        type="button"
        onClick={() => setView("passiveVocab")}
        className="settings-row group flex min-h-[73px] py-3 w-full items-center justify-between gap-4 text-left md:min-h-[54px]"
      >
        <span className="min-w-0">
          <span className="block text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.passiveVocab.title")}</span>
          <span className="mt-0.5 block truncate text-caption text-text-muted">
            {formatPassiveVocabSummary(parsePassiveVocabSettings(settings), (key, params) => t(key, params))}
          </span>
        </span>
        <ChevronRight size={16} className="shrink-0 text-text-muted group-hover:text-text-primary" />
      </button>
      {/* 中英参杂 — English-book pregloss. Default off: it spends AI quota,
          which vocabulary assist above promises never to do. */}
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.reading.pregloss.title")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.reading.pregloss.hint")}</p>
        </div>
        <Toggle label={t("settings.reading.pregloss.title")} checked={preglossEnabled} onChange={setPregloss} />
      </div>
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.reading.sentenceGloss.title")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.reading.sentenceGloss.hint")}</p>
        </div>
        <Toggle label={t("settings.reading.sentenceGloss.title")} checked={sentenceGlossEnabled} onChange={setSentenceGloss} />
      </div>
      <div className={SETTINGS_ROW}>
        <div className={SETTINGS_ROW_TEXT}>
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.reading.weave.title")}</p>
          <p className="text-caption text-text-muted mt-0.5">{t("settings.reading.weave.hint")}</p>
        </div>
        <Toggle label={t("settings.reading.weave.title")} checked={weaveEnabled} onChange={setWeave} />
      </div>
      {/* The weave ceiling belongs to the switch above, so it only shows
          while weave is on. A stepper like vocabulary assist's limit. */}
      {weaveEnabled && (
        <div className="settings-row flex items-center justify-between gap-4 pb-3">
          <div className="min-w-0">
            <p className="text-body font-medium text-text-primary">{t("settings.reading.weave.limit", { percent: weavePercent })}</p>
            <p className="mt-0.5 text-caption leading-[17px] text-text-muted">{t("settings.reading.weave.limitHint")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-input p-1">
            <button
              type="button"
              onClick={() => setWeavePercent(weavePercent - 1)}
              disabled={weavePercent <= WEAVE_MIN_PERCENT}
              aria-label={t("settings.reading.weave.limitFewer")}
              title={t("settings.reading.weave.limitFewer")}
              className="flex size-[30px] items-center justify-center rounded-md text-text-secondary hover:bg-bg-surface hover:text-text-primary disabled:opacity-35 disabled:hover:bg-transparent"
            >
              <Minus size={14} />
            </button>
            <span
              role="status"
              aria-label={t("settings.reading.weave.limit", { percent: weavePercent })}
              className="min-w-[44px] text-center text-callout font-semibold text-text-primary tabular-nums"
            >
              {weavePercent}%
            </span>
            <button
              type="button"
              onClick={() => setWeavePercent(weavePercent + 1)}
              disabled={weavePercent >= WEAVE_MAX_PERCENT}
              aria-label={t("settings.reading.weave.limitMore")}
              title={t("settings.reading.weave.limitMore")}
              className="flex size-[30px] items-center justify-center rounded-md text-text-secondary hover:bg-bg-surface hover:text-text-primary disabled:opacity-35 disabled:hover:bg-transparent"
            >
              <Plus size={14} />
            </button>
          </div>
        </div>
      )}
      {/* Restore defaults — last row, because it undoes every row above it. */}
      <div className="border-t border-border-light">
        <div className={SETTINGS_ROW}>
          <div className={SETTINGS_ROW_TEXT}>
            <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">{t("settings.layout.restoreDefaults")}</p>
            <p className="text-caption text-text-muted mt-0.5">{t("settings.layout.restoreDefaultsHint")}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => { setRestoreError(null); setRestoreConfirm(true); }}>
            <RotateCcw size={13} />
            {t("settings.layout.restoreDefaultsAction")}
          </Button>
        </div>
        {restoreError && (
          <p role="alert" className="-mt-1 pb-3 text-caption leading-[18px] text-danger-text">
            {restoreError}
          </p>
        )}
      </div>
      <Presence>{restoreConfirm && (
        <ConfirmDialog
          title={t("settings.layout.restoreDefaultsConfirmTitle")}
          description={t("settings.layout.restoreDefaultsConfirmBody")}
          primaryLabel={t("settings.layout.restoreDefaultsAction")}
          primaryDisabled={restoreBusy}
          onPrimary={() => { void restoreReadingDefaults(); }}
          secondaryLabel={t("common.cancel")}
          onSecondary={() => { if (!restoreBusy) setRestoreConfirm(false); }}
        />
      )}</Presence>
    </div>
  );
}
