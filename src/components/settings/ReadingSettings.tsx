import { createSettingsSaveFeedback, runSettingsSave } from "./settings-save-feedback";
import { Presence } from "../presence";
import { useCallback, useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, Download, Minus, Plus, RotateCcw, Trash2 } from "../icons.ts";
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
import { SETTINGS_ROW, ROW_CONTROL_WIDTH, type SettingsProps } from "./types";
import Row, { SettingsGroup } from "./SettingsRow";
import ReadingAidRows from "./ReadingAidRows";
import Chip from "../ui/Chip";
import Segmented from "../ui/Segmented";
import { useAiConfigured } from "../onboarding/ai-configured";
import { platform } from "../../services/platform";
import {
  PageTurnBindingButton,
  type BindingDirection,
  type PageTurnAnimation,
  type ParagraphSpacing,
  type ReadingMode,
  type ScrollChapterJoin,
} from "../ReaderSettings";
import { PAGE_TURN_ANIMATIONS } from "../../pages/reader/useReaderSettingsSync";
import { pageTurnAnimationOptions, scrollChapterJoinOptions } from "../reading-mode-options";
import { DEFAULT_NEXT_PAGE_BINDING, DEFAULT_PREVIOUS_PAGE_BINDING } from "../reader-bindings";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import PassiveVocabSettings from "./PassiveVocabSettings";
import type { PassiveVocabPreviewState } from "./PassiveVocabPreview";
import { parsePassiveVocabSettings } from "../passive-vocab";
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
    checkClass: "text-accent-text",
  },
  {
    value: "paper",
    labelKey: "readerSettings.themeSepia",
    swatchClass: "bg-reader-paper-bg",
    checkClass: "text-accent-text",
  },
  {
    value: "eye-care-green",
    labelKey: "readerSettings.themeEyeCareGreen",
    swatchClass: "border border-reader-original-border",
    checkClass: "text-accent-text",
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
    checkClass: "text-accent-text",
  },
];

const CUSTOM_THEME_PRESETS = ["#F4E6C7", "#DDE8D8", "#DDE7F1", "#E7DDEC", "#D8D9DC"] as const;

/** The three tabs 阅读 is split into (docs/impls/settings-redesign.md, 包 C). */
export type ReadingTab = "typography" | "paging" | "aids";

/** Which tab a view of the `reading` section belongs to. 生词辅助's sub-page sits under 阅读辅助. */
function readingTabOf(view: SettingsView | undefined): ReadingTab {
  if (view === "paging") return "paging";
  if (view === "aids" || view === "passiveVocab") return "aids";
  return "typography";
}

