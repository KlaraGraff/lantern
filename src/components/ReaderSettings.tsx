import { useState, useRef, useEffect, useCallback, useLayoutEffect, memo, type ReactNode } from "react";
import { PresenceLayer, usePresence } from "./presence";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Keyboard,
  MousePointer2,
  Search,
  Trash2,
} from "./icons.ts";
import Toggle from "./ui/Toggle";
import { useIsNarrow } from "../hooks/useIsNarrow";
import BottomSheet from "./ui/BottomSheet";
import type { PassiveVocabSettings } from "./passive-vocab";
import Select from "./ui/Select";
import Segmented from "./ui/Segmented";
import { pageTurnAnimationOptions, scrollChapterJoinOptions } from "./reading-mode-options";
import {
  bindingFromKeyboardEvent,
  bindingFromMouseEvent,
  formatPageTurnBinding,
} from "./reader-bindings";
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  getReaderFontOptions,
  getReaderThemes,
  type ReaderCapabilities,
  type ReaderFont,
  type ReaderBackground,
  type ReaderCustomTheme,
  type ReaderTheme,
} from "./reader-settings";
import { getReaderCjkFontOptions } from "./reader-cjk-font-options";
import {
  AUTO_LINE_SPACING_THUMB,
  isAutoLineSpacing,
  paragraphStyleMode,
  withFirstLineIndent,
  withParagraphSpacing,
  type LineSpacing,
} from "./reader-paragraph-settings";
import {
  filterReaderSettingConflicts,
  isPendingUndoActionable,
  overriddenStateKeys,
  perBookSettingKeys,
  promotableRows,
  promotionToastLabel,
  toggleVisibleConflictSelection,
  type PendingReaderSettingsUndo,
  type PerBookOverrideKey,
  type PerBookReaderSettings,
  type ReaderSettingConflict,
  type ReaderSettingsPromotionUndo,
} from "../pages/reader/reader-settings-scope";
import {
  resolveReaderSettingsPlacement,
  type PlacementRect,
} from "../pages/reader/reader-settings-placement";
import Spinner from "./ui/Spinner";

const sliderClass =
  "w-full h-1 cursor-pointer appearance-none rounded-full bg-border [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-bg-surface [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-border [&::-webkit-slider-thumb]:shadow-sm";

export type ReadingMode = "scrolling" | "paginated";
export type PageColumns = 1 | 2;
export type PageTurnAnimation = "none" | "slide" | "fade" | "cover" | "book" | "vertical";
/** Scrolled flow at a chapter's end: run straight on, or want a firmer push. */
export type ScrollChapterJoin = "continuous" | "pause";
export type ParagraphSpacing = "original" | "none" | "compact" | "comfortable" | "loose";

export interface ReaderSettingsState {
  theme: ReaderTheme;
  customTheme: ReaderCustomTheme;
  /** Global only, and local to this device — see `ReaderBackground`. */
  background: ReaderBackground | null;
  /** 西文字体。中文字符不走它——见 `cjkFont`。 */
  font: ReaderFont;
  /**
   * 中文字体，和西文字体分开选。
   *
   * CSS 的字体匹配是逐字符的：一条 `Georgia, "Songti SC", serif` 的字体链，在
   * 一台没装 Georgia 却装了宋体的机器上，拉丁字母会掉进宋体自带的西文字形，
   * 而不是掉到 `serif`。所以中西文必须各自成链、用 `unicode-range` 隔离，
   * 而不是共用一个下拉。
   *
   * 全局设置，没有 per-book 行：换中文字体不是「这本书要这样」的决定。
   */
  cjkFont: string;
  fontSize: number; // px
  narrowFontShrink: boolean; // shrink the rendered size when the column is too narrow
  readingMode: ReadingMode;
  pageColumns: PageColumns; // 1 = single page, 2 = two pages side by side
  pageTurnAnimation: PageTurnAnimation;
  scrollChapterJoin: ScrollChapterJoin;
  showChapterProgress: boolean;
  showBookProgress: boolean;
  showPageNumbers: boolean;
  previousPageBinding: string;
  nextPageBinding: string;
  /**
   * 行距倍数，`"auto"` 表示按脚本走默认值（中文 1.8 / 西文 1.6，见
   * `reader-paragraph-settings.ts`）。新装默认 `"auto"`。
   */
  lineSpacing: LineSpacing;
  charSpacing: number; // percentage, 0 = normal
  wordSpacing: number; // percentage, 0 = normal
  textJustification: boolean;
  paragraphSpacing: ParagraphSpacing;
  firstLineIndent: boolean;
  margins: number; // percentage of the available reading width
  showLookupMarkers: boolean;
  /** Global only: when on, a lookup mark never thins out, whatever the backend says. */
  lookupMarkersNeverFade: boolean;
  showNewVocabMarkers: boolean;
  showLearningMarkers: boolean;
  chapterEndReviewHint: boolean;
  bookFinishedHint: boolean;
}

/**
 * The panel's two shapes.
 *
 * Wide: the anchored popover it has always been, 320px hanging off the toolbar
 * button, placed around the text column by `resolveReaderSettingsPlacement`.
 *
 * Narrow: the reader's bottom sheet (`BottomSheet` with detents), the same as
 * its four other panels — the page stays visible above it, which is the point
 * of adjusting typography.
 */
const POPOVER_CLASS =
  "fixed z-50 flex w-[320px] max-w-[calc(100dvw-16px)] flex-col overflow-hidden surface-panel bg-bg-surface";

interface ReaderSettingsProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  settings: ReaderSettingsState;
  globalSettings: ReaderSettingsState;
  onSettingsChange: (settings: ReaderSettingsState) => void;
  capabilities: ReaderCapabilities;
  onClearLookupMarks?: () => Promise<void>;
  bookId?: string;
  bookOverrides?: PerBookReaderSettings;
  onRestoreBookOverrides?: (keys: string[]) => Promise<Record<string, string>>;
  onUndoRestoreBookOverrides?: (values: Record<string, string>) => Promise<void>;
  /**
   * Promotes this book's overrides. `onUndoAvailable` fires — before the promise
   * settles — with everything the promotion displaced, and only when there is
   * something to put back; it is the sole source of the undo payload, which
   * exists nowhere else once the transaction commits.
   */
  onPromoteBookOverrides?: (
    selectedBookIds: string[],
    onUndoAvailable?: (undo: ReaderSettingsPromotionUndo) => void,
  ) => Promise<Record<string, string>>;
  onUndoPromoteBookOverrides?: (undo: ReaderSettingsPromotionUndo) => Promise<void>;
  passiveVocab?: PassiveVocabSettings;
  passiveVocabAvailable?: boolean;
  onPassiveVocabChange?: (enabled: boolean) => void;
  onOpenPassiveVocabSettings?: () => void;
  /**
   * The bounding box of the text on screen, in window coordinates, or null when
   * nothing measurable is rendered. Called once per open — see
   * `resolveReaderSettingsPlacement` for why it must not be re-read live.
   */
  measureTextRect?: () => PlacementRect | null;
}

export type BindingDirection = "previous" | "next";

export function PageTurnBindingButton({
  direction,
  value,
  active,
  onActivate,
  onChange,
}: {
  direction: BindingDirection;
  value: string;
  active: boolean;
  onActivate: (direction: BindingDirection | null) => void;
  onChange: (value: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const suppressContextMenuUntilRef = useRef(0);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Cancelling the capture is a layer of its own: stop here so the same
        // keypress does not also close the popover or the settings modal that
        // this button is sitting in.
        event.preventDefault();
        event.stopPropagation();
        onActivate(null);
        return;
      }
      const binding = bindingFromKeyboardEvent(event);
      if (!binding) return;
      event.preventDefault();
      event.stopPropagation();
      onChange(binding);
      onActivate(null);
    };
    const onMouseDown = (event: MouseEvent) => {
      const binding = bindingFromMouseEvent(event);
      if (!binding) return;
      if (event.button === 2) suppressContextMenuUntilRef.current = Date.now() + 800;
      event.preventDefault();
      event.stopPropagation();
      onChange(binding);
      onActivate(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [active, onActivate, onChange]);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (!active && Date.now() > suppressContextMenuUntilRef.current) return;
      suppressContextMenuUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => window.removeEventListener("contextmenu", onContextMenu, true);
  }, [active]);

  // Height and type grow under `touch:`; the 92px width floor does not. A phone
  // shows this row at 390px with the setting's label and hint beside it, and
  // widening the button is what starts squeezing that text.
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => onActivate(active ? null : direction)}
      className={`inline-flex h-8 min-w-[92px] shrink-0 items-center justify-center gap-1.5 rounded-full border px-2 text-caption font-medium transition-colors touch:h-11 touch:text-body ${
        active
          ? "border-accent bg-accent-bg text-accent-text"
          : "border-border bg-bg-input text-text-secondary hover:border-accent/50"
      }`}
    >
      {value.startsWith("mouse:") ? <MousePointer2 size={13} /> : <Keyboard size={13} />}
      <span>{active ? t("readerSettings.pressBinding") : formatPageTurnBinding(value, i18n.language)}</span>
    </button>
  );
}