interface ReadingSettingsProps extends SettingsProps {
  /** The tab on screen; a deep link to `passiveVocab` lands on its sub-page. */
  initialView?: SettingsView;
  /** 阅读辅助's 「去配置」 when no AI service is set up. */
  onConfigureAi?: () => void;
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
  onConfigureAi,
  onPassiveVocabPreviewChange,
  onSubPageChange,
}: ReadingSettingsProps) {
  const { t } = useTranslation();
  const tab = readingTabOf(initialView);
  const [subPage, setSubPage] = useState<"passiveVocab" | null>(initialView === "passiveVocab" ? "passiveVocab" : null);
  const aiConfigured = useAiConfigured();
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
  const [scrollChapterJoin, setScrollChapterJoin] = useState<ScrollChapterJoin>("continuous");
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
          if ((PAGE_TURN_ANIMATIONS as readonly string[]).includes(values.page_turn_animation)) {
            setPageTurnAnimation(values.page_turn_animation as PageTurnAnimation);
          }
          if (values.scroll_chapter_join === "continuous" || values.scroll_chapter_join === "pause") {
            setScrollChapterJoin(values.scroll_chapter_join);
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

  // A deep link opens the sub-page; moving to another tab leaves it.
  useEffect(() => {
    setSubPage(initialView === "passiveVocab" ? "passiveVocab" : null);
  }, [initialView]);

  useEffect(() => {
    onSubPageChange?.(subPage ? () => setSubPage(null) : null);
  }, [onSubPageChange, subPage]);

  useEffect(() => () => onSubPageChange?.(null), [onSubPageChange]);

  if (subPage === "passiveVocab") {
    return (
      <PassiveVocabSettings
        settings={settings}
        loading={loading}
        refresh={refresh}
        save={save}
        saveBulk={saveBulk}
        showSavedToast={showSavedToast}
        onBack={() => setSubPage(null)}
        onPreviewChange={onPassiveVocabPreviewChange}
      />
    );
  }

  const paragraphMode = paragraphStyleMode({ paragraphSpacing, firstLineIndent });
  const paragraphSpacingHint = paragraphMode === "indent"
    ? t("settings.layout.paragraphExclusive.indent")
    : paragraphMode === "spacing"
      ? t("settings.layout.paragraphExclusive.spacing")
      : paragraphSpacing === "original" ? t("settings.layout.publisherDefault") : undefined;

  const restoreDialog = (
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
  );

  if (tab === "paging") {
    return (
      <div>
        <SettingsGroup>
          <Row
            title={t("settings.layout.readingMode")}
            control={(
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
            )}
          />
          <Row
            title={t("settings.layout.pageLayout")}
            hint={t("settings.layout.pageLayoutHint")}
            control={(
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
            )}
          />
          {readingMode === "paginated" ? (
            <Row
              title={t("settings.layout.pageTurnAnimation")}
              control={(
                <Select
                  className={ROW_CONTROL_WIDTH}
                  value={pageTurnAnimation}
                  onChange={(value) => {
                    const next = value as PageTurnAnimation;
                    setPageTurnAnimation(next);
                    void persist({ page_turn_animation: next }, { toast: true });
                  }}
                  options={pageTurnAnimationOptions(t)}
                />
              )}
            />
          ) : (
            <Row
              title={t("readerSettings.chapterJoin")}
              control={(
                <Select
                  className={ROW_CONTROL_WIDTH}
                  value={scrollChapterJoin}
                  onChange={(value) => {
                    const next = value as ScrollChapterJoin;
                    setScrollChapterJoin(next);
                    void persist({ scroll_chapter_join: next }, { toast: true });
                  }}
                  options={scrollChapterJoinOptions(t)}
                />
              )}
            />
          )}
          {/* One-handed mode — phone tap zones only, so the row shows where the
              binding rows below hide: under a coarse pointer. A mouse reader has
              no tap zones to redirect. */}
          {coarsePointer && (
            <Row
              title={t("settings.layout.oneHandMode")}
              hint={t("settings.layout.oneHandModeHint")}
              control={(
                <Toggle
                  label={t("settings.layout.oneHandMode")}
                  checked={oneHandMode}
                  onChange={(v) => {
                    setOneHandMode(v);
                    void persist({ one_hand_mode: String(v) }, { toast: true });
                  }}
                />
              )}
            />
          )}
          {/* Peek the contents from the left edge — a mouse gesture, so the row
              is shown only where there is a mouse to rest. */}
          {!coarsePointer && (
            <Row
              title={t("settings.layout.edgePeek")}
              control={(
                <Toggle
                  label={t("settings.layout.edgePeek")}
                  checked={edgePeek}
                  onChange={(v) => {
                    setEdgePeek(v);
                    void persist({ reader_edge_peek: String(v) }, { toast: true });
                  }}
                />
              )}
            />
          )}
        </SettingsGroup>
        {/* Previous-page and Next-page Control. Both rows are gone under a
            finger: `PageTurnBindingButton` records a binding from `keydown` and
            `mousedown` only, so on touch it would open a capture nothing can
            close. An iPad with a Magic Keyboard reports a coarse pointer and
            loses re-binding here, but keeps the bindings themselves —
            `usePageTurnInput` reads the stored setting and never asks what the
            pointer is. */}
        {!coarsePointer && (
          <SettingsGroup label={t("settings.layout.groupKeys")} footnote={t("readerSettings.pageTurnBindingsHint")}>
            <Row
              title={t("settings.layout.previousPageBinding")}
              control={(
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
              )}
            />
            <Row
              title={t("settings.layout.nextPageBinding")}
              control={(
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
              )}
            />
          </SettingsGroup>
        )}
        <SettingsGroup label={t("settings.layout.groupProgress")}>
          {/* Progress Display — a multi-select: the three displays are peers
              (all can be lit, or none), so chips rather than three switches. */}
          <Row
            stacked
            title={t("settings.layout.progressDisplay")}
            control={(
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("settings.layout.progressDisplay")}>
                {(
                  [
                    { key: "chapter", labelKey: "readerSettings.chapterProgressAlways", checked: showChapterProgress, settingKey: "show_chapter_progress", setter: setShowChapterProgress },
                    { key: "book", labelKey: "readerSettings.bookProgress", checked: showBookProgress, settingKey: "show_book_progress", setter: setShowBookProgress },
                    { key: "pageNumbers", labelKey: "readerSettings.pageNumbers", checked: showPageNumbers, settingKey: "show_page_numbers", setter: setShowPageNumbers },
                  ] as const
                ).map((chip) => (
                  <Chip
                    key={chip.key}
                    label={t(chip.labelKey)}
                    selected={chip.checked}
                    onChange={(next) => {
                      chip.setter(next);
                      void persist({ [chip.settingKey]: String(next) }, { toast: true });
                    }}
                  />
                ))}
              </div>
            )}
          />
          <Row
            title={t("settings.reading.autoSave")}
            control={(
              <Toggle
                label={t("settings.reading.autoSave")}
                checked={autoSave}
                onChange={(v) => {
                  setAutoSave(v);
                  void persist({ auto_save: String(v) }, { toast: true });
                }}
              />
            )}
          />
          <Row
            title={t("settings.reading.skipFrontMatter")}
            hint={t("settings.reading.skipFrontMatterShort")}
            control={(
              <Toggle
                label={t("settings.reading.skipFrontMatter")}
                checked={skipFrontMatter}
                onChange={(v) => {
                  setSkipFrontMatter(v);
                  void persist({ skip_front_matter: String(v) }, { toast: true });
                }}
              />
            )}
          />
        </SettingsGroup>
      </div>
    );
  }

  if (tab === "aids") {
    return (
      <div>
        <ReadingAidRows
          values={{
            bookOpenCard: bookOpenCardEnabled,
            pregloss: preglossEnabled,
            sentenceGloss: sentenceGlossEnabled,
            weave: weaveEnabled,
          }}
          onChange={(key, enabled) => {
            if (key === "pregloss") setPregloss(enabled);
            else if (key === "sentenceGloss") setSentenceGloss(enabled);
            else if (key === "weave") setWeave(enabled);
            else {
              setBookOpenCardEnabled(enabled);
              void persist({ book_open_card_enabled: String(enabled) }, { toast: true });
            }
          }}
          aiConfigured={aiConfigured}
          onConfigureAi={onConfigureAi}
          vocabRow={(
            // Vocabulary assist has a sub-page of its own — style, density and
            // a live preview do not fit a single row.
            <button
              type="button"
              onClick={() => setSubPage("passiveVocab")}
              className={`${SETTINGS_ROW} group w-full cursor-pointer text-left`}
            >
              <span className="settings-title max-md:flex-[1_1_12rem]">{t("settings.passiveVocab.title")}</span>
              <span className="flex shrink-0 items-center gap-1 text-body text-text-muted group-hover:text-text-primary">
                {t(parsePassiveVocabSettings(settings).enabled ? "settings.passiveVocab.summaryOn" : "settings.passiveVocab.summaryOff")}
                <ChevronRight size={15} />
              </span>
              <span className="settings-hint">{t("settings.readingAids.vocabHint")}</span>
            </button>
          )}
          weaveExtra={(
            // The weave ceiling belongs to the switch above, so it only shows
            // while weave is on.
            <Row
              title={t("settings.reading.weave.limitTitle")}
              hint={t("settings.reading.weave.limitShort")}
              control={(
                <div className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-input p-1">
                  <button
                    type="button"
                    onClick={() => setWeavePercent(weavePercent - 1)}
                    disabled={weavePercent <= WEAVE_MIN_PERCENT}
                    aria-label={t("settings.reading.weave.limitFewer")}
                    title={t("settings.reading.weave.limitFewer")}
                    className="flex size-[30px] items-center justify-center rounded-md text-text-secondary hover:bg-bg-surface hover:text-text-primary disabled:opacity-35 disabled:hover:bg-transparent touch:size-11"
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
                    className="flex size-[30px] items-center justify-center rounded-md text-text-secondary hover:bg-bg-surface hover:text-text-primary disabled:opacity-35 disabled:hover:bg-transparent touch:size-11"
                  >
                    <Plus size={14} />
                  </button>
                </div>
              )}
            />
          )}
        />
      </div>
    );
  }

  // 排版 — everything about how a page of text looks.
  return (
    <div>
      <SettingsGroup>
        {/* The swatch row is the widest control in Settings, so it stacks
            under its title on every width. */}
        <Row
          stacked
          title={t("settings.layout.theme")}
          control={(
            <div className="grid grid-cols-6 gap-1 max-md:w-full">
              {READER_THEME_OPTIONS.map((theme) => (
                <button
                  key={theme.value}
                  type="button"
                  aria-pressed={readerTheme === theme.value}
                  onClick={() => {
                    setReaderTheme(theme.value);
                    void persist({ reader_theme: theme.value }, { toast: true });
                  }}
                  className="w-[44px] flex flex-col items-center gap-1.5 cursor-pointer justify-self-center"
                >
                  <span
                    className={`size-8 rounded-full ${theme.swatchClass} flex items-center justify-center ${
                      // selection-exempt: a colour swatch is the one place selection is a ring (S1).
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
          )}
        >
          {readerTheme === "custom" && (
            <div className="pt-2">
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
        </Row>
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
      </SettingsGroup>
      <SettingsGroup label={t("settings.layout.groupFonts")}>
        <Row
          title={t("settings.layout.fontFamily")}
          control={(
            <Select
              className={ROW_CONTROL_WIDTH}
              value={fontFamily}
              onChange={(v) => { setFontFamily(v); void persist({ font_family: v }, { toast: true }); }}
              options={fontOptions}
            />
          )}
        />
        {/* 中文字体 —— 和西文分开选。CSS 的字体匹配是逐字符的，一条链里排在
            通用关键字前面的中文字族会抢走它能渲染的西文字符，所以两边必须各自
            成链，不能共用一个下拉。 */}
        <Row
          title={t("settings.layout.cjkFontFamily")}
          control={(
            <Select
              className={ROW_CONTROL_WIDTH}
              value={cjkFontFamily}
              onChange={(v) => { setCjkFontFamily(v); void persist({ cjk_font_family: v }, { toast: true }); }}
              options={getReaderCjkFontOptions(t)}
            />
          )}
        />
        <EnhancedFontSettings />
        {/* Importing needs a native file picker. Without one there is no way to
            put a font here, so the row goes rather than leaving a list that can
            only ever be empty. Fonts already chosen stay selectable above. */}
        {platform.hasFontImport && (
          <Row
            title={t("settings.layout.customFonts")}
            hint={t("settings.layout.customFontsShort")}
            control={(
              <Button
                variant="secondary"
                size="sm"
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
              >
                <Download size={13} />
                {t("settings.layout.importFonts")}
              </Button>
            )}
          >
            {(customFonts.length > 0 || fontError) && (
              <div className="settings-row-extra pb-1">
                {customFonts.length > 0 && (
                  <div className="space-y-1.5">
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
                              // Re-read the backend after any failure. This also
                              // heals the UI when an older backend reports an
                              // error after already deleting its database row.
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
          </Row>
        )}
      </SettingsGroup>
      <SettingsGroup label={t("settings.layout.groupText")}>
        <Row
          title={t("settings.layout.fontSize")}
          control={<Stepper label={t("settings.layout.fontSize")} value={fontSize} onChange={setFontSize} {...numberRow("font_size", fontSize)} suffix="px" min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} />}
        />
        <Row
          title={t("settings.layout.narrowFontShrink")}
          control={(
            <Toggle
              label={t("settings.layout.narrowFontShrink")}
              checked={narrowFontShrink}
              onChange={(v) => {
                setNarrowFontShrink(v);
                void persist({ narrow_font_shrink: String(v) }, { toast: true });
              }}
            />
          )}
        />
        {/* Line Spacing —— 默认「自动」，按脚本分（中文 1.8 / 西文 1.6）。数字
            框没法表达「自动」，所以自动态下它显示两个默认值之间的落点，提示行说
            明；一旦手输数字就接管成具体值，再想回自动点提示行里的链接。 */}
        <Row
          title={t("settings.layout.lineSpacing")}
          hint={isAutoLineSpacing(lineSpacing) ? t("settings.layout.lineSpacingAutoHint") : (
            <button
              type="button"
              className="text-accent-text underline underline-offset-2"
              onClick={() => { setLineSpacing("auto"); void persist({ line_spacing: "auto" }, { toast: true }); }}
            >
              {t("settings.layout.lineSpacingUseAuto")}
            </button>
          )}
          control={(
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
          )}
        />
        <Row
          title={t("settings.layout.charSpacing")}
          control={<Stepper label={t("settings.layout.charSpacing")} value={charSpacing} onChange={setCharSpacing} {...numberRow("char_spacing", charSpacing)} suffix="%" min={-5} max={20} />}
        />
        <Row
          title={t("settings.layout.wordSpacing")}
          control={<Stepper label={t("settings.layout.wordSpacing")} value={wordSpacing} onChange={setWordSpacing} {...numberRow("word_spacing", wordSpacing)} suffix="%" min={-10} max={50} />}
        />
      </SettingsGroup>
      <SettingsGroup label={t("settings.layout.paragraph")}>
        <Row
          title={t("settings.layout.justify")}
          control={(
            <Toggle label={t("settings.layout.justify")} checked={textJustification} onChange={(value) => {
              setTextJustification(value); void persist({ text_justification: String(value) }, { toast: true });
            }} />
          )}
        />
        <Row
          title={t("settings.layout.firstLineIndent")}
          control={(
            <Toggle label={t("settings.layout.firstLineIndent")} checked={firstLineIndent} onChange={(value) => {
              const next = withFirstLineIndent(value, { paragraphSpacing, firstLineIndent });
              setFirstLineIndent(next.firstLineIndent);
              setParagraphSpacing(next.paragraphSpacing);
              void persist({
                first_line_indent: String(next.firstLineIndent),
                paragraph_spacing: next.paragraphSpacing,
              }, { toast: true });
            }} />
          )}
        />
        {/* 互斥说明放在提示行。不禁用对方控件——禁用会读成「坏了」；直接改掉
            再解释一句，用户能看懂刚才发生了什么。 */}
        <Row
          stacked
          title={t("settings.layout.paragraphSpacing")}
          hint={paragraphSpacingHint}
          control={(
            <Segmented
              fill
              label={t("settings.layout.paragraphSpacing")}
              value={paragraphSpacing}
              onChange={(value) => {
                const next = withParagraphSpacing(value, { paragraphSpacing, firstLineIndent });
                setParagraphSpacing(next.paragraphSpacing);
                setFirstLineIndent(next.firstLineIndent);
                void persist({
                  paragraph_spacing: next.paragraphSpacing,
                  first_line_indent: String(next.firstLineIndent),
                }, { toast: true });
              }}
              options={(["original", "none", "compact", "comfortable", "loose"] as const).map((value) => ({
                value,
                label: t(`readerSettings.paragraphSpacing.${value}`),
              }))}
            />
          )}
        />
        <Row
          title={t("settings.layout.margins")}
          control={<Stepper label={t("settings.layout.margins")} value={margins} onChange={setMargins} {...numberRow("margins", margins)} suffix="%" min={0} max={30} />}
        />
      </SettingsGroup>
      {/* Restore defaults — last, because it undoes every row above it. A quiet
          text button: it is rarely wanted and asks before doing anything. */}
      <div className="mt-2 flex flex-col items-end gap-1 px-1">
        <button
          type="button"
          onClick={() => { setRestoreError(null); setRestoreConfirm(true); }}
          className="flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-caption font-medium text-text-muted hover:text-text-primary touch:min-h-11"
        >
          <RotateCcw size={12} />
          {t("settings.layout.restoreDefaultsLink")}
        </button>
        {restoreError && (
          <p role="alert" className="text-caption leading-[18px] text-danger-text">
            {restoreError}
          </p>
        )}
      </div>
      {restoreDialog}
    </div>
  );
}