function ReaderSettings({
  open,
  onClose,
  anchorRef,
  settings,
  globalSettings,
  onSettingsChange,
  capabilities,
  onClearLookupMarks,
  bookId,
  bookOverrides = {},
  onRestoreBookOverrides,
  onUndoRestoreBookOverrides,
  onPromoteBookOverrides,
  onUndoPromoteBookOverrides,
  passiveVocab,
  passiveVocabAvailable = false,
  onPassiveVocabChange,
  onOpenPassiveVocabSettings,
  measureTextRect,
}: ReaderSettingsProps) {
  const { t } = useTranslation();
  const isNarrow = useIsNarrow();
  const popoverRef = useRef<HTMLDivElement>(null);
  const textRectRef = useRef<PlacementRect | null>(null);
  const [position, setPosition] = useState({ top: 0, right: 8, maxHeight: 0 });
  const [clearLookupConfirm, setClearLookupConfirm] = useState(false);
  const [clearLookupBusy, setClearLookupBusy] = useState(false);
  const [clearLookupError, setClearLookupError] = useState(false);
  const [capturingBinding, setCapturingBinding] = useState<BindingDirection | null>(null);
  const [scopeView, setScopeView] = useState<"main" | "manage" | "confirm" | "choose">("main");
  const [scopeBusy, setScopeBusy] = useState(false);
  const [scopeError, setScopeError] = useState(false);
  const [conflicts, setConflicts] = useState<ReaderSettingConflict[]>([]);
  const [conflictQuery, setConflictQuery] = useState("");
  const [selectedConflictIds, setSelectedConflictIds] = useState<Set<string>>(() => new Set());
  // One slot for both undoable scope actions — see `PendingReaderSettingsUndo`.
  const [pendingUndo, setPendingUndo] = useState<PendingReaderSettingsUndo | null>(null);
  // The toast lives in the main view, where `scopeError` is never rendered, so
  // a failed undo needs a message of its own or it disappears entirely.
  const [undoError, setUndoError] = useState<string | null>(null);

  useLayoutEffect(() => {
    // Narrow renders the sheet, which is `inset-0` and has nothing to place.
    // Measuring anyway would force a layout of the book's text column on every
    // open for a number nothing reads.
    if (!open || isNarrow) {
      textRectRef.current = null;
      return;
    }
    // Measured once, on open, and held until close. Every typography control in
    // this panel changes the column width, so re-measuring would move the panel
    // out from under the slider the user is dragging.
    textRectRef.current = measureTextRect?.() ?? null;
    const updatePosition = () => {
      if (!anchorRef.current) return;
      const { top, right, maxHeight } = resolveReaderSettingsPlacement({
        anchor: anchorRef.current.getBoundingClientRect(),
        text: textRectRef.current,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      setPosition({ top, right, maxHeight });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [open, isNarrow, anchorRef, measureTextRect]);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: PointerEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        anchorRef.current &&
        !anchorRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", handleClick);
    return () => document.removeEventListener("pointerdown", handleClick);
  }, [open, onClose, anchorRef]);

  // Escape, layered outermost first, so one keypress never collapses two
  // layers. Above this handler and handled by their own owners:
  //   · a modal dialog (settings modal, ConfirmDialog) opened over the popover
  //     — the guard below leaves Escape to it;
  //   · an open `Select` dropdown, which OptionMenu closes and stops;
  //   · a page-turn binding waiting for a key, which PageTurnBindingButton
  //     cancels and stops — the `capturingBinding` check is belt and braces.
  // Then, here: the clear-marks confirmation, the scope sub-views, the popover.
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Never steal Escape from a dialog layered above us. On the narrow layout
      // this panel *is* such a dialog, so it has to be excluded — matching any
      // modal dialog made Escape a no-op on a phone.
      const layered = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]'));
      if (layered.some((dialog) => !popoverRef.current?.contains(dialog))) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.isContentEditable)
      ) return;
      if (capturingBinding) return;
      event.preventDefault();
      if (clearLookupConfirm) {
        // Mid-delete the cancel button is disabled; Escape matches it.
        if (clearLookupBusy) return;
        setClearLookupConfirm(false);
        setClearLookupError(false);
        return;
      }
      if (scopeView !== "main") {
        if (scopeBusy) return;
        setScopeError(false);
        // Same one-step-back walk as the header's chevron.
        setScopeView(scopeView === "manage" ? "main" : scopeView === "confirm" ? "manage" : "confirm");
        return;
      }
      onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [
    open,
    onClose,
    capturingBinding,
    clearLookupConfirm,
    clearLookupBusy,
    scopeView,
    scopeBusy,
  ]);

  // Auto-dismiss, same duration as the reader's own toast (`readerToast` in
  // `Reader.tsx`). Paused while `scopeBusy` — an undo in flight must not have
  // its toast (and the error message it might still need to show) vanish out
  // from under it — and restarted once the retry settles. The click-to-undo
  // path clears `pendingUndo` on its own success, at which point this effect's
  // cleanup drops the timer with nothing new to schedule.
  useEffect(() => {
    if (!pendingUndo || !isPendingUndoActionable(pendingUndo) || scopeBusy) return;
    const timer = window.setTimeout(() => setPendingUndo(null), 3500);
    return () => window.clearTimeout(timer);
  }, [pendingUndo, scopeBusy]);

  useEffect(() => {
    if (open) return;
    setClearLookupConfirm(false);
    setClearLookupError(false);
    setCapturingBinding(null);
    setScopeView("main");
    setScopeError(false);
    setUndoError(null);
    setConflictQuery("");
    setSelectedConflictIds(new Set());
  }, [open]);

  const update = useCallback((partial: Partial<ReaderSettingsState>) => {
    onSettingsChange({ ...settings, ...partial });
  }, [onSettingsChange, settings]);

  const overrideStateKeys = overriddenStateKeys(bookOverrides);
  const promotableKeys = promotableRows(bookOverrides);
  const visibleConflicts = filterReaderSettingConflicts(conflicts, conflictQuery);

  const restoreOverrides = useCallback(async (keys: string[], label: string) => {
    if (!onRestoreBookOverrides || keys.length === 0) return;
    setScopeBusy(true);
    setScopeError(false);
    try {
      const deleted = await onRestoreBookOverrides(keys);
      setUndoError(null);
      // Replaces any pending promote-undo: only the latest action is undoable.
      setPendingUndo({ kind: "restore", label, values: deleted });
      setScopeView("main");
    } catch {
      setScopeError(true);
    } finally {
      setScopeBusy(false);
    }
  }, [onRestoreBookOverrides]);

  const openPromotion = useCallback(async () => {
    if (!bookId || promotableKeys.length === 0) return;
    setScopeBusy(true);
    setScopeError(false);
    try {
      const next = await invoke<ReaderSettingConflict[]>("list_reader_setting_conflicts", {
        sourceBookId: bookId,
        keys: promotableKeys,
      });
      setConflicts(next);
      setSelectedConflictIds(new Set());
      setConflictQuery("");
      setScopeView("confirm");
    } catch {
      setScopeError(true);
    } finally {
      setScopeBusy(false);
    }
  }, [bookId, promotableKeys]);

  const promoteOverrides = useCallback(async () => {
    if (!onPromoteBookOverrides) return;
    setScopeBusy(true);
    setScopeError(false);
    // A holder rather than a plain `let`: the callback fires during the await,
    // and this is the only copy of what the promotion displaced.
    const captured: { undo: ReaderSettingsPromotionUndo | null } = { undo: null };
    try {
      await onPromoteBookOverrides([...selectedConflictIds], (undo) => {
        captured.undo = undo;
      });
      setUndoError(null);
      // No payload means nothing to put back, so the toast is dropped rather
      // than shown with a 撤销 that would do nothing. Either way the pending
      // restore-undo goes: it is no longer the last thing that happened.
      setPendingUndo(captured.undo
        ? {
          kind: "promote",
          // Counted off the payload, not off `selectedConflictIds` — the
          // selection is what was asked for, the payload is what moved.
          label: promotionToastLabel(captured.undo, bookId, t),
          undo: captured.undo,
        }
        : null);
      setScopeView("main");
    } catch {
      setScopeError(true);
    } finally {
      setScopeBusy(false);
    }
  }, [bookId, onPromoteBookOverrides, selectedConflictIds, t]);

  const runPendingUndo = useCallback(async () => {
    if (!pendingUndo) return;
    setScopeBusy(true);
    setUndoError(null);
    try {
      if (pendingUndo.kind === "restore") {
        if (!onUndoRestoreBookOverrides) return;
        await onUndoRestoreBookOverrides(pendingUndo.values);
      } else {
        if (!onUndoPromoteBookOverrides) return;
        // The panel reads `settings`/`globalSettings`/`bookOverrides` from the
        // reader; this call rewrites all three sources, so the rows repaint
        // with the restored values rather than the promoted ones.
        await onUndoPromoteBookOverrides(pendingUndo.undo);
      }
      setPendingUndo(null);
    } catch {
      // Kept on screen so a retry is still possible.
      setUndoError(pendingUndo.kind === "promote"
        ? t("readerSettings.scope.undoPromoteFailed")
        : t("readerSettings.scope.actionFailed"));
    } finally {
      setScopeBusy(false);
    }
  }, [onUndoPromoteBookOverrides, onUndoRestoreBookOverrides, pendingUndo, t]);

  const themeLabels: Record<string, string> = {
    original: t("readerSettings.themeOriginal"),
    paper: t("readerSettings.themeSepia"),
    quiet: t("readerSettings.themeGray"),
    dark: t("readerSettings.themeDark"),
    "eye-care-green": t("readerSettings.themeEyeCareGreen"),
    custom: t("readerSettings.themeCustom"),
  };

  const settingLabel = (key: PerBookOverrideKey) => t(`readerSettings.scope.settings.${key}`);
  const settingValue = (key: PerBookOverrideKey, source = settings) => {
    const value = source[key];
    if (typeof value === "boolean") return t(value ? "common.on" : "common.off");
    if (key === "theme") return themeLabels[String(value)] ?? String(value);
    if (key === "font") {
      return getReaderFontOptions(String(value), t("readerSettings.fontUnavailable"))
        .find((option) => option.value === value)?.label ?? String(value);
    }
    if (key === "readingMode") return t(value === "scrolling" ? "readerSettings.scrolling" : "readerSettings.pageTurning");
    if (key === "pageColumns") return t(value === 1 ? "readerSettings.singlePage" : "readerSettings.twoPages");
    if (key === "paragraphSpacing") {
      return value === "original"
        ? t("readerSettings.publisherDefault")
        : t(`readerSettings.paragraphSpacing.${value}`);
    }
    if (key === "fontSize") return `${value}px`;
    if (key === "charSpacing" || key === "wordSpacing" || key === "margins") return `${value}%`;
    if (key === "lineSpacing") {
      return isAutoLineSpacing(value as LineSpacing) ? t("readerSettings.lineSpacingAuto") : `${value}×`;
    }
    return String(value);
  };
  const overrideNote = (key: PerBookOverrideKey) => (
    bookOverrides[perBookSettingKeys[key]] !== undefined ? (
      <div className="mt-1.5 flex items-center gap-1 text-caption text-accent-text">
        <span className="size-1 rounded-full bg-accent" aria-hidden="true" />
        <span>{t("readerSettings.scope.bookSpecific")}</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          disabled={scopeBusy}
          className="underline decoration-accent underline-offset-2 hover:text-accent-text disabled:opacity-50"
          onClick={() => void restoreOverrides(
            [perBookSettingKeys[key]],
            t("readerSettings.scope.restoredOne", { setting: settingLabel(key) }),
          )}
        >
          {t("readerSettings.scope.followGlobal")}
        </button>
      </div>
    ) : null
  );

  /**
   * The scope sub-views' heading inside the narrow sheet: a ⟨ that walks one
   * level up, then the sub-view's name. The sheet itself is dismissed the way
   * every sheet is — the grabber or the page above it.
   */
  const sheetBar = (title: string, onBack: () => void) => (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border-light pl-1 pr-3">
      <button
        type="button"
        onClick={onBack}
        aria-label={t("common.back")}
        className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg text-text-secondary hover:bg-bg-input"
      >
        <ChevronLeft size={20} />
      </button>
      <span className="min-w-0 flex-1 truncate text-subhead font-semibold text-text-primary">
        {title}
      </span>
    </div>
  );

  // Narrow keeps rendering while closed so the sheet can slide away; it costs
  // nothing on a page turn, since this component is memoized.
  const presence = usePresence(open && !isNarrow);
  if (!presence.mounted && !isNarrow) return null;

  /**
   * Narrow: the reader's bottom sheet, same as its four panels. Inline so it
   * wears the reader theme; `popoverRef` is the sheet's dialog so the Escape
   * handler above still counts it as "this panel" and not a layer over it.
   */
  const narrowSheet = (content: ReactNode, title?: string) => (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={title}
      detents
      inline
      manageFocus={false}
      scroll={false}
      sheetRef={(node) => { popoverRef.current = node; }}
    >
      <div data-reader-settings className="flex min-h-0 flex-1 flex-col">{content}</div>
    </BottomSheet>
  );

  if (scopeView !== "main") {
    const stepBack = () => setScopeView(scopeView === "manage" ? "main" : scopeView === "confirm" ? "manage" : "confirm");
    const selectedCount = selectedConflictIds.size;
    const allVisibleSelected = visibleConflicts.length > 0
      && visibleConflicts.every((conflict) => selectedConflictIds.has(conflict.id));
    const scopePanel = (
      <div
        ref={isNarrow ? undefined : popoverRef}
        data-reader-settings
        className={isNarrow ? "flex min-h-0 flex-1 flex-col" : POPOVER_CLASS}
        style={isNarrow ? undefined : { top: position.top, right: position.right, height: position.maxHeight, maxHeight: position.maxHeight }}
      >
        {isNarrow ? sheetBar(t(`readerSettings.scope.${scopeView}Title`), stepBack) : (
          <div className="flex h-12 shrink-0 items-center border-b border-border-light px-3">
            <button
              type="button"
              className="mr-1 flex size-8 items-center justify-center rounded-full text-text-muted hover:bg-bg-input"
              onClick={stepBack}
              aria-label={t("common.back")}
            >
              <ChevronLeft size={17} />
            </button>
            <h2 className="text-body font-medium text-text-primary">
              {t(`readerSettings.scope.${scopeView}Title`)}
            </h2>
            <button
              type="button"
              className="ml-auto flex size-8 items-center justify-center rounded-full text-title text-text-muted hover:bg-bg-input"
              onClick={onClose}
              aria-label={t("common.close")}
            >
              ×
            </button>
          </div>
        )}

        {scopeView === "manage" && (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            <div className="rounded-lg bg-accent-bg p-3">
              <p className="text-body font-medium text-text-primary">
                {t("readerSettings.scope.overrideCount", { count: overrideStateKeys.length })}
              </p>
              <p className="mt-1 text-caption leading-4 text-text-muted">{t("readerSettings.scope.manageHint")}</p>
            </div>
            <div className="mt-3 overflow-hidden rounded-lg border border-border">
              {overrideStateKeys.map((key) => (
                <div key={key} className="flex items-center justify-between gap-3 border-t border-border-light px-3 py-2.5 first:border-t-0">
                  <span className="text-caption font-medium text-text-primary">{settingLabel(key)}</span>
                  <span className="max-w-[170px] text-right text-caption leading-4">
                    <span className="block truncate text-text-muted">
                      {t(promotableKeys.includes(perBookSettingKeys[key])
                        ? "readerSettings.scope.globalValue"
                        : "readerSettings.scope.defaultValue")}: {settingValue(key, globalSettings)}
                    </span>
                    <span className="block truncate text-accent-text">
                      {t("readerSettings.scope.bookValue")}: {settingValue(key)}
                    </span>
                  </span>
                </div>
              ))}
            </div>
            <div className="mt-4 flex flex-col gap-2">
              {promotableKeys.length > 0 && (
                <button
                  type="button"
                  disabled={scopeBusy}
                  className="flex w-full items-center rounded-lg border border-border px-3 py-3 text-left hover:bg-bg-input disabled:opacity-50"
                  onClick={() => void openPromotion()}
                >
                  <span><strong className="block text-caption font-medium">{t("readerSettings.scope.promote", { count: promotableKeys.length })}</strong><span className="mt-1 block text-caption text-text-muted">{t("readerSettings.scope.promoteHint")}</span></span>
                  {scopeBusy ? <Spinner size="md" className="ml-auto" fallback={<ChevronRight className="ml-auto text-text-muted" size={16} />} /> : <ChevronRight className="ml-auto text-text-muted" size={16} />}
                </button>
              )}
              <button
                type="button"
                disabled={scopeBusy}
                className="flex w-full items-center rounded-lg border border-border px-3 py-3 text-left hover:bg-bg-input disabled:opacity-50"
                onClick={() => void restoreOverrides(
                  overrideStateKeys.map((key) => perBookSettingKeys[key]),
                  t("readerSettings.scope.restoredAll"),
                )}
              >
                <span><strong className="block text-caption font-medium">{t("readerSettings.scope.restoreAll")}</strong><span className="mt-1 block text-caption text-text-muted">{t("readerSettings.scope.restoreAllHint")}</span></span>
                <ChevronRight className="ml-auto text-text-muted" size={16} />
              </button>
            </div>
            {scopeError && <p role="alert" className="mt-3 text-caption text-danger-text">{t("readerSettings.scope.actionFailed")}</p>}
          </div>
        )}

        {scopeView === "confirm" && (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
            <div className="flex size-9 items-center justify-center rounded-full bg-accent-bg text-accent-text"><Check size={17} /></div>
            <h3 className="mt-3 text-subhead font-medium text-text-primary">{t("readerSettings.scope.confirmHeading")}</h3>
            <p className="mt-1.5 text-caption leading-4 text-text-muted">{t("readerSettings.scope.confirmHint", { count: promotableKeys.length })}</p>
            <div className="mt-3 rounded-lg bg-bg-input px-3 py-2.5 text-caption leading-5 text-text-secondary">
              {overrideStateKeys.filter((key) => promotableKeys.includes(perBookSettingKeys[key])).map((key) => (
                <div key={key} className="flex justify-between gap-3"><span>{settingLabel(key)}</span><span className="truncate text-text-primary">{settingValue(key)}</span></div>
              ))}
            </div>
            {conflicts.length > 0 && (
              <button
                type="button"
                className="mt-3 flex w-full items-center rounded-lg border border-border px-3 py-3 text-left hover:bg-bg-input"
                onClick={() => setScopeView("choose")}
              >
                <span><strong className="block text-caption font-medium">{t("readerSettings.scope.extraApply")}</strong><span className="mt-1 block text-caption text-text-muted">{selectedCount > 0 ? t("readerSettings.scope.selectedBooks", { count: selectedCount }) : t("readerSettings.scope.keepOthers")}</span></span>
                <ChevronRight className="ml-auto text-text-muted" size={16} />
              </button>
            )}
            <p className="mt-3 rounded-lg border border-accent/20 bg-accent-bg px-3 py-2.5 text-caption leading-4 text-text-muted">
              {selectedCount > 0
                ? t("readerSettings.scope.impactSelected", { count: selectedCount })
                : t("readerSettings.scope.impactDefault", { count: conflicts.length })}
            </p>
            {scopeError && <p role="alert" className="mt-3 text-caption text-danger-text">{t("readerSettings.scope.actionFailed")}</p>}
            <div className="mt-4 flex gap-2">
              <button type="button" className="h-9 flex-1 rounded-full border border-border text-caption hover:bg-bg-input" onClick={() => setScopeView("manage")}>{t("common.back")}</button>
              <button type="button" disabled={scopeBusy} className="h-9 flex-1 rounded-full bg-accent px-2 text-caption font-medium text-on-accent disabled:opacity-50" onClick={() => void promoteOverrides()}>
                {scopeBusy ? <Spinner size="md" className="mx-auto" /> : t("readerSettings.scope.confirmPromote")}
              </button>
            </div>
          </div>
        )}

        {scopeView === "choose" && (
          <>
            <div className="shrink-0 border-b border-border-light bg-bg-surface px-3 pb-2.5 pt-3">
              <h3 className="text-body font-medium text-text-primary">{t("readerSettings.scope.chooseHeading", { count: promotableKeys.length })}</h3>
              <p className="mt-1 text-caption leading-4 text-text-muted">{t("readerSettings.scope.chooseHint")}</p>
              {conflicts.length >= 6 && (
                <>
                  <label className="field-soft mt-3 flex h-9 items-center gap-2 rounded-md bg-bg-input px-2.5">
                    <Search size={14} className="text-text-muted" />
                    <input value={conflictQuery} onChange={(event) => setConflictQuery(event.target.value)} className="min-w-0 flex-1 bg-transparent text-caption text-text-primary outline-none" placeholder={t("readerSettings.scope.searchBooks")} />
                  </label>
                  <div className="mt-2 flex items-center text-caption">
                    <span className="text-text-muted">{conflictQuery.trim() ? t("readerSettings.scope.searchResults", { count: visibleConflicts.length }) : t("readerSettings.scope.conflictCount", { count: conflicts.length })}</span>
                    <button
                      type="button"
                      disabled={visibleConflicts.length === 0}
                      className="ml-auto font-medium text-accent-text disabled:opacity-40"
                      onClick={() => setSelectedConflictIds((current) => toggleVisibleConflictSelection(current, visibleConflicts))}
                    >
                      {allVisibleSelected
                        ? t("readerSettings.scope.unselectVisible", { count: visibleConflicts.length })
                        : conflictQuery.trim()
                          ? t("readerSettings.scope.selectVisible", { count: visibleConflicts.length })
                          : t("readerSettings.scope.selectAll", { count: conflicts.length })}
                    </button>
                  </div>
                </>
              )}
            </div>
            <div className="min-h-0 flex-1 overscroll-contain overflow-y-auto px-3 py-2 [scrollbar-gutter:stable]">
              {visibleConflicts.map((conflict) => {
                const selected = selectedConflictIds.has(conflict.id);
                return (
                  <button
                    key={conflict.id}
                    type="button"
                    aria-pressed={selected}
                    className={`mb-2 flex w-full items-center gap-2 rounded-lg border px-3 py-2.5 text-left ${selected ? "border-accent bg-accent-bg" : "border-border hover:bg-bg-input"}`}
                    onClick={() => setSelectedConflictIds((current) => {
                      const next = new Set(current);
                      if (next.has(conflict.id)) next.delete(conflict.id);
                      else next.add(conflict.id);
                      return next;
                    })}
                  >
                    <span className="min-w-0 flex-1"><strong className="block truncate text-caption font-medium text-text-primary">{conflict.title}</strong><span className="mt-1 block truncate text-caption text-text-muted">{conflict.author || t("common.unknownAuthor")} · {t("readerSettings.scope.keysWillUpdate", { count: conflict.conflicting_keys.length })}</span></span>
                    <span className={`shrink-0 rounded-full px-2 py-1 text-micro ${selected ? "bg-accent text-on-accent" : "bg-bg-input text-text-muted"}`}>{t(selected ? "readerSettings.scope.willUpdate" : "readerSettings.scope.keepOriginal")}</span>
                  </button>
                );
              })}
              {visibleConflicts.length === 0 && <p className="py-8 text-center text-caption text-text-muted">{t("readerSettings.scope.noSearchResults")}</p>}
            </div>
            <div className="shrink-0 border-t border-border bg-bg-surface px-4 pb-3 pt-2.5 shadow-[0_-8px_20px_rgba(60,45,20,0.04)]">
              <p className="mb-2 text-center text-caption text-text-muted">{selectedCount > 0 ? t("readerSettings.scope.selectionTotal", { selected: selectedCount, total: conflicts.length }) : t("readerSettings.scope.noneSelected")}</p>
              <button type="button" className="h-9 w-full rounded-full bg-accent text-caption font-medium text-on-accent" onClick={() => setScopeView("confirm")}>{t("readerSettings.scope.confirmSelection", { count: selectedCount })}</button>
            </div>
          </>
        )}
      </div>
    );
    return isNarrow ? narrowSheet(scopePanel) : scopePanel;
  }

  const mainBody = (
    <>
      {overrideStateKeys.length > 0 ? (
        <button
          type="button"
          className="m-3 mb-0 flex shrink-0 items-center gap-2 rounded-lg border border-accent/25 bg-accent-bg px-3 py-2.5 text-left hover:border-accent/40"
          onClick={() => setScopeView("manage")}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-accent" />
          <span className="min-w-0"><strong className="block text-caption font-medium text-text-primary">{t("readerSettings.scope.overrideCount", { count: overrideStateKeys.length })}</strong><span className="mt-0.5 block text-caption text-text-muted">{t("readerSettings.scope.summaryHint")}</span></span>
          <ChevronRight className="ml-auto shrink-0 text-text-muted" size={16} />
        </button>
      ) : (
        <div className="m-3 mb-0 flex shrink-0 items-start gap-2 rounded-lg bg-bg-input px-3 py-2.5">
          <span className="mt-1 size-1.5 shrink-0 rounded-full bg-text-muted" />
          <span><strong className="block text-caption font-medium text-text-primary">{t("readerSettings.scope.followingAll")}</strong><span className="mt-0.5 block text-caption leading-4 text-text-muted">{t("readerSettings.scope.followingAllHint")}</span></span>
        </div>
      )}
      {/* How the book moves: pages or one long scroll, and under it the
          effect that suits the choice (maple, 2026-12-05: a switch first, a
          dropdown below it). Only where the renderer can scroll at all. */}
      {capabilities.supportsContinuousScroll && (
        <div className="flex flex-col gap-2 border-b border-border-light px-4 py-3">
          <Segmented
            fill
            label={t("settings.layout.readingMode")}
            value={settings.readingMode}
            onChange={(value) => update({ readingMode: value })}
            options={[
              { value: "paginated", label: t("readerSettings.pageTurning") },
              { value: "scrolling", label: t("readerSettings.scrolling") },
            ]}
          />
          {settings.readingMode === "paginated" ? (
            <Select
              label={t("readerSettings.pageTurnAnimation")}
              value={settings.pageTurnAnimation}
              onChange={(value) => update({ pageTurnAnimation: value as PageTurnAnimation })}
              options={pageTurnAnimationOptions(t)}
            />
          ) : (
            <Select
              label={t("readerSettings.chapterJoin")}
              value={settings.scrollChapterJoin}
              onChange={(value) => update({ scrollChapterJoin: value as ScrollChapterJoin })}
              options={scrollChapterJoinOptions(t)}
            />
          )}
          {overrideNote("readingMode")}
        </div>
      )}

      {/* Font size toggle */}
      {capabilities.supportsReflowSettings && (<div className="border-b border-border-light px-4 py-2">
        <div className="flex h-[44px] items-center">
        <button
          onClick={() => update({ fontSize: Math.max(FONT_SIZE_MIN, settings.fontSize - 2) })}
          className="flex-1 flex items-center justify-center h-7 border-r border-border cursor-pointer text-text-primary hover:bg-bg-input"
        >
          <span className="text-callout font-medium">A-</span>
        </button>
        <span className="flex-1 flex items-center justify-center text-callout font-medium text-text-primary">
          {settings.fontSize}px
        </span>
        <button
          onClick={() => update({ fontSize: Math.min(FONT_SIZE_MAX, settings.fontSize + 2) })}
          className="flex-1 flex items-center justify-center h-9 border-l border-border cursor-pointer text-text-primary hover:bg-bg-input"
        >
          <span className="text-headline font-medium tracking-[-0.45px]">A+</span>
        </button>
        </div>
        {overrideNote("fontSize")}
      </div>)}

      {/* Theme selector */}
      <div className={`grid grid-cols-6 items-center justify-items-center gap-x-1 h-[78px] ${capabilities.supportsReflowSettings ? "border-b border-border-light" : ""}`}>
        {getReaderThemes().map((theme) => (
          <button
            key={theme.id}
            onClick={() => update({ theme: theme.id })}
            className="flex flex-col items-center gap-1.5 cursor-pointer"
          >
            <div
              className={`size-8 rounded-full ${theme.color} flex items-center justify-center ${
                settings.theme === theme.id ? "ring-2 ring-accent ring-offset-2 ring-offset-bg-surface" : ""
              }`}
              style={theme.id === "custom" ? { backgroundColor: settings.customTheme.color } : undefined}
            >
              {settings.theme === theme.id && (
                <Check
                  size={14}
                  className={theme.id === "dark" || theme.id === "quiet" ? "text-white" : "text-accent-text"}
                />
              )}
            </div>
            <span className="text-micro font-medium text-text-muted tracking-[0.12px]">
              {themeLabels[theme.id]}
            </span>
          </button>
        ))}
      </div>
      {bookOverrides[perBookSettingKeys.theme] !== undefined && (
        <div className="-mt-1 border-b border-border-light px-4 pb-2">{overrideNote("theme")}</div>
      )}

      {/* Font family — hidden for PDFs */}
      {capabilities.supportsReflowSettings && (
      <div className="px-4 py-3 border-b border-border-light">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase mb-2">{t("readerSettings.font")}</p>
        <div className="flex flex-col gap-1">
          <span className="text-caption text-text-muted">{t("readerSettings.fontLatin")}</span>
          <Select
            value={settings.font}
            onChange={(v) => update({ font: v as ReaderFont })}
            options={getReaderFontOptions(settings.font, t("readerSettings.fontUnavailable"))}
          />
        </div>
        {overrideNote("font")}
        <div className="mt-3 flex flex-col gap-1">
          <span className="text-caption text-text-muted">{t("readerSettings.fontCjk")}</span>
          <Select
            value={settings.cjkFont}
            onChange={(v) => update({ cjkFont: v })}
            options={getReaderCjkFontOptions(t)}
          />
        </div>
      </div>
      )}

      {/* Page layout, progress display and page-turn key bindings live in
          设置 → 阅读 — "set once and forget" rows. Aa keeps what benefits from
          being changed while looking at the actual page; how the page moves
          came back to the top of it on 2026-12-05. */}

      {capabilities.supportsReflowSettings && (<div className="px-4 py-3 flex flex-col gap-4">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.layout")}</p>

        {/* Line Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.lineSpacing")}</span>
            {isAutoLineSpacing(settings.lineSpacing) ? (
              <span className="text-body text-text-muted">{t("readerSettings.lineSpacingAuto")}</span>
            ) : (
              <span className="flex items-center gap-2 text-body text-text-muted">
                {settings.lineSpacing}
                <button
                  type="button"
                  className="text-caption text-accent-text underline underline-offset-2"
                  onClick={() => update({ lineSpacing: "auto" })}
                >
                  {t("readerSettings.lineSpacingAuto")}
                </button>
              </span>
            )}
          </div>
          <input
            type="range"
            min={1}
            max={3}
            step={0.1}
            // 「自动」在滑块上没有真实位置——把滑块停在中西文两个默认值中间，
            // 拖动即视为放弃自动、接管成具体数字。
            value={isAutoLineSpacing(settings.lineSpacing) ? AUTO_LINE_SPACING_THUMB : settings.lineSpacing}
            onChange={(e) => update({ lineSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
          {isAutoLineSpacing(settings.lineSpacing) && (
            <p className="text-caption leading-4 text-text-muted">{t("readerSettings.lineSpacingAutoHint")}</p>
          )}
          {overrideNote("lineSpacing")}
        </div>

        {/* Character Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.charSpacing")}</span>
            <span className="text-body text-text-muted">{settings.charSpacing}%</span>
          </div>
          <input
            type="range"
            min={-5}
            max={20}
            step={1}
            value={settings.charSpacing}
            onChange={(e) => update({ charSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
          {overrideNote("charSpacing")}
        </div>

        {/* Word Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.wordSpacing")}</span>
            <span className="text-body text-text-muted">{settings.wordSpacing}%</span>
          </div>
          <input
            type="range"
            min={-10}
            max={50}
            step={1}
            value={settings.wordSpacing}
            onChange={(e) => update({ wordSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
          {overrideNote("wordSpacing")}
        </div>

        <div className="border-t border-border-light pt-4">
          <p className="mb-3 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">{t("readerSettings.paragraph")}</p>
          <div className="flex items-center justify-between gap-4">
            <div>
              <span className="text-body font-medium text-text-primary">{t("readerSettings.justify")}</span>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">{t("readerSettings.justifyHint")}</p>
            </div>
            <Toggle label={t("readerSettings.justify")} checked={settings.textJustification} onChange={(checked) => update({ textJustification: checked })} />
          </div>
          {overrideNote("textJustification")}
          <div className="mt-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-body font-medium text-text-primary">{t("readerSettings.paragraphSpacing")}</span>
              {settings.paragraphSpacing === "original" && <span className="text-caption text-text-muted">{t("readerSettings.publisherDefault")}</span>}
            </div>
            {/* Three columns over two rows below `md:`, five across above it.
                Five equal columns of a 320px popover is 54px a piece, and
                「舒适」 fits that while "Comfortable" does not — the label ran
                straight out of the control's right edge. Widening the panel is
                not the fix either: the same five labels have to survive a
                language that spells them longer. */}
            <div className="mt-2 grid grid-cols-3 gap-1 rounded-lg bg-bg-input p-1 md:grid-cols-5" role="group" aria-label={t("readerSettings.paragraphSpacing")}>
              {(["original", "none", "compact", "comfortable", "loose"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={settings.paragraphSpacing === value}
                  onClick={() => update(withParagraphSpacing(value, settings))}
                  className={`h-7 min-w-0 truncate rounded-full px-1 text-caption transition-colors touch:h-10 ${settings.paragraphSpacing === value ? "bg-bg-surface font-medium text-text-primary shadow-sm" : "text-text-muted hover:text-text-primary"}`}
                >
                  {t(`readerSettings.paragraphSpacing.${value}`)}
                </button>
              ))}
            </div>
            {overrideNote("paragraphSpacing")}
          </div>
          <div className="mt-3 flex items-center justify-between gap-4">
            <div>
              <span className="text-body font-medium text-text-primary">{t("readerSettings.firstLineIndent")}</span>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">{t("readerSettings.firstLineIndentHint")}</p>
            </div>
            <Toggle label={t("readerSettings.firstLineIndent")} checked={settings.firstLineIndent} onChange={(checked) => update(withFirstLineIndent(checked, settings))} />
          </div>
          {overrideNote("firstLineIndent")}
          {paragraphStyleMode(settings) !== "neutral" && (
            <p className="mt-2 text-caption leading-4 text-text-muted">
              {t(paragraphStyleMode(settings) === "indent"
                ? "readerSettings.paragraphExclusive.indent"
                : "readerSettings.paragraphExclusive.spacing")}
            </p>
          )}
        </div>

        {/* Margins */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.margins")}</span>
            <span className="text-body text-text-muted">{settings.margins}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={30}
            step={1}
            value={settings.margins}
            onChange={(e) => update({ margins: Number(e.target.value) })}
            className={sliderClass}
          />
          {overrideNote("margins")}
        </div>
      </div>)}

      {capabilities.supportsWordMarkers && (
        <div className="px-4 py-3 border-t border-border-light flex flex-col gap-3">
          <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.wordMarkers")}</p>
          {/* Three switches for four mastery tiers: a mastered word is never
              marked, and a familiar one rides with 「学习中」 — see
              `WORD_MARKER_BY_MASTERY` in `mark-palette.ts`. */}
          {[
            ["showLookupMarkers", "readerSettings.lookupMarkers"],
            ["showNewVocabMarkers", "readerSettings.newVocabMarkers"],
            ["showLearningMarkers", "readerSettings.learningMarkers"],
          ].map(([key, label]) => (
            <div key={key}>
              <div className="flex items-center justify-between gap-4">
                <span className="text-body text-text-primary">{t(label)}</span>
                <Toggle
                  label={t(label)}
                  checked={settings[key as keyof Pick<ReaderSettingsState, "showLookupMarkers" | "showNewVocabMarkers" | "showLearningMarkers">]}
                  onChange={(checked) => update({ [key]: checked } as Partial<ReaderSettingsState>)}
                />
              </div>
              {overrideNote(key as PerBookOverrideKey)}
            </div>
          ))}
        </div>
      )}

      <div className="px-4 py-3 border-t border-border-light flex flex-col gap-3">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.learning")}</p>
        <div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-body font-medium text-text-primary">{t("readerSettings.passiveVocab")}</p>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">
                {passiveVocabAvailable ? t("readerSettings.passiveVocabHint") : t("readerSettings.passiveVocabUnavailable")}
              </p>
            </div>
            <Toggle
              label={t("readerSettings.passiveVocab")}
              checked={passiveVocab?.enabled ?? false}
              disabled={!passiveVocabAvailable}
              onChange={onPassiveVocabChange ?? (() => {})}
            />
          </div>
          {passiveVocabAvailable && onOpenPassiveVocabSettings && (
            <button type="button" onClick={onOpenPassiveVocabSettings} className="mt-2 -ml-2 h-7 px-2 rounded-full text-caption text-accent-text hover:bg-accent-bg">
              {t("readerSettings.passiveVocabSettings")}
            </button>
          )}
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <span className="text-body font-medium text-text-primary">{t("readerSettings.chapterEndHint")}</span>
            <p className="mt-0.5 text-caption leading-4 text-text-muted">
              {settings.chapterEndReviewHint
                ? t("readerSettings.chapterEndHintDesc")
                : t("readerSettings.chapterEndHintDescOff")}
            </p>
          </div>
          <Toggle
            label={t("readerSettings.chapterEndHint")}
            checked={settings.chapterEndReviewHint}
            onChange={(checked) => update({ chapterEndReviewHint: checked })}
          />
        </div>
      </div>

      {onClearLookupMarks && (
        <div className="px-4 py-3 border-t border-border-light">
          {clearLookupConfirm ? (
            <div className="flex flex-col gap-2">
              <p className="text-caption leading-5 text-text-muted">
                {t("readerSettings.clearLookupMarksConfirm")}
              </p>
              {clearLookupError && (
                <p role="alert" className="text-caption text-danger-text">
                  {t("readerSettings.clearLookupMarksFailed")}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={clearLookupBusy}
                  className="h-8 px-2 rounded-full text-caption text-text-muted hover:bg-bg-input disabled:opacity-50"
                  onClick={() => {
                    setClearLookupConfirm(false);
                    setClearLookupError(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={clearLookupBusy}
                  className="h-8 px-2 rounded-full inline-flex items-center gap-1.5 text-caption text-danger-text hover:bg-danger-bg disabled:opacity-50"
                  onClick={async () => {
                    setClearLookupBusy(true);
                    setClearLookupError(false);
                    try {
                      await onClearLookupMarks();
                      setClearLookupConfirm(false);
                    } catch {
                      setClearLookupError(true);
                    } finally {
                      setClearLookupBusy(false);
                    }
                  }}
                >
                  {clearLookupBusy ? <Spinner size="sm" fallback={<Trash2 size={13} />} /> : <Trash2 size={13} />}
                  {t("readerSettings.clearLookupMarksAction")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="h-8 -mx-2 px-2 rounded-full inline-flex items-center gap-2 text-caption text-danger-text hover:bg-danger-bg"
              onClick={() => setClearLookupConfirm(true)}
            >
              <Trash2 size={13} />
              {t("readerSettings.clearLookupMarks")}
            </button>
          )}
        </div>
      )}
      {pendingUndo && isPendingUndoActionable(pendingUndo) && (
        <div className="sticky bottom-2 mx-3 mt-2 flex flex-col gap-1.5">
          {undoError && (
            <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-caption leading-4 text-danger-text">
              {undoError}
            </p>
          )}
          <div role="status" className="flex items-center rounded-lg bg-text-primary px-3 py-2.5 text-caption text-bg-surface shadow-popover">
            <span className="min-w-0 flex-1 truncate">{pendingUndo.label}</span>
            <button
              type="button"
              disabled={scopeBusy}
              className="ml-2 shrink-0 font-medium text-accent-bg hover:underline disabled:opacity-50"
              onClick={() => void runPendingUndo()}
            >
              {t("common.undo")}
            </button>
          </div>
        </div>
      )}
    </>
  );

  if (isNarrow) {
    return narrowSheet(
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{mainBody}</div>,
      t("reader.typography"),
    );
  }

  return (
    <PresenceLayer presence={presence}>
      <div
        ref={popoverRef}
        data-reader-settings
        className="motion-float fixed z-50 flex w-[320px] max-w-[calc(100dvw-16px)] flex-col overflow-y-auto surface-panel bg-bg-surface"
        style={{ top: position.top, right: position.right, maxHeight: position.maxHeight, transformOrigin: "100% 0" }}
      >
        {mainBody}
      </div>
    </PresenceLayer>
  );
}

// Mounted for the whole reading session, open or not — `memo` keeps a page
// turn from re-rendering the entire settings popover.
export default memo(ReaderSettings);
