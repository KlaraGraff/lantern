import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, lazy, Suspense } from "react";
import { Presence, PresenceGroup } from "../components/presence";
import { BOOK_TRANSITION_TARGET } from "../utils/book-transition";
import type { ComponentProps, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import type DictionaryPanel from "../components/DictionaryPanel";
import type ReaderNotesPanel from "../components/ReaderNotesPanel";
import { useParams, useNavigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  ArrowLeft,
  BookOpen,
  List,
  AiMark,
  Layers,
  Loader2,
  Minus,
  Plus,
  FileWarning,
  Search,
  Type,
  Volume2,
} from "../components/icons.ts";
import BottomSheet from "../components/ui/BottomSheet";
import { SheetHostContext } from "../components/ui/sheet-recede";
import Button from "../components/ui/Button";
import Toast from "../components/ui/Toast";
import AiPanel from "../components/AiPanel";
import ReaderTracesPanel from "../components/ReaderTracesPanel";
import ReaderSettings from "../components/ReaderSettings";
import { openSettings } from "../components/settings-open";
import { listenForSettingsChanged, notifySettingsChanged } from "../components/settings-events";
import {
  getThemeStyles,
  getReaderCapabilities,
} from "../components/reader-settings";
import ReaderContextMenu from "../components/ReaderContextMenu";
import OcrReaderHud from "../components/OcrReaderHud";
import TranslationPopover from "../components/TranslationPopover";
import FootnotePopover, { type FootnotePopoverData } from "../components/FootnotePopover";
import TableOfContents from "../components/TableOfContents";
import ReaderChapterPalette from "../components/command-palette/ReaderChapterPalette";
import BookSearchPanel from "../components/BookSearchPanel";
import { parseTocSavedState, type TocSavedState } from "../components/toc-state";
import TextBookReader from "../components/TextBookReader";
import ReaderZoneGuide from "../components/ReaderZoneGuide";
import { shouldShowZoneGuide, ZONE_GUIDE_SHOWN_KEY } from "./reader/zone-guide";
import { textLocation, type TextBookDocument } from "../components/text-book-location";
import { citationSearchProbes, type AnchorOutcome, type AnchorTarget } from "./reader/citationNavigation";
import { anchorQuoteCfi } from "./reader/quoteAnchoring";
import {
  crossBookReturnState,
  parseCrossBookJump,
  type CrossBookJump,
} from "./reader/crossBookJump";
import type { CitedSource, QuotedSource } from "../hooks/useAiChat";
import {
  classifySelection,
  detachedInteraction,
  isInteractiveReaderTarget,
  normalizeInteractionText,
  selectedRange,
  serializableRect,
  withInheritedContext,
  wordRangeAtPoint,
  type ReaderInteraction,
  type SerializableRect,
} from "../components/reader-interaction";
import { type HighlightMutationPlan } from "../components/highlight-ranges";
import { useReadingAssistanceSettings } from "./reader/useReadingAssistanceSettings";
import { useContextMarkState } from "./reader/useContextMarkState";
import { highlightMutationPlan, highlightRemovalPlan } from "./reader/highlight-plans";
import { useLearningCards } from "./reader/useLearningCards";
import { readerMenuAction } from "./reader/menu-actions";
import { getBook, markFinished, needsPreparation, retryPreparation, type Book } from "../hooks/useBooks";
import { getAllSettings, getBookSettings } from "../hooks/useSettings";
import type { Highlight } from "../hooks/useBookmarks";
import { LearningCardController } from "../components/learning-card";
import { customFontsLoaded } from "../components/custom-fonts";
import { notifyReadingAssistanceSettingsChanged } from "../components/reading-assistance-events";
import { type ReaderActionId } from "../components/reader-bindings";
import {
  runPageTurnTransition,
} from "../components/page-turn-transition";
import {
  getPdfOverlays,
  getReaderThemeVars,
  readerColorScheme,
} from "./reader/reader-theme";
import { ReadingProgressWriter } from "./reader/reading-progress-writer";
import { flushBookProgress, retainReadingProgress } from "./reader/reader-exit";
import { useBookAvailability } from "./reader/useBookAvailability";
import { useCellularDownloadConsent } from "../hooks/useCellularDownloadConsent";
import { usePageTurnInput } from "./reader/usePageTurnInput";
import { useReaderInteractions } from "./reader/useReaderInteractions";
import { useSpeech } from "../hooks/useSpeech";
import { READING_ACTIVITY_EVENT, useReadingSessionTracker } from "../hooks/useReadingSessionTracker";
import { useReadingBehaviorTracking } from "./reader/useReadingBehaviorTracking";
import type { FinalizedScreen } from "./reader/reading-behavior";
import { collectWord, saveVocabWord } from "../components/vocab/collect";
import PreglossCard, { type PreglossCardAction, type PreglossCardItem } from "../components/learning-card/PreglossCard";
import { PREGLOSS_CHANGED_EVENT } from "../components/pregloss";
import SentenceGlossCard, { type SentenceGlossCardAction } from "../components/learning-card/SentenceGlossCard";
import {
  SENTENCE_GLOSS_CHANGED_EVENT,
  isSentenceLookup,
  type SentenceGlossCardItem,
} from "../components/sentence-gloss";
import WeaveCard, { type WeaveCardAction } from "../components/learning-card/WeaveCard";
import { WEAVE_CHANGED_EVENT, type WeaveCardItem } from "../components/weave";
import { useReaderOcr } from "./reader/useReaderOcr";
import {
  useReaderSettingsSync,
} from "./reader/useReaderSettingsSync";
import { measureRenderedTextRect } from "./reader/reader-settings-placement";
import { useWindowFramePersistence } from "./reader/useWindowFramePersistence";
import { useSidePanelResize } from "./reader/useSidePanelResize";
import {
  useFoliateAnnotations,
  type WordMarkRule,
} from "./reader/useFoliateAnnotations";
import { useReadingHighlight } from "./reader/useReadingHighlight";
import ReadingPlaybackBar from "../components/speech/ReadingPlaybackBar";
import { cancelSpeech } from "../components/speech/player";
import type {
  FoliateView,
  ReaderPageInfo,
  TocChapter,
} from "./reader/foliate-types";
import { useFoliateView } from "./reader/useFoliateView";
import { tocUnitKind } from "./reader/chapter-pagination";
import { useReaderNavigation } from "./reader/useReaderNavigation";
import { useJumpHistory } from "./reader/useJumpHistory";
import { toggleSidePanel, type TracesTab } from "./reader/side-panel";
import { useReaderSides } from "./reader/useReaderSides";
import { useDockTransition } from "./reader/useDockTransition";
import { useDockMorph } from "./reader/useDockMorph";
import { LEFT_CARD_WIDTH, RIGHT_CARD_WIDTH, slotWidth } from "./reader/reader-sides";
import { placeRightCard, type RightCardPlacement } from "./reader/right-card-placement";
import { useLingering } from "./reader/useLingering";
import ReaderRightSide from "./reader/ReaderRightSide";
import { spineSegments } from "./reader/reader-spine";
import ReaderLeftSide from "./reader/ReaderLeftSide";
import { pagesLeftInSection } from "./reader/progress-readout";
import ReaderBookmarkEar from "./reader/ReaderBookmarkEar";
import { canFoldWithPage, foldedEar, isAnchorOffPage } from "./reader/answer-fold";
import { placeOnPage } from "./reader/foliate-continuous-source";
import { confirmsLeave, escapeStep } from "./reader/reader-escape";
import { isSystemBack } from "../services/android-shell";
import { useChromeFade } from "./reader/useChromeFade";
import { closesOnNavigate, narrowPanel, type ReaderPanelId } from "./reader/narrow-panels";
import type { TapZone } from "./reader/tap-zones";
import { isNarrowNow, useIsNarrow } from "../hooks/useIsNarrow";
import { isCoarsePointer } from "../hooks/useCoarsePointer";
import type { PanelSelectionSource } from "../hooks/usePanelTextSelection";
import {
  fileStatusExplainsFailure,
  isAwaitingRoutedBook,
  toReaderOpenError,
  type ReaderOpenError,
} from "./reader/reader-open-error";
import { parseArrivalPage } from "./reader/arrival-page";
import { useReaderFileDiagnosis } from "./reader/useReaderFileDiagnosis";
import ReaderDiagnosticsPanel from "../components/ReaderDiagnosticsPanel";
import { logIgnoredError } from "../utils/logIgnoredError";
import { copyToClipboard } from "../utils/clipboard";
import { useReaderZoom } from "./reader/useReaderZoom";
import { useProgressReadout } from "./reader/useProgressReadout";
import type { PacePosition } from "./reader/reading-pace";
import { chaptersToTicks, type ScrubberTick } from "./reader/progress-scrubber-math";
import ProgressScrubber from "../components/ProgressScrubber";
import ReaderExportDialog from "../components/ReaderExportDialog";
import { type ReaderNoteAnchor } from "../components/ReaderNotesPanel";
import { ReaderMarkStoreContext } from "./reader/mark-store-context";
import ContinuousReadAloudToolbar from "../components/ContinuousReadAloudToolbar";
import { useContinuousReadAloud } from "../hooks/useContinuousReadAloud";
import { supportsContinuousReadAloud } from "../components/continuous-read-aloud";
import { platform } from "../services/platform";
import { TOP_INSET_SLIM as TOP_INSET } from "../utils/top-inset";

// The reader header reserves room for whatever the OS puts above it. On macOS
// that is the traffic lights, and the reserve doubles as the drag region. On a
// phone it is the status bar and the notch, which `pt-safe-top` reads off the
// viewport rather than guessing at. Same ternary as `Home.tsx` and
// `Sidebar.tsx` — the reader was simply the one surface that never got
// converted, which is why on Windows it alone still reserved 32px for a title
// bar that isn't there.

// Opened only on an explicit "explain" action, never on first paint of the
// reader — so the markdown renderer it needs waits for that action too.
const ExplainPopover = lazy(() => import("../components/ExplainPopover"));

function tocKind(chapter: TocChapter) {
  return tocUnitKind({ label: chapter.title });
}

/** Map a nested TOC section back to its nearest non-section reading unit. */
function logicalScopeAnchor(chapters: readonly TocChapter[], index: number): number {
  const current = chapters[index];
  if (!current) return index;
  const currentKind = tocKind(current);
  if (currentKind !== "section" && currentKind !== "unknown") return index;
  for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
    const item = chapters[candidate];
    if (item.depth >= current.depth) continue;
    const kind = tocKind(item);
    if (kind === "structural" || kind === "chapter" || (currentKind === "section" && kind !== "section")) {
      return candidate;
    }
  }
  return index;
}

const appWindow = getCurrentWebviewWindow();
const isStandaloneWindow = appWindow.label.startsWith("reader-");

interface TextReaderProgressDetails {
  chapterProgress: number;
  page?: ReaderPageInfo;
}

export default function Reader() {
  const { bookId } = useParams();
  return <ReaderSession key={bookId} bookId={bookId} />;
}

// A route change must replace every transient interaction before children can
// observe the destination book, including cards whose effects write notes.
function ReaderSession({ bookId }: { bookId?: string }) {
  // The cover → reader transition captures whatever this first commit paints.
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  /**
   * Leaving the reader means going back where you came from, not going to the
   * library. On a desktop the difference is invisible — the sidebar is always
   * there, and one click puts you back in Q&A or Notes. On a phone the sidebar
   * is a drawer, so a hardcoded `navigate("/")` costs three taps to return to a
   * list you were halfway down, and loses your scroll position on the way.
   *
   * `history.state.idx` is the router's own count of entries it has pushed;
   * anything above zero means there is an in-app page underneath this one to
   * pop back to. A cold launch straight into a book — a deep link, a restored
   * session — has no such entry and still lands on the shelf.
   */
  const leaveReader = useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx;
    if (typeof idx === "number" && idx > 0) void navigate(-1);
    else void navigate("/");
  }, [navigate]);
  const openMainLibrary = useCallback(() => {
    void invoke("open_library_on_main", { filter: "all" }).catch((error) => {
      console.error("Failed to open the main library:", error);
    });
  }, []);
  const [book, setBook] = useState<Book | null>(null);
  // The trip that brought the reader into this book from another one's chat,
  // and the two things that can go wrong with it: the sentence not being
  // findable in the chapter, and the quoted book no longer being on the shelf.
  const [crossBookJump, setCrossBookJump] = useState<CrossBookJump | null>(null);
  const [quoteAnchorMissed, setQuoteAnchorMissed] = useState(false);
  const [quoteJumpUnavailable, setQuoteJumpUnavailable] = useState<string | null>(null);
  const isTextBook = book?.render_format === "text";
  const readerFormat = book?.render_format || book?.format;
  const initialCapabilities = useMemo(
    () => getReaderCapabilities(readerFormat),
    [readerFormat],
  );
  const [openedRendition, setOpenedRendition] = useState<{
    bookId?: string;
    layout?: string;
  }>({});
  const capabilities = useMemo(
    () => getReaderCapabilities(
      readerFormat,
      openedRendition.bookId === bookId ? openedRendition.layout : undefined,
    ),
    [bookId, openedRendition, readerFormat],
  );
  const handleRenditionLayout = useCallback((layout: string | undefined) => {
    setOpenedRendition({ bookId, layout });
  }, [bookId]);
  const supportsSelection = capabilities.supportsSelection;
  const supportsManualAnnotations = capabilities.supportsManualAnnotations;
  const supportsWordMarkers = capabilities.supportsWordMarkers;
  const passiveVocabAvailable = readerFormat?.toLowerCase() === "epub"
    && capabilities.supportsReflowSettings
    && supportsWordMarkers;
  const continuousReadAloudAvailable = supportsContinuousReadAloud(
    readerFormat,
    capabilities.supportsReflowSettings,
  );
  const supportsCfiNavigation = capabilities.supportsCfiNavigation;
  const [loading, setLoading] = useState(true);
  // The routed book whose metadata lookup failed (or found nothing), so the
  // reader stops waiting for it and says it can't be found.
  const [failedBookId, setFailedBookId] = useState<string | null>(null);
  // Width, not input type. A 900px iPad still has room to dock a panel beside
  // the page; a macOS window dragged to phone width does not. `useIsNarrow`
  // asks the same `min-width: 48rem` question `md:` asks, so the JavaScript
  // decisions below and the breakpoint-gated classes can never disagree about
  // where the reader changes shape.
  const isNarrow = useIsNarrow();
  // Both sides of the page, as the 「浮笺」 cards see them; `tocOpen`,
  // `searchOpen` and `sidePanel` are derived from it. See `useReaderSides`.
  const {
    sides,
    sidePanel,
    tocOpen,
    searchOpen,
    setSidePanel,
    setTocOpen,
    setSearchOpen,
    peek: peekLeftSide,
    unpeek: endLeftPeek,
    dismissFloating,
    pin: pinSide,
  } = useReaderSides();
  const [tracesTab, setTracesTab] = useState<TracesTab>("chapter");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  /**
   * Whether the phone's chrome is raised over the page.
   *
   * Silent by default: a 40pt top strip and a 24pt readout, both in flow and
   * both a fixed height, and nothing else. Tapping the middle third raises two
   * floating bars carrying everything the header used to hold. They float
   * rather than sit in flow because `<main>` is their flex sibling — growing
   * the header would change the viewport's box, and foliate re-columnizes the
   * whole chapter on a width or height change. See the two bars' own comment.
   */
  const [chromeOpen, setChromeOpen] = useState(false);
  const chromeOpenRef = useRef(false);
  // One-handed mode ("both margins advance"). Global, loaded with the rest of
  // the settings below. Two copies of one fact: the ref feeds the tap-zone
  // classifier, which lives in listeners installed once per chapter document
  // and must not re-install on a toggle; the state feeds the one-time zone
  // guide's render, where reading a ref is not allowed.
  const [progressWriter] = useState(() => new ReadingProgressWriter((finishedId) => {
    setBook((current) => current && current.id === finishedId
      ? { ...current, status: "finished", progress: 100 }
      : current);
  }, false));
  const autoSaveRevisionRef = useRef(0);
  const oneHandModeRef = useRef(false);
  // The global `skip_front_matter` choice for this open (see useFoliateView).
  const skipFrontMatterRef = useRef(true);
  const [oneHandMode, setOneHandMode] = useState(false);
  const [edgePeek, setEdgePeek] = useState(true);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listenForSettingsChanged((values) => {
      if (disposed) return;
      if (values.auto_save !== undefined) {
        autoSaveRevisionRef.current += 1;
        progressWriter.setAutoSave(values.auto_save !== "false");
      }
      // `null` is a deleted row (restore defaults), which means "off".
      if (values.one_hand_mode !== undefined) {
        oneHandModeRef.current = values.one_hand_mode === "true";
        setOneHandMode(values.one_hand_mode === "true");
      }
      if (values.reader_edge_peek !== undefined) setEdgePeek(values.reader_edge_peek !== "false");
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [progressWriter]);
  useEffect(() => {
    chromeOpenRef.current = chromeOpen;
  }, [chromeOpen]);
  // The one-time tap-zone guide's stored flag. Starts as "true" (= already
  // shown) so nothing flashes before the settings load below reports the real
  // value; `shouldShowZoneGuide` folds in the live conditions at render.
  const [zoneGuideShownFlag, setZoneGuideShownFlag] = useState<string | undefined>("true");
  const dismissZoneGuide = useCallback(() => {
    setZoneGuideShownFlag("true");
    void invoke("set_setting", { key: ZONE_GUIDE_SHOWN_KEY, value: "true" })
      .then(() => notifySettingsChanged({ [ZONE_GUIDE_SHOWN_KEY]: "true" }))
      .catch(() => {});
  }, []);
  // A window dragged past the breakpoint gets the desktop header back, which
  // already carries every one of these controls — leaving the flag set would
  // mean the bars reappear the next time it is dragged narrow, over a page the
  // reader never asked them for.
  useEffect(() => {
    if (!isNarrow) setChromeOpen(false);
  }, [isNarrow]);
  const [xrayInteraction, setXrayInteraction] = useState<ReaderInteraction | null>(null);
  useEffect(() => {
    setTracesTab("chapter");
    setXrayInteraction(null);
  }, [bookId]);
  // Bumped on every ⌘F, even while the panel is already open, so it re-focuses/re-selects the input.
  const [searchFocusToken, setSearchFocusToken] = useState(0);

  // One screen, one panel.
  //
  // A wide reader docks the TOC on the left and the AI panel on the right at
  // the same time, so their open state is three independent flags written by a
  // dozen entry points — the toolbar, ⌘F, the selection menu, a vocab marker,
  // router state arriving from another page. A narrow reader has room for one,
  // and asking each of those entry points to also close the other two would
  // mean every future one has to remember. These two effects collapse whatever
  // the callers produced instead, so a caller only ever writes its own flag.
  //
  // They cannot ping-pong: each watches only the flags it does not write, so a
  // steady state re-runs at most one of them and it writes a value already in
  // place, which React drops without a re-render.
  useEffect(() => {
    if (!isNarrow || !sidePanel) return;
    setTocOpen(false);
    setSearchOpen(false);
  }, [isNarrow, sidePanel, setSearchOpen, setTocOpen]);

  useEffect(() => {
    if (!isNarrow || (!tocOpen && !searchOpen)) return;
    setSidePanel(null);
  }, [isNarrow, tocOpen, searchOpen, setSidePanel]);

  // Which of the two right-hand views the narrow sheet last showed, so a
  // sheet sliding away keeps its content instead of emptying mid-fall.
  const [sheetRightView, setSheetRightView] = useState<"ai" | "traces">("ai");
  useEffect(() => {
    if (isNarrow && sidePanel) setSheetRightView(sidePanel);
  }, [isNarrow, sidePanel]);
  const [tocSavedState, setTocSavedState] = useState<TocSavedState | undefined>(undefined);
  const [chapters, setChapters] = useState<TocChapter[]>([]);
  const [currentChapterIndex, setCurrentChapterIndex] = useState(-1);
  const [chapterPaletteOpen, setChapterPaletteOpen] = useState(false);
  const [currentSectionIndex, setCurrentSectionIndex] = useState(-1);
  const [progress, setProgress] = useState(0);
  const [chapterProgress, setChapterProgress] = useState(0);
  const [pageInfo, setPageInfo] = useState<ReaderPageInfo | null>(null);
  // The unrounded position the reading-pace estimate is measured in (EPUB only).
  const [pacePosition, setPacePosition] = useState<PacePosition | null>(null);
  const currentCfiRef = useRef<string | null>(null);
  // The same location as state, for the views that must follow every move.
  const [liveLocation, setLiveLocation] = useState<string | null>(null);
  // P1.5/P1.6 (click-cycle readout + scrubber) are scoped to paginated EPUBs —
  // the exact boundary `getReaderCapabilities` already draws between "genuine
  // EPUB" and everything that must degrade (PDF's own page/zoom readout,
  // and text books, both keep their existing footer untouched).
  const supportsScrubber = (book?.render_format || book?.format) === "epub";
  // P1.2 search runs on `view.search()`, which only exists for the foliate
  // view — text books bypass it entirely (isTextBook), and PDF sections have
  // no `createDocument` for it to walk, so whole-book search would silently
  // find nothing there. Scoped to EPUB only, same boundary as the scrubber.
  const supportsSearch = (book?.render_format || book?.format) === "epub";
  const {
    pushJump,
    popJump,
    notifyLocationChanged,
    visible: jumpHistoryVisible,
    label: jumpHistoryLabel,
  } = useJumpHistory(bookId);
  const [bookReady, setBookReady] = useState(false);
  const [readerError, setReaderError] = useState<ReaderOpenError | null>(null);
  const [readerRetry, setReaderRetry] = useState(0);
  const [textInitialLocation, setTextInitialLocation] = useState<string | null>(null);
  // Which book's settings read has finished — success or failure, since a
  // failed read just means the reader opens on defaults. `dbSettingsLoadedRef`
  // deliberately tracks only the success case (it gates per-book override
  // writes); this one gates the foliate open, which must happen either way.
  const [settingsSettledBookId, setSettingsSettledBookId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ReaderInteraction | null>(null);
  const [selectedNoteAnchor, setSelectedNoteAnchor] = useState<ReaderNoteAnchor | null>(null);
  const passiveVocabToggleRevisionRef = useRef(0);
  const [readerToast, setReaderToast] = useState<string | null>(null);
  /** Where the phone's sheets render: beside the page that recedes, not inside it. */
  const [sheetHost, setSheetHost] = useState<HTMLDivElement | null>(null);
  const [diagnosticsPanelOpen, setDiagnosticsPanelOpen] = useState(false);
  const [showStuckHint, setShowStuckHint] = useState(false);
  const [readerRect, setReaderRect] = useState<SerializableRect | null>(null);
  const [aiContext, setAiContext] = useState<{ text: string; cfi?: string; analysis?: string; focusWord?: string } | undefined>();
  const [initialChatId, setInitialChatId] = useState<string | undefined>();
  const [aiStreaming, setAiStreaming] = useState(false);
  const [activeVocabCfi, setActiveVocabCfi] = useState<string | null>(null);
  const [translation, setTranslation] = useState<{
    x: number;
    y: number;
    text: string;
    context?: string;
    cfi?: string;
  } | null>(null);
  const [customAction, setCustomAction] = useState<{
    interaction: ReaderInteraction;
    action: { name: string; prompt: string };
  } | null>(null);
  const [footnote, setFootnote] = useState<FootnotePopoverData | null>(null);
  const {
    readerSettings,
    globalReaderSettings,
    setReaderSettings,
    readerSettingsRef,
    settingsLoadedBookRef: dbSettingsLoadedRef,
    bookOverrides,
    loadReaderSettingsSources,
    handleReaderSettingsChange,
    restoreBookOverrides,
    undoRestoreBookOverrides,
    promoteBookOverrides,
    undoPromoteBookOverrides,
  } = useReaderSettingsSync(bookId);
  const {
    adoptReadingAssistanceSettings,
    autoHighlightLookupsRef,
    doubleClickQuickLookup,
    doubleClickQuickLookupRef,
    learningCardConfig,
    markMatchingWordsRef,
    markerStyle,
    markerStyleRef,
    passiveVocab,
    preglossEnabled,
    weaveEnabled,
    weavePercent,
    readerBindings,
    readerBindingsRef,
    sentenceGlossEnabled,
    setMarkerStyle,
    setPassiveVocab,
    showMenuShortcuts,
    tripleClickQuickSelectRef,
    tripleClickScopeRef,
  } = useReadingAssistanceSettings();
  const {
    learningCards,
    topLearningCardId,
    setTopLearningCardId,
    openLearningCard,
    closeLearningCard,
    foldLearningCards,
    unfoldLearningCards,
    setLearningCardLoading,
    selectionMenuRowCount,
  } = useLearningCards({ learningCardConfig, supportsManualAnnotations, onToast: setReaderToast });
  // Below the breakpoint there is no ear, so nothing folds there.
  const foldedCards = foldedEar(isNarrow ? [] : learningCards);
  const earHoldsCards = foldedCards.count > 0;
  const [bindingHud, setBindingHud] = useState<string | null>(null);
  const dismissBindingHud = useCallback(() => setBindingHud(null), []);
  const bindingHudTimerRef = useRef<number | null>(null);
  const lastBindingHudRef = useRef({ message: "", shownAt: 0 });
  useEffect(() => () => {
    if (bindingHudTimerRef.current !== null) window.clearTimeout(bindingHudTimerRef.current);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<{ id: string; title: string; author: string }>("book-metadata-changed", (event) => {
      if (event.payload.id !== bookId) return;
      setBook((current) => current ? {
        ...current,
        title: event.payload.title,
        author: event.payload.author,
      } : current);
      if (isStandaloneWindow) appWindow.setTitle(event.payload.title).catch(() => {});
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bookId]);

  const settingsAnchorRef = useRef<HTMLButtonElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const readerViewportRef = useRef<HTMLElement>(null);
  // The same node as `readerViewportRef`, kept in state so effects can wait for
  // it. A plain ref is not enough: <main> does not exist during the loading
  // return above, so a mount-time effect would find `null` and never look
  // again — which left `readerRect` null for the whole session and made the
  // learning card measure itself against the window instead of the page.
  const [readerViewportEl, setReaderViewportEl] = useState<HTMLElement | null>(null);
  const attachReaderViewport = useCallback((node: HTMLElement | null) => {
    readerViewportRef.current = node;
    setReaderViewportEl(node);
  }, []);
  const viewRef = useRef<FoliateView | null>(null);
  // Every relocate: the jump pill's fade count, and the bookmark ear collecting
  // a learning card whose sentence the page turn took away (`answer-fold.ts`).
  const handleLocationChanged = useCallback(() => {
    notifyLocationChanged();
    const view = viewRef.current;
    if (!view) return;
    foldLearningCards((interaction) => (
      canFoldWithPage(interaction) && isAnchorOffPage(placeOnPage(view, interaction.location))
    ));
  }, [notifyLocationChanged, foldLearningCards]);
  const searchNavigationClosingRef = useRef(false);
  useEffect(() => {
    if (!supportsSearch || !bookReady) return;
    const accent = getReaderThemeVars(readerSettings.theme, readerSettings.customTheme)?.["--color-accent"] ?? "#b4561f";
    viewRef.current?.setSearchAccent(accent);
  }, [bookReady, readerSettings.theme, readerSettings.customTheme, supportsSearch]);
  useEffect(() => {
    if (searchOpen) return;
    if (searchNavigationClosingRef.current) {
      searchNavigationClosingRef.current = false;
      const view = viewRef.current;
      const timer = window.setTimeout(() => {
        if (viewRef.current === view) view?.clearSearch();
      }, 3000);
      return () => window.clearTimeout(timer);
    }
    viewRef.current?.clearSearch();
  }, [bookId, searchOpen]);
  // Raw dwell/exposure collection for the future mastery/review engine
  // (docs/impls/archive/reading-driven-mastery-and-review.md) — collection and
  // persistence only, no scoring happens here. See
  // src-tauri/migrations/037_reading_behavior.sql for the schema and
  // src/pages/reader/reading-behavior.ts for the batching logic. Declared
  // early, alongside viewRef, because openLearningInteraction/
  // handleLookupSuccess below need recordReadingOperation.
  const flushReadingBehavior = useCallback(async (screens: FinalizedScreen[]) => {
    await invoke("record_reading_behavior_batch", { screens });
  }, []);
  const currentChapterTitle = currentChapterIndex >= 0 && currentChapterIndex < chapters.length
    ? chapters[currentChapterIndex].title
    : null;
  const { recordOperation: recordReadingOperation } = useReadingBehaviorTracking({
    bookId: bookId ?? null,
    enabled: true,
    readerReady: bookReady,
    chapter: currentChapterTitle,
    viewRef,
    flush: flushReadingBehavior,
  });
  const continuousReadAloudLabels = useMemo(() => ({
    reading: t("reader.continuousReadAloud.reading"),
    paused: t("reader.continuousReadAloud.paused"),
    finished: t("reader.continuousReadAloud.finished"),
    failed: t("reader.continuousReadAloud.failed"),
    retry: t("reader.continuousReadAloud.retry"),
    restart: t("reader.continuousReadAloud.restart"),
    leaveAtEnd: t("reader.continuousReadAloud.leaveAtEnd"),
    previous: t("reader.continuousReadAloud.previous"),
    next: t("reader.continuousReadAloud.next"),
    pause: t("reader.continuousReadAloud.pause"),
    resume: t("reader.continuousReadAloud.resume"),
    stop: t("reader.continuousReadAloud.stop"),
    collapse: t("reader.continuousReadAloud.collapse"),
    expand: t("reader.continuousReadAloud.expand"),
    preparing: t("reader.continuousReadAloud.preparing"),
    lastSentence: t("reader.continuousReadAloud.lastSentence"),
    chapterProgress: t("reader.continuousReadAloud.chapterProgress"),
    position: (index: number, total: number) => t("reader.continuousReadAloud.position", { index, total }),
    timeLeft: (minutes: number) => t("reader.continuousReadAloud.timeLeft", { minutes }),
    speed: (rate: number) => t("reader.continuousReadAloud.speed", { rate }),
  }), [t]);
  const resolveExportChapter = useCallback(async (cfi: string) => (await viewRef.current?.getTOCItemOf(cfi))?.label, []);
  // Text currently visible in the reader: foliate reports the visible Range
  // with every relocate. Captured lazily at AI send time; PDFs and unloaded
  // views simply yield nothing.
  const getViewportText = useCallback((): string | undefined => {
    try {
      const range = viewRef.current?.lastLocation?.range as Range | undefined;
      const text = range?.toString().trim();
      return text || undefined;
    } catch {
      return undefined;
    }
  }, []);
  // 「本章」's people list reads the same live position the AI's unread-pages
  // guard does, so nobody shows before the page that names them.
  const readPeoplePosition = useCallback(() => ({
    location: currentCfiRef.current,
    viewportText: getViewportText()?.slice(0, 2000),
  }), [getViewportText]);
  // The reader's live selection, for the AI composer to attach on its own.
  // Without this a selected sentence reached the model only if the reader
  // explicitly quoted it; a plain selection fell through to the whole viewport,
  // and the answer could not tell which sentence was being asked about.
  // What the selection said just before a finger's selection had to be dropped
  // (see `clearReaderSelection`). The quote survives the highlight so the AI
  // composer can still offer it.
  const stashedSelectionRef = useRef<{ text: string; cfi?: string } | undefined>(undefined);
  const getSelectionQuote = useCallback((): { text: string; cfi?: string } | undefined => {
    try {
      const view = viewRef.current;
      for (const content of view?.renderer?.getContents?.() ?? []) {
        const doc = content?.doc as Document | undefined;
        const range = doc ? selectedRange(doc) : null;
        const text = range?.toString().trim();
        if (!range || !text) continue;
        return { text, cfi: view?.getCFI(content.index, range) || undefined };
      }
    } catch {
      // A torn-down frame simply yields no selection.
    }
    return stashedSelectionRef.current;
  }, []);
  /**
   * iOS draws the selection highlight and its two round handles in a system
   * layer above the page, so nothing rendered by the app can cover them: the
   * selection menu closes and the highlight stays sitting on top of whatever
   * opened in its place — the AI panel, most visibly. Dropping the selection is
   * the only way to take that layer back. A mouse has no such layer and a
   * lingering highlight there is ordinary, so this is a finger-only measure.
   */
  const clearReaderSelection = useCallback(() => {
    if (!isCoarsePointer()) return;
    stashedSelectionRef.current = getSelectionQuote();
    for (const content of viewRef.current?.renderer?.getContents?.() ?? []) {
      (content?.doc as Document | undefined)?.defaultView?.getSelection()?.removeAllRanges();
    }
  }, [getSelectionQuote]);
  // The selection outlives the menu it opened, so the menu closing is when to
  // drop it — whether it closed on a tap outside, on an action, or because
  // something else took the screen. A menu opening means a fresh selection,
  // which retires the quote stashed from the previous one.
  const menuWasOpenRef = useRef(false);
  useEffect(() => {
    const open = contextMenu !== null;
    if (open) stashedSelectionRef.current = undefined;
    else if (menuWasOpenRef.current) clearReaderSelection();
    menuWasOpenRef.current = open;
  }, [contextMenu, clearReaderSelection]);
  const rightSlotRef = useRef<HTMLDivElement>(null);
  const { handlePanelResizePointerDown, panelRef, panelWidth } = useSidePanelResize(viewRef, viewerRef, !isNarrow, rightSlotRef);
  // 「停靠」: an answer card moving into the right card (`dock-morph.ts`).
  const prepareDockMorph = useDockMorph(panelRef, isNarrow);
  // Pinning or unpinning a card is the one thing that changes the page's
  // width, and it does so in one transition: hold the page still through it
  // and reflow once at the end. Before paint, so the freeze reads the width
  // the page had before the slot started to move.
  const dock = useDockTransition(viewRef, viewerRef);
  // `--motion-base`, the cards' slide.
  const leftCardLingering = useLingering(sides.left.mode !== "closed", 220);
  const rightCardLingering = useLingering(sides.right.mode !== "closed", 220);
  const leftSlotRef = useRef<HTMLDivElement>(null);
  // Where the right card floats: measured each time it opens floating (see
  // `placeRightCard`). A float with no room beside the text is laid out pinned
  // — "seated" — without becoming the reader's pin preference.
  const [rightFit, setRightFit] = useState<RightCardPlacement | null>(null);
  const rightSeated = !isNarrow && sides.right.mode === "float" && rightFit?.mode === "pinned";
  const rightShift = !isNarrow && sides.right.mode === "float" && rightFit?.mode === "float" ? rightFit.shift : 0;
  const rightLayoutMode = rightSeated ? "pinned" : sides.right.mode;
  const leftSlot = slotWidth(sides.left, LEFT_CARD_WIDTH, isNarrow);
  const rightSlot = slotWidth({ ...sides.right, mode: rightLayoutMode }, panelWidth ?? RIGHT_CARD_WIDTH, isNarrow);
  const previousSlotsRef = useRef({ left: leftSlot, right: rightSlot });
  useLayoutEffect(() => {
    const previous = previousSlotsRef.current;
    previousSlotsRef.current = { left: leftSlot, right: rightSlot };
    if (previous.left !== leftSlot) {
      dock(leftSlotRef.current);
      return;
    }
    if (previous.right === rightSlot) return;
    // A drag on a pinned card has already moved the slot to its final width
    // (`useSidePanelResize`), and released its own freeze: nothing to hold.
    const slot = rightSlotRef.current;
    if (slot && Math.round(slot.getBoundingClientRect().width) === rightSlot) return;
    dock(slot);
  }, [leftSlot, rightSlot, dock]);
  const {
    zoom,
    zoomRef,
    fitPctRef,
    handleZoom,
    handleZoomFit,
    restoreSavedZoom,
  } = useReaderZoom({
    bookId,
    bookFormat: book?.format,
    viewRef,
    settingsLoadedBookRef: dbSettingsLoadedRef,
  });
  const {
    ocrAvailable,
    ocrHudOpen,
    setOcrHudOpen,
    ocrPackage,
    ocrJob,
    onMissingPdfTextIntent,
    openOcrSettings,
    startOcr,
    retryOcr,
  } = useReaderOcr({
    book,
    bookId,
    bookReady,
    pageInfo,
    setBook,
    currentCfiRef,
    viewRef,
    dismissBindingHud,
    onToast: setReaderToast,
  });

  const {
    effectiveProgressReadoutMode,
    progressReadoutText,
    cycleProgressReadoutMode,
    resetProgressReadout,
    restoreProgressReadout,
  } = useProgressReadout({
    bookId,
    supportsScrubber,
    bookReady,
    pageInfo,
    pacePosition,
    progress,
    readerSettings,
  });
  const textReaderNavigateRef = useRef<((location: string, flash?: boolean) => boolean) | null>(null);

  // A short human-readable description of "here", for the jump-history entry
  // (P1.3) a push records. Kept behind a stable-identity ref wrapper because
  // it's called from long-lived closures (the foliate view's own event
  // listeners) that must not be recreated every time the chapter changes.
  const getCurrentJumpLabel = useCallback(
    () => (
      currentChapterIndex >= 0 && currentChapterIndex < chapters.length
        ? chapters[currentChapterIndex].title
        : t("reader.jumpHistory.here")
    ),
    [chapters, currentChapterIndex, t],
  );
  const getCurrentJumpLabelRef = useRef(getCurrentJumpLabel);
  useEffect(() => {
    getCurrentJumpLabelRef.current = getCurrentJumpLabel;
  }, [getCurrentJumpLabel]);
  const getCurrentLabel = useCallback(() => getCurrentJumpLabelRef.current(), []);

  // The bare navigate, with no history push — used both by `navigateToCfi`/
  // `navigateToChapter` below (which do push) and by the "return" action
  // itself (which must not push a new entry for the pop it just performed).
  const goToLocation = useCallback((location: string) => {
    if (isTextBook) textReaderNavigateRef.current?.(location);
    else viewRef.current?.goTo(location).catch((error: unknown) => {
      logIgnoredError("reader.goto-location", error);
    });
  }, [isTextBook]);

  const navigateToChapter = useCallback((href: string) => {
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    goToLocation(href);
  }, [getCurrentJumpLabel, goToLocation, pushJump]);

  const navigateToCfi = useCallback((cfi: string) => {
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    goToLocation(cfi);
  }, [getCurrentJumpLabel, goToLocation, pushJump]);

  /**
   * The P1.6 scrubber's commit — fired once, on pointer release (or a
   * discrete keyboard step), never while dragging. Pushes the jump-history
   * entry first, exactly like every other jump entry point, then navigates by
   * whole-book fraction (the unit the scrubber itself works in).
   */
  const handleScrubberCommit = useCallback((fraction: number) => {
    const view = viewRef.current;
    if (!view) return;
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    view.goToFraction(fraction).catch((error: unknown) => {
      logIgnoredError("reader.scrubber-navigate", error);
    });
  }, [getCurrentJumpLabel, pushJump]);

  /**
   * The return pill / ⌘[ / Alt+← action: pop the last jump and land back on
   * it. Returns whether there was anything to return to, so keyboard handlers
   * know whether to swallow the keystroke (P1.3).
   */
  const handleJumpBack = useCallback((): boolean => {
    const entry = popJump();
    if (!entry) return false;
    goToLocation(entry.location);
    return true;
  }, [goToLocation, popJump]);

  const textReaderPageNavigationRef = useRef<{ prev: () => void; next: () => void } | null>(null);
  const [textNavigationRegistration, setTextNavigationRegistration] = useState(0);
  const chaptersRef = useRef<TocChapter[]>([]);
  const pendingWordClickRef = useRef<number | null>(null);
  const pendingSelectionMenuRef = useRef<number | null>(null);
  const readerInteractionGenerationRef = useRef(0);
  const forceClickSuppressedUntilRef = useRef(0);
  /** A panel word lookup just answered this gesture — see `lookupWordInPanel`. */
  const panelLookupSuppressUntilRef = useRef(0);
  const annotationClickDocumentRef = useRef<Document | null>(null);
  const {
    markState,
    contextMenuRequestRef,
    bumpContextMenuRequest,
    resetMarkState,
    dismissMarkState,
    loadMarkState,
  } = useContextMarkState(bookId, markerStyleRef);

  const handleTextBookReady = useCallback((document: TextBookDocument) => {
    const textChapters = document.toc.map((entry, sectionIndex) => ({
      title: entry.title,
      href: textLocation(entry.source_offset),
      targetHref: textLocation(entry.source_offset),
      depth: entry.depth,
      sectionIndex,
    }));
    chaptersRef.current = textChapters;
    setChapters(textChapters);
    setCurrentChapterIndex((current) => current < 0 ? 0 : current);
    setBookReady(true);
    setReaderError(null);
  }, []);

  const queueReadingProgress = useCallback((
    targetBookId: string,
    nextProgress: number,
    cfi: string,
  ) => {
    progressWriter.queue(targetBookId, nextProgress, cfi);
    setLiveLocation(cfi);
  }, [progressWriter]);

  // The book-finished hint's own action (docs/impls/archive/reading-flow-decisions-2026-08-06.md
  // §2.2's fallback): the exact same command a manual "mark as finished" from
  // the shelf's context menu runs. Optimistic locally for the same reason the
  // auto-finish path above is — waiting on a refetch would leave the hint
  // sitting on screen for another render or two after the click that was
  // supposed to remove it.
  const markReaderBookFinished = useCallback(() => {
    if (!bookId) return;
    setBook((current) => current && current.id === bookId
      ? { ...current, status: "finished", progress: 100 }
      : current);
    void markFinished(bookId);
  }, [bookId]);

  useEffect(() => retainReadingProgress(progressWriter, () => {
    setReaderToast(t("notes.saveFailed"));
  }, bookId), [bookId, progressWriter, t]);

  const handleTextBookProgress = useCallback((
    nextProgress: number,
    textLocationValue: string,
    chapterIndex: number,
    details?: TextReaderProgressDetails,
  ) => {
    setProgress(nextProgress);
    setChapterProgress(details?.chapterProgress ?? nextProgress);
    setPageInfo(details?.page ?? null);
    currentCfiRef.current = textLocationValue;
    setCurrentChapterIndex(chapterIndex);
    setCurrentSectionIndex(chapterIndex);
    if (bookId) queueReadingProgress(bookId, nextProgress, textLocationValue);
    // The text-book equivalent of foliate's `relocate` — same fade-counter feed (P1.3).
    notifyLocationChanged();
  }, [bookId, notifyLocationChanged, queueReadingProgress]);

  const cancelPendingWordClick = useCallback(() => {
    if (pendingWordClickRef.current !== null) {
      window.clearTimeout(pendingWordClickRef.current);
      pendingWordClickRef.current = null;
    }
  }, []);

  const cancelPendingSelectionMenu = useCallback(() => {
    if (pendingSelectionMenuRef.current !== null) {
      window.clearTimeout(pendingSelectionMenuRef.current);
      pendingSelectionMenuRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!readerToast) return;
    const timer = window.setTimeout(() => setReaderToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [readerToast]);

  // Surface a diagnostics escape hatch when a book sits on "Preparing book…"
  // for too long — the hang case that never reaches the error screen.
  useEffect(() => {
    setShowStuckHint(false);
    if (bookReady || !bookId) return;
    const timer = window.setTimeout(() => setShowStuckHint(true), 8000);
    return () => window.clearTimeout(timer);
  }, [bookReady, bookId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "D" || event.key === "d")) {
        event.preventDefault();
        setDiagnosticsPanelOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ⌘[ / Ctrl+[ / Alt+← — the jump-history return (P1.3). Window-level so it
  // also covers TextBookReader, which renders directly in the main document
  // rather than an iframe; EPUB/PDF chapter documents get their own copy of
  // this same combo in useReaderInteractions.ts, since a doc-level listener
  // is the only way to catch it inside a foliate chapter's iframe.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const isReturnJumpShortcut = (
        ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "[")
        || (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft")
      );
      if (!isReturnJumpShortcut) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      handleJumpBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleJumpBack]);

  // ⌘F / Ctrl+F — opens the book search panel (P1.2) and focuses its input.
  // Window-level so it also covers TextBookReader; EPUB/PDF chapter documents
  // get their own copy of this same combo in useReaderInteractions.ts, since a
  // doc-level listener is the only way to catch it inside a foliate chapter's
  // iframe.
  useEffect(() => {
    if (!supportsSearch) return;
    const onKey = (event: KeyboardEvent) => {
      const isSearchShortcut = (
        (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        && (event.key === "f" || event.key === "F")
      );
      if (!isSearchShortcut) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      setSearchOpen(true);
      setTocOpen(false);
      setSettingsOpen(false);
      setSearchFocusToken((token) => token + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [supportsSearch, setSearchOpen, setTocOpen]);

  // Esc, one layer per press (`reader-escape.ts`). A popover, a menu, a
  // dialog or a slide card answers its own Esc; this only acts when none is
  // up. A standalone reader window has no shelf behind it, so its bare page
  // keeps Esc to itself.
  const escapeOverlayOpen = Boolean(
    settingsOpen || exportOpen || contextMenu || translation || customAction || footnote
    || learningCards.length > foldedCards.count || diagnosticsPanelOpen,
  );
  const leaveArmedAtRef = useRef<number | null>(null);
  const handleEscape = useCallback((): boolean => {
    // Another layer above the page answers its own Esc. Not the reader's own
    // phone panels: their sheets are modal dialogs too (`narrowSheetProps`,
    // manageFocus off), and they wait on the "panels" step below to close —
    // bailing here left a system back press unanswered, and it left the book.
    const ownSheetOpen = isNarrow && Boolean(tocOpen || searchOpen || sidePanel);
    const blocking = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="menu"]')]
      .filter((el) => !(ownSheetOpen && el.hasAttribute("data-sheet-detent") && el.getClientRects().length > 0));
    if (blocking.length > 0) return false;
    const step = escapeStep({
      overlayOpen: escapeOverlayOpen,
      chromeOpen,
      narrow: isNarrow,
      narrowPanelOpen: Boolean(tocOpen || searchOpen || sidePanel),
      sides,
    });
    if (step === "chrome") {
      setChromeOpen(false);
    } else if (step === "panels") {
      setTocOpen(false);
      setSearchOpen(false);
      setSidePanel(null);
    } else if (step === "left" || step === "right") {
      dismissFloating(step);
    } else if (step === "leave" && !isStandaloneWindow) {
      const now = Date.now();
      // The back button already means "leave"; only a key needs the second press.
      if (isSystemBack() || confirmsLeave(leaveArmedAtRef.current, now)) {
        leaveArmedAtRef.current = null;
        setReaderToast(null);
        leaveReader();
      } else {
        leaveArmedAtRef.current = now;
        setReaderToast(t("reader.escapeAgainToLeave"));
      }
      return true;
    } else {
      return false;
    }
    leaveArmedAtRef.current = null;
    return true;
  }, [escapeOverlayOpen, chromeOpen, isNarrow, tocOpen, searchOpen, sidePanel, sides, setTocOpen, setSearchOpen, setSidePanel, dismissFloating, leaveReader, t]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      if (handleEscape()) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleEscape]);
  // A bare Esc inside a chapter document is replayed on this one, so the
  // popovers' own listeners and the dispatcher above answer it as they would
  // a press anywhere else.
  const forwardEscape = useCallback(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }, []);

  // Cards and AI answers are lookup surfaces of their own: the same
  // double-click and selection gestures work inside them, one level deeper.
  const lookupWordInPanel = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    origin?: ReaderInteraction,
  ) => {
    cancelPendingSelectionMenu();
    if (isInteractiveReaderTarget(event.target)) return;
    const interaction = detachedInteraction(
      wordRangeAtPoint(document, event.clientX, event.clientY),
      event.currentTarget,
      "word-quick-lookup",
    );
    if (!interaction) return;
    event.preventDefault();
    setContextMenu(null);
    // A double-tap selects the word as well as reporting itself as a
    // double-click, so the touch selection path is about to see a settled
    // selection and ask for a menu over the card this just opened. Under a
    // mouse the ordering settles it — `mouseup` schedules, `dblclick` arrives
    // after and cancels — but the touch path's own settle delay puts it last,
    // so it needs telling. Long enough to cover that delay and the opener's
    // debounce, far short of the 500 ms a deliberate long press takes to
    // start a new selection.
    panelLookupSuppressUntilRef.current = Date.now() + 400;
    openLearningCard(withInheritedContext(interaction, origin));
  }, [cancelPendingSelectionMenu, openLearningCard]);

  // Takes only the element the gesture belongs to, not a full mouse event:
  // under a finger there is no mouse event to take. `usePanelTextSelection`
  // calls this from `selectionchange` with the surface it watches, and a real
  // `MouseEvent` from the desktop path still satisfies the same shape.
  const openPanelSelectionMenu = useCallback((
    source: PanelSelectionSource,
    origin?: ReaderInteraction,
  ) => {
    if (Date.now() < panelLookupSuppressUntilRef.current) return;
    const root = source.currentTarget;
    cancelPendingSelectionMenu();
    pendingSelectionMenuRef.current = window.setTimeout(() => {
      pendingSelectionMenuRef.current = null;
      const found = detachedInteraction(selectedRange(document), root, "selection-menu");
      if (!found) return;
      const interaction = withInheritedContext(found, origin);
      // Nothing to show beats an empty bordered box. Selecting text is a
      // constant gesture, so this stays silent — no toast (see 5.3 of the spec).
      if (selectionMenuRowCount(interaction) === 0) return;
      resetMarkState();
      setContextMenu(interaction);
    }, 220);
  }, [cancelPendingSelectionMenu, resetMarkState, selectionMenuRowCount]);

  const openLearningInteraction = useCallback((interaction: ReaderInteraction) => {
    // A word/phrase/passage selection is itself reading engagement, whether
    // or not it goes on to open a menu or a lookup — see reading-behavior.ts.
    recordReadingOperation("selection");
    cancelPendingWordClick();
    cancelPendingSelectionMenu();
    if (interaction.trigger !== "word-quick-lookup") {
      // Same silent skip as the panel menu: an emptied action list means no menu,
      // not an empty one. Double-click lookup goes on working — it is the branch
      // below, and it never asked the menu for permission.
      if (selectionMenuRowCount(interaction) === 0) return;
      loadMarkState(interaction);
      setContextMenu(interaction);
      return;
    }
    dismissMarkState();
    setContextMenu(null);
    openLearningCard(interaction);
  }, [
    cancelPendingSelectionMenu,
    cancelPendingWordClick,
    dismissMarkState,
    loadMarkState,
    openLearningCard,
    recordReadingOperation,
    selectionMenuRowCount,
  ]);

  // A tap on a pregloss gloss. The card is local and instant; only its
  // 详细讲讲 reaches AI, by handing the word on to the ordinary lookup card.
  const [preglossCard, setPreglossCard] = useState<{ interaction: ReaderInteraction; item: PreglossCardItem } | null>(null);
  const openPreglossCard = useCallback((interaction: ReaderInteraction, data: string) => {
    try {
      const item = JSON.parse(data) as PreglossCardItem;
      if (item && typeof item.lemma === "string" && typeof item.gloss === "string") {
        setContextMenu(null);
        setPreglossCard({ interaction, item });
      }
    } catch {
      // A wrapper whose payload does not parse is just a word.
    }
  }, []);
  const closePreglossCard = useCallback(() => setPreglossCard(null), []);
  const handlePreglossAction = useCallback(async (action: PreglossCardAction) => {
    if (!preglossCard) return;
    const { interaction, item } = preglossCard;
    const feedback = (known: boolean, source: "know_button" | "lookup") => invoke("pregloss_feedback", {
      input: { lemma: item.lemma, kind: item.kind, level: item.level, known, source, bookId: bookId ?? null },
    }).then(() => window.dispatchEvent(new Event(PREGLOSS_CHANGED_EVENT)));
    try {
      if (action === "know") {
        await feedback(true, "know_button");
      } else if (action === "collect") {
        await saveVocabWord({
          bookId: bookId ?? null,
          word: interaction.text,
          gloss: item.gloss,
          contextSentence: interaction.context || null,
          cfi: interaction.location || null,
        });
        window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
      } else {
        void feedback(false, "lookup").catch(() => {});
        openLearningCard({ ...interaction, trigger: "word-quick-lookup" });
      }
      setPreglossCard(null);
    } catch (error) {
      console.error("Pregloss card action failed:", error);
      setReaderToast(t("learningCard.pregloss.failed"));
    }
  }, [bookId, openLearningCard, preglossCard, t]);

  // A tap on a sentence's translation line. Like the pregloss card, local
  // and instant; 详细讲讲 hands the sentence to the ordinary lookup card.
  const [sentenceGlossCard, setSentenceGlossCard] = useState<{ interaction: ReaderInteraction; item: SentenceGlossCardItem } | null>(null);
  const openSentenceGlossCard = useCallback((interaction: ReaderInteraction, data: string) => {
    try {
      const item = JSON.parse(data) as SentenceGlossCardItem;
      if (item && typeof item.key === "string" && typeof item.translation === "string") {
        setContextMenu(null);
        setSentenceGlossCard({ interaction, item });
      }
    } catch {
      // A line whose payload does not parse opens nothing.
    }
  }, []);
  const closeSentenceGlossCard = useCallback(() => setSentenceGlossCard(null), []);
  const sentenceGlossFeedback = useCallback((sentence: string, level: string | null, known: boolean, source: "know_button" | "lookup") => invoke("sentence_gloss_feedback", {
    input: { sentence, level, known, source, bookId: bookId ?? null },
  }).then(() => window.dispatchEvent(new Event(SENTENCE_GLOSS_CHANGED_EVENT))), [bookId]);
  const handleSentenceGlossAction = useCallback(async (action: SentenceGlossCardAction) => {
    if (!sentenceGlossCard) return;
    const { interaction, item } = sentenceGlossCard;
    try {
      if (action === "know") {
        await sentenceGlossFeedback(item.sentence, item.level, true, "know_button");
      } else {
        void sentenceGlossFeedback(item.sentence, item.level, false, "lookup").catch(() => {});
        openLearningCard({ ...interaction, trigger: "selection-menu" });
      }
      setSentenceGlossCard(null);
    } catch (error) {
      console.error("Sentence translation card action failed:", error);
      setReaderToast(t("learningCard.sentenceGloss.failed"));
    }
  }, [openLearningCard, sentenceGlossCard, sentenceGlossFeedback, t]);
  // Translating a whole sentence by hand says sentences like it are hard
  // for this reader, so the threshold comes down a little.
  useEffect(() => {
    if (!translation || !sentenceGlossEnabled || !isSentenceLookup(translation.text)) return;
    void sentenceGlossFeedback(translation.text, null, false, "lookup").catch(() => {});
  }, [sentenceGlossEnabled, sentenceGlossFeedback, translation]);
  // A tap on a swapped word. Opening the card is itself the "don't know"
  // signal; the page is only redrawn once the reader answers.
  const [weaveCard, setWeaveCard] = useState<{ interaction: ReaderInteraction; item: WeaveCardItem } | null>(null);
  const weaveFeedback = useCallback((item: WeaveCardItem, known: boolean, source: "know_button" | "lookup") => invoke("pregloss_feedback", {
    input: { lemma: item.lemma, kind: "new_word", level: item.level, known, source, bookId: bookId ?? null },
  }), [bookId]);
  const openWeaveCard = useCallback((interaction: ReaderInteraction, data: string) => {
    try {
      const item = JSON.parse(data) as WeaveCardItem;
      if (item && typeof item.lemma === "string" && typeof item.english === "string" && typeof item.quote === "string") {
        setContextMenu(null);
        setWeaveCard({ interaction, item });
        void weaveFeedback(item, false, "lookup").catch(() => {});
      }
    } catch {
      // A wrapper whose payload does not parse is just a word.
    }
  }, [weaveFeedback]);
  const closeWeaveCard = useCallback(() => setWeaveCard(null), []);
  const handleWeaveAction = useCallback(async (action: WeaveCardAction) => {
    if (!weaveCard) return;
    const { interaction, item } = weaveCard;
    try {
      if (action === "know") {
        await weaveFeedback(item, true, "know_button");
      } else {
        await saveVocabWord({
          bookId: bookId ?? null,
          word: item.english,
          gloss: item.quote,
          contextSentence: interaction.context || null,
          cfi: interaction.location || null,
        });
        window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: item.english } }));
      }
      window.dispatchEvent(new Event(WEAVE_CHANGED_EVENT));
      setWeaveCard(null);
    } catch (error) {
      console.error("Weave card action failed:", error);
      setReaderToast(t("learningCard.weave.failed"));
    }
  }, [bookId, t, weaveCard, weaveFeedback]);

  const handleLookupSuccess = useCallback((interaction: ReaderInteraction) => {
    // A completed lookup is the strongest engagement signal, and also the
    // §2.1/§2.4 trigger that upweights the OTHER words on this screen — see
    // reading-behavior.ts. Recorded unconditionally, ahead of the
    // auto-highlight-only logic below.
    recordReadingOperation("lookup", interaction.normalizedText || undefined);
    if (!bookId
      || interaction.kind !== "word"
      || !interaction.location
      || !autoHighlightLookupsRef.current) return;

    if (markMatchingWordsRef.current && supportsWordMarkers) {
      // Looking a word up again — often another form of one already marked —
      // must not add a second, overlapping rule. The backend answers with the
      // rule now in force and whether it wrote anything; a no-op needs no
      // repaint.
      invoke<WordMarkRule & { changed: boolean }>("ensure_word_mark_rule", {
        bookId,
        word: interaction.text,
        color: "lookup",
        matchForms: markerStyleRef.current.wordMatchScope === "forms",
      })
        .then((result) => {
          if (!result.changed) return;
          window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: result.normalized_word } }));
        })
        .catch(() => {});
      return;
    }

    if (!supportsManualAnnotations) return;
    invoke("ensure_lookup_occurrence_mark", {
      bookId,
      word: interaction.text,
      location: interaction.location,
    }).then(() => {
      window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: interaction.text } }));
    }).catch(() => {});
  }, [
    autoHighlightLookupsRef,
    bookId,
    markMatchingWordsRef,
    markerStyleRef,
    recordReadingOperation,
    supportsManualAnnotations,
    supportsWordMarkers,
  ]);

  const handleDictionaryGlance = useCallback((interaction: ReaderInteraction, definition: string) => {
    if (!bookId) return;
    // The same screen-level signal a card lookup emits, at full strength: the
    // 1.5× boost the OTHER words on this screen get is justified by "the
    // reader is working through this screen word by word", which a dictionary
    // check proves exactly as well as an AI card does. The glanced word itself
    // lands in `lookedUpWords` and so collects no boost of its own.
    recordReadingOperation("lookup", interaction.normalizedText || undefined);
    // Half a lookup's worth of demotion, plus a lifetime tally that files the
    // word into the watchlist on its fourth glance — see
    // docs/impls/archive/dictionary-glance-mastery.md.
    invoke<{ entered_watchlist: boolean }>("record_dictionary_glance", {
      input: {
        bookId,
        word: interaction.text,
        definition,
        contextSentence: interaction.context || null,
        cfi: interaction.location || null,
      },
    }).then((outcome) => {
      if (!outcome.entered_watchlist) return;
      window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
    }).catch(() => {
      // A glance is a background signal; a failed one is not worth a toast.
    });
  }, [bookId, recordReadingOperation]);

  const handleTextBookError = useCallback((error: string) => {
    setReaderError(toReaderOpenError(error, "text"));
    setBookReady(false);
  }, []);

  const registerTextBookNavigation = useCallback((navigateText: (location: string, flash?: boolean) => boolean) => {
    textReaderNavigateRef.current = navigateText;
    setTextNavigationRegistration((value) => value + 1);
  }, []);

  const registerTextBookPageNavigation = useCallback((navigation: { prev: () => void; next: () => void }) => {
    textReaderPageNavigationRef.current = navigation;
  }, []);

  const handleTextHighlightClick = useCallback((highlight: Highlight, rect: DOMRect, fallbackText?: string) => {
    const text = highlight.text_content?.trim() || fallbackText?.trim();
    if (!text) return;
    cancelPendingWordClick();
    pendingWordClickRef.current = window.setTimeout(() => {
      pendingWordClickRef.current = null;
      openLearningInteraction({
        trigger: "selection-menu",
        kind: classifySelection(text),
        text,
        normalizedText: normalizeInteractionText(text),
        context: text,
        location: highlight.cfi_range,
        anchorRect: serializableRect(rect),
        source: "text",
        format: "text",
      });
    }, 240);
  }, [cancelPendingWordClick, openLearningInteraction]);

  // The wide top bar fades after two page turns (`chrome-fade.ts`). Settings
  // hang from it and a floating card is a moment of looking around, so either
  // holds it up; a pinned card is part of the page and does not.
  const {
    faded: chromeFaded,
    noteTurn: noteChromeTurn,
    hoverHandlers: chromeHoverHandlers,
  } = useChromeFade(
    isNarrow || settingsOpen || exportOpen
    || sides.left.mode === "peek" || sides.left.mode === "float" || sides.right.mode === "float",
  );

  const turnReaderPage = useCallback((direction: "previous" | "next") => {
    setContextMenu(null);
    noteChromeTurn();
    const performTurn = async () => {
      if (isTextBook) {
        textReaderPageNavigationRef.current?.[direction === "previous" ? "prev" : "next"]();
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      await (direction === "previous" ? view.prev() : view.next());
    };
    const settings = readerSettingsRef.current;
    return runPageTurnTransition({
      animation: settings.readingMode === "paginated" ? settings.pageTurnAnimation : "none",
      direction,
      viewport: readerViewportRef.current,
      turn: performTurn,
    });
  }, [isTextBook, readerSettingsRef, noteChromeTurn]);

  const {
    blockPageTurnKeyboard,
    handlePageTurnContextMenu,
    handlePageTurnKeyDown,
    handlePageTurnMouseDown,
    handlePageTurnWheel,
    handleSwipePageTurn,
  } = usePageTurnInput({
    bookFormat: book?.format,
    settingsRef: readerSettingsRef,
    readerViewportRef,
    panelRef,
    // Cards are meant to stay open while reading, so they do not block paging.
    overlayOpen: Boolean(settingsOpen || contextMenu || translation || customAction || chapterPaletteOpen),
    sidePanelOpen: Boolean(sidePanel),
    turnPage: turnReaderPage,
    onPdfZoom: handleZoom,
    onPdfZoomFit: handleZoomFit,
  });

  /**
   * What a tap on the page does below the breakpoint (`tap-zones.ts` decides
   * which zone it landed in).
   *
   * The two paging zones go through `handleSwipePageTurn`, not through
   * `turnReaderPage` directly, so a tap inherits everything the swipe already
   * has: the dispatcher's coalescing, "no page turn while an overlay is open",
   * and the paginated-flow gate — in continuous flow there is no page to turn
   * and the outer zones simply do nothing, while the middle one still raises
   * the chrome.
   *
   * Taps commit immediately: whether a tap is a lookup or a turn is decided
   * by where it lands — on a word it looks the word up, on blank space it
   * pages (the narrow branch in `useReaderInteractions`) — not by a timing
   * window. With no double-click grace, fast tap-paging never stalls; the
   * accepted cost is the occasional page-turn tap that grazes a word and
   * opens its card instead.
   */
  const handleTapZone = useCallback((zone: TapZone) => {
    if (zone === "menu") {
      setChromeOpen((open) => !open);
      return;
    }
    handleSwipePageTurn(zone);
  }, [handleSwipePageTurn]);

  const tocChapters = useMemo(() => chapters.map((chapter, i) => ({
    title: chapter.title,
    page: i + 1,
    depth: chapter.depth,
    disabled: !chapter.targetHref,
  })), [chapters]);

  // P1.6's chapter tick marks: TOC chapters mapped onto whole-book fractions
  // via the raw section start fractions foliate-js already tracks. Guarded to
  // paginated EPUBs and to a book that's actually ready, since `chapters` is
  // briefly stale (last book's) during the load transition. Computed in an
  // effect rather than a memo because it reads `viewRef.current` — a ref
  // read has to happen outside render.
  // The desktop footer's floating scrubber: up while the pointer rests on the
  // footer or focus is inside it, down a beat after it leaves — long enough to
  // cross the gap from the readout to the track without the card dropping.
  const [footerScrubberOpen, setFooterScrubberOpen] = useState(false);
  const footerScrubberTimer = useRef(0);
  const openFooterScrubber = useCallback(() => {
    window.clearTimeout(footerScrubberTimer.current);
    setFooterScrubberOpen(true);
  }, []);
  const closeFooterScrubberSoon = useCallback(() => {
    window.clearTimeout(footerScrubberTimer.current);
    footerScrubberTimer.current = window.setTimeout(() => setFooterScrubberOpen(false), 200);
  }, []);
  useEffect(() => () => window.clearTimeout(footerScrubberTimer.current), []);
  const footerPagesLeft = pagesLeftInSection(pageInfo);
  const footerScrubberLabel = [
    currentChapterTitle,
    footerPagesLeft > 0 ? t("reader.side.pagesLeft", { count: footerPagesLeft }) : null,
  ].filter(Boolean).join(" · ");
  // Where the lines sit inside the page viewport, so the spine can span the
  // text and nothing else. A paginated EPUB keeps foliate's own top and bottom
  // margin (48px, `--_margin` in `paginator.js`) and caps the text block at
  // 1440px (`--_max-block-size`); every other layout fills the viewport.
  const spineTextBox = useMemo(
    () => (supportsScrubber && readerSettings.readingMode === "paginated"
      ? { margin: 48, maxHeight: 1440 }
      : { margin: 16 }),
    [supportsScrubber, readerSettings.readingMode],
  );
  const [scrubberTicks, setScrubberTicks] = useState<ScrubberTick[]>([]);
  // Keyed to `supportsScrubber`: both scrubbers (the phone's raised chrome and
  // the desktop footer's floating card) come up whether or not the resting
  // readout shows progress, and one with no chapter ticks would be a bare track.
  // Nothing renders these unless a scrubber is on screen, so computing them for
  // a reader who turned the readout off costs one map over the TOC.
  useEffect(() => {
    if (!supportsScrubber || !bookReady) {
      setScrubberTicks([]);
      return;
    }
    try {
      setScrubberTicks(chaptersToTicks(chapters, viewRef.current?.getSectionFractions?.() ?? []));
    } catch {
      setScrubberTicks([]);
    }
  }, [supportsScrubber, bookReady, chapters]);

  // The left spine's chapter boundaries. Any format foliate can report section
  // starts for; the rest get one segment for the whole book.
  const [sectionFractions, setSectionFractions] = useState<number[]>([]);
  useEffect(() => {
    if (!bookReady) {
      setSectionFractions([]);
      return;
    }
    try {
      setSectionFractions(viewRef.current?.getSectionFractions?.() ?? []);
    } catch {
      setSectionFractions([]);
    }
  }, [bookReady, chapters]);
  const spine = useMemo(
    () => spineSegments(chapters, sectionFractions, progress),
    [chapters, sectionFractions, progress],
  );
  const topLevelChapterCount = useMemo(() => chapters.filter((chapter) => chapter.depth === 0).length, [chapters]);


  const currentScope = useMemo(() => {
    const anchorIndex = currentChapterIndex >= 0
      ? logicalScopeAnchor(chapters, currentChapterIndex)
      : -1;
    const current = anchorIndex >= 0 ? chapters[anchorIndex] : undefined;
    const fallback = currentSectionIndex >= 0 ? currentSectionIndex : undefined;
    const start = current?.sectionIndex ?? fallback;
    if (start === undefined || !current) {
      return { start, end: start, ambiguous: false };
    }
    // If the TOC target could not be resolved, the live Foliate section is the
    // only trustworthy scope. Do not interpret an unknown boundary as "to the
    // end of the book"; that fallback is reserved for a resolved last unit.
    if (current.sectionIndex === undefined) {
      return { start, end: start, ambiguous: false };
    }
    // Foliate's raw section index identifies an XHTML spine item, not a
    // fragment within it. If this reading unit shares that index with another
    // distinct TOC fragment, an integer range cannot isolate the requested
    // chapter safely; let the backend ask for a selection instead of sending
    // the entire XHTML file as if it were one chapter.
    const currentTarget = current.targetHref ?? current.href;
    const ambiguous = Boolean(currentTarget && chapters.some((chapter, index) => {
      if (index === anchorIndex || chapter.sectionIndex !== start) return false;
      const target = chapter.targetHref ?? chapter.href;
      // A nested fragment belongs to the same logical chapter. A distinct
      // fragment at the same or shallower TOC depth means one raw XHTML item
      // contains multiple peer reading units and cannot be isolated by an
      // integer section range.
      return Boolean(target)
        && target !== currentTarget
        && tocKind(chapter) !== "section"
        && chapter.depth <= current.depth;
    }));
    const unresolvedBoundary = chapters
      .slice(anchorIndex + 1)
      .some((chapter) => (
        chapter.depth <= current.depth
        && Boolean(chapter.targetHref ?? chapter.href)
        && chapter.sectionIndex === undefined
      ));
    // A TOC item owns the range up to the next item at the same or shallower
    // depth. Nested entries therefore stay inside their parent chapter. A
    // resolved final item has no end and therefore extends to the end of the
    // indexed book; unresolved targets were handled by the conservative
    // single-section fallback above.
    const next = chapters.slice(anchorIndex + 1).find((chapter) => (
      chapter.sectionIndex !== undefined
      && chapter.sectionIndex > start
      && chapter.depth <= current.depth
    ));
    return {
      start,
      end: next?.sectionIndex !== undefined ? next.sectionIndex - 1 : undefined,
      ambiguous: ambiguous || unresolvedBoundary,
    };
  }, [chapters, currentChapterIndex, currentSectionIndex]);

  const {
    applyAnnotations,
    applyPassiveVocabAnnotations,
    applyFoliateMarkerStyles,
    autoMarkersRef,
    clearContinuousReadingHighlight,
    clearReadingHighlight,
    ensureMarksLoaded,
    flashNavigationTarget,
    markSource,
    notifyMarkChange,
    refreshAnnotations,
    resetAnnotationState,
    showContinuousReadingHighlight,
    showReadingHighlight,
    wordMarkExceptionsRef,
    wordMarkWordsRef,
  } = useFoliateAnnotations({
    bookId,
    bookReady,
    isTextBook,
    isFinished: book?.status === "finished",
    supportsManualAnnotations,
    supportsWordMarkers,
    supportsCfiNavigation,
    supportsReflowSettings: capabilities.supportsReflowSettings,
    readerSettings,
    passiveVocab,
    preglossEnabled,
    sentenceGlossEnabled,
    weaveEnabled,
    weavePercent,
    readerSettingsRef,
    viewRef,
    markerStyle,
    markerStyleRef,
    markMatchingWordsRef,
    setMarkerStyle,
    setReaderSettings,
    textReaderNavigateRef,
    currentCfiRef,
    pushJump,
    getCurrentLabel,
    onMarkBookFinished: markReaderBookFinished,
    bookFormat: book?.format ?? "",
    openLearningCard,
    onToast: setReaderToast,
  });

  const continuousReadAloud = useContinuousReadAloud({
    bookId: continuousReadAloudAvailable ? bookId : undefined,
    viewRef,
    currentCfiRef,
    showHighlight: showContinuousReadingHighlight,
    clearHighlight: clearContinuousReadingHighlight,
    clearLegacyHighlight: clearReadingHighlight,
  });
  const continuousReadAloudActive = continuousReadAloud.state.status === "loading"
    || continuousReadAloud.state.status === "playing"
    || continuousReadAloud.state.status === "paused";

  // A player collapsed while the window was wide loses its home the moment the
  // window narrows past the breakpoint: the capsule lives in the header
  // cluster, and that cluster stops rendering. Expanding on the way down is
  // what keeps pause and stop reachable — the alternative is audio playing
  // with no control anywhere on screen.
  const collapsedReadAloud = continuousReadAloud.state.collapsed;
  const setReadAloudCollapsed = continuousReadAloud.setCollapsed;
  useEffect(() => {
    if (!isNarrow || !collapsedReadAloud) return;
    setReadAloudCollapsed(false);
  }, [isNarrow, collapsedReadAloud, setReadAloudCollapsed]);

  const recordReadingSession = useCallback(async (input: {
    bookId: string;
    startedAt: number;
    endedAt: number;
    activeSeconds: number;
  }) => {
    await invoke("record_reading_session", {
      input,
    });
  }, []);
  useReadingSessionTracker({
    bookId: bookId ?? null,
    enabled: true,
    readerReady: bookReady,
    record: recordReadingSession,
  });
  useEffect(() => {
    if (!bookReady) return;
    window.dispatchEvent(new Event(READING_ACTIVITY_EVENT));
  }, [bookReady, currentSectionIndex, pageInfo, progress]);

  useReadingHighlight({ viewRef, showReadingHighlight, clearReadingHighlight });

  // Reading aloud is anchored to this book's text — it paints a highlight into
  // the page and follows the audio through it — so leaving the reader ends it.
  // Nothing else does now that a dismissed card no longer cancels playback.
  useEffect(() => () => cancelSpeech(), []);

  // The X-Ray card only dismisses itself once the reader has actually landed on
  // the occurrence, so this must report the real outcome rather than "we tried".
  // `flashNavigationTarget` already returns false for an unresolvable location
  // or a block that never rendered.
  const navigateToCurrentXrayOccurrence = useCallback(
    (location: string): Promise<boolean> => flashNavigationTarget(location),
    [flashNavigationTarget],
  );

  const navigateToSource = useCallback(async (source: AnchorTarget): Promise<AnchorOutcome> => {
    if (isTextBook && source.charStart != null) {
      return await flashNavigationTarget(
        textLocation(source.charStart, source.charEnd ?? source.charStart),
      ) ? "anchored" : false;
    }
    if (book?.format === "pdf" && viewRef.current) {
      pushJump(currentCfiRef.current, getCurrentJumpLabel());
      await viewRef.current.goTo(source.sectionIndex);
      // A PDF page is the finest address the format offers, so arriving on it
      // is as anchored as a PDF citation ever gets.
      return "anchored";
    }
    const view = viewRef.current;
    if (!view) return false;
    if (Number.isInteger(source.sectionIndex)) {
      for (const probe of citationSearchProbes(source)) {
        try {
          let cfi: string | undefined;
          for await (const result of view.search({ query: probe, index: source.sectionIndex })) {
            if (result === "done") break;
            if (result.cfi) {
              cfi = result.cfi;
              break;
            }
          }
          view.clearSearch();
          if (cfi) {
            await flashNavigationTarget(cfi);
            return "anchored";
          }
        } catch {
          view.clearSearch();
        }
      }
      // Nothing matched character for character. A citation lifted off the page
      // mid-session always does; a sentence that came back out of the search
      // index often does not, because the extracted text and the rendered
      // markup disagree over punctuation, footnote markers, and soft hyphens.
      // Locate it by approximate match instead before giving up on the line.
      const anchored = await anchorQuoteCfi(view, source.sectionIndex, {
        exact: source.snippet,
        prefix: source.prefix,
        suffix: source.suffix,
        // No position hint: EPUB chunks carry no character offset at all, and
        // for the formats that do, the exact path above has already answered.
      });
      if (anchored) {
        await flashNavigationTarget(anchored);
        return "anchored";
      }
    }
    if (source.sectionHref) {
      pushJump(currentCfiRef.current, getCurrentJumpLabel());
      await view.goTo(source.sectionHref);
      return "section";
    }
    return false;
  }, [book?.format, flashNavigationTarget, getCurrentJumpLabel, isTextBook, pushJump, viewRef]);

  // Load book metadata and default settings from DB
  useEffect(() => {
    if (!bookId) return;
    let cancelled = false;
    dbSettingsLoadedRef.current = null;
    skipFrontMatterRef.current = true;
    setSettingsSettledBookId(null);
    setLoading(true);
    setFailedBookId(null);
    setReaderError(null);
    setBook(null);
    resetAnnotationState();
    currentCfiRef.current = null;
    chaptersRef.current = [];
    setChapters([]);
    setTocSavedState(undefined);
    setCurrentChapterIndex(-1);
    setCurrentSectionIndex(-1);
    setProgress(0);
    setChapterProgress(0);
    setPageInfo(null);
    setPacePosition(null);
    setBookReady(false);
    setTextInitialLocation(null);
    resetProgressReadout();
    flushBookProgress(bookId).then((saved) => {
      if (cancelled) return null;
      if (!saved) {
        setReaderError({ kind: "generic", detail: t("notes.saveFailed") });
        return null;
      }
      return getBook(bookId);
    }).then((b) => {
        if (cancelled || !b) return;
        currentCfiRef.current = b.current_cfi;
        setTextInitialLocation(b.current_cfi);
        setBook(b);
        if (isStandaloneWindow && b) {
          appWindow.setTitle(b.title);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setBook(null);
        setFailedBookId(bookId);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const autoSaveRevision = autoSaveRevisionRef.current;
    const globalSettingsPromise = getAllSettings().then((settings) => {
      if (!cancelled && autoSaveRevision === autoSaveRevisionRef.current) {
        progressWriter.setAutoSave(settings.auto_save !== "false");
      }
      return settings;
    }, (error: unknown) => {
      if (!cancelled && autoSaveRevision === autoSaveRevisionRef.current) progressWriter.setAutoSave(true);
      throw error;
    });
    Promise.all([
      globalSettingsPromise,
      customFontsLoaded(),
      // Per-book overrides — one row per key, the row's existence *is* the
      // override, and the only per-book store the reader has. Failing to read
      // them must not abort the load, so a book with unreadable rows simply
      // follows the global settings.
      getBookSettings(bookId).catch(() => ({} as Record<string, string>)),
    ]).then(([globalSettings, , perBookSettings]) => {
      if (cancelled) return;
      const g = globalSettings;
      skipFrontMatterRef.current = g.skip_front_matter !== "false";
      oneHandModeRef.current = g.one_hand_mode === "true";
      setOneHandMode(g.one_hand_mode === "true");
      setEdgePeek(g.reader_edge_peek !== "false");
      setZoneGuideShownFlag(g[ZONE_GUIDE_SHOWN_KEY]);
      adoptReadingAssistanceSettings(g);
      loadReaderSettingsSources(g, perBookSettings);
      setTocSavedState(parseTocSavedState(perBookSettings));
      restoreProgressReadout(perBookSettings);
      restoreSavedZoom();
      dbSettingsLoadedRef.current = bookId;
    }).catch(() => {}).finally(() => {
      // Releases the foliate open (see `settingsReady` in useFoliateView). The
      // open bakes these settings in, so letting it start first meant opening
      // the book once on defaults and again the moment this landed.
      if (!cancelled) setSettingsSettledBookId(bookId);
    });
    return () => {
      cancelled = true;
    };
  }, [
    adoptReadingAssistanceSettings,
    bookId,
    dbSettingsLoadedRef,
    loadReaderSettingsSources,
    readerSettingsRef,
    readerRetry,
    t,
    progressWriter,
    resetAnnotationState,
    resetProgressReadout,
    restoreProgressReadout,
    restoreSavedZoom,
    setReaderSettings,
  ]);

  useWindowFramePersistence(bookId, isStandaloneWindow);
  const { dialog: cellularConsentDialog, requestConsent: requestCellularConsent } =
    useCellularDownloadConsent();
  const { availabilityState, retryAvailability } = useBookAvailability(book, setBook, requestCellularConsent);
  // The Retry button's own handler, minus the preparation branch — a book that
  // was waiting on iCloud has nothing to convert, it only ever needed its
  // bytes. Shared so an arriving download and a pressed button take the same
  // path back into the reader instead of two that can drift apart.
  const reopenBook = useCallback(() => {
    setReaderError(null);
    setCurrentSectionIndex(-1);
    setReaderRetry((value) => value + 1);
  }, [setReaderError, setCurrentSectionIndex, setReaderRetry]);
  const { download: bookDownload } = useReaderFileDiagnosis(
    book ? bookId : undefined,
    readerError,
    setReaderError,
    requestCellularConsent,
    reopenBook,
  );
  // Bound key/mouse triggers speak without opening any card, so the reader owns
  // its own playback slot alongside the cards and the selection menu.
  const { speak: speakSelection } = useSpeech();
  const readerActionLabel = useCallback((actionId: ReaderActionId) => {
    if (actionId.startsWith("custom_")) {
      const item = Object.values(learningCardConfig.selectionMenus)
        .flat()
        .find((candidate) => candidate.id === actionId);
      return item?.name ?? t("settings.tools.bindings.actions.custom");
    }
    return t(`settings.tools.bindings.actions.${actionId}`);
  }, [learningCardConfig.selectionMenus, t]);

  const handleReaderBinding = useCallback((trigger: string, interaction: ReaderInteraction | null) => {
    const binding = readerBindingsRef.current.find((item) => item.trigger === trigger);
    if (!binding) return false;
    if (!interaction) {
      const message = t("reader.bindingNeedsSelection", { action: readerActionLabel(binding.actionId) });
      const now = Date.now();
      if (lastBindingHudRef.current.message !== message || now - lastBindingHudRef.current.shownAt >= 3_000) {
        lastBindingHudRef.current = { message, shownAt: now };
        setBindingHud(message);
        if (bindingHudTimerRef.current !== null) window.clearTimeout(bindingHudTimerRef.current);
        bindingHudTimerRef.current = window.setTimeout(() => {
          bindingHudTimerRef.current = null;
          setBindingHud(null);
        }, 1_500);
      }
      return true;
    }
    const actionId = binding.actionId;
    if (actionId === "lookup" || actionId === "explain") {
      openLearningCard({ ...interaction, trigger: "word-quick-lookup" });
    } else if (actionId === "translate") {
      setTranslation({
        x: interaction.anchorRect.right,
        y: interaction.anchorRect.top,
        text: interaction.text,
        context: interaction.context,
        cfi: interaction.location,
      });
    } else if (actionId === "speak") {
      speakSelection(interaction.text, interaction.kind);
    } else if (actionId === "copy") {
      void copyToClipboard(interaction.text);
    } else if (actionId === "ask_ai") {
      setAiContext({ text: interaction.text, cfi: interaction.location });
      setSidePanel("ai");
    } else if (actionId === "collect" && bookId) {
      void collectWord({
        bookId,
        word: interaction.text,
        contextSentence: interaction.context,
        cfi: interaction.location,
      }).then(() => {
        window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
      });
    } else if (actionId === "highlight" && bookId && interaction.location) {
      void (async () => {
        if (interaction.kind === "word" && supportsWordMarkers && markMatchingWordsRef.current) {
          await invoke("set_word_mark_rule_enabled", {
            bookId,
            word: interaction.text,
            enabled: true,
            color: "lookup",
          });
          window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
        } else {
          const highlights = await invoke<Highlight[]>("list_highlights", { bookId });
          const plan = await highlightMutationPlan(interaction, highlights);
          if (plan) await invoke("replace_highlights", {
            bookId,
            removeIds: plan.removeIds,
            additions: plan.additions,
          });
          window.dispatchEvent(new CustomEvent("highlight-changed", { detail: { bookId } }));
        }
        await refreshAnnotations();
      })().catch((error) => console.error("Failed to run bound highlight action:", error));
    } else if (actionId.startsWith("custom_")) {
      const item = Object.values(learningCardConfig.selectionMenus)
        .flat()
        .find((candidate) => candidate.id === actionId && candidate.name && candidate.prompt);
      if (item?.name && item.prompt) {
        setCustomAction({ interaction, action: { name: item.name, prompt: item.prompt } });
      }
    }
    setContextMenu(null);
    return true;
  }, [
    bookId,
    learningCardConfig.selectionMenus,
    markMatchingWordsRef,
    openLearningCard,
    readerActionLabel,
    readerBindingsRef,
    refreshAnnotations,
    speakSelection,
    supportsWordMarkers,
    t,
    setSidePanel,
  ]);
  const handleOpenSearch = useCallback(() => {
    if (!supportsSearch) return;
    setSearchOpen(true);
    setTocOpen(false);
    setSettingsOpen(false);
    setSearchFocusToken((token) => token + 1);
  }, [supportsSearch, setSearchOpen, setTocOpen]);
  // ⌘K / Ctrl+K — chapter jumps. Toggles, like the library palette; a book
  // with no navigable chapter has nothing to offer, so the key stays inert.
  const handleToggleChapterPalette = useCallback(() => {
    // The ref, not the state: this handler is bound into every chapter
    // document, and a changing identity would re-bind them.
    if (!chaptersRef.current.some((chapter) => chapter.targetHref)) return;
    setChapterPaletteOpen((open) => !open);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || event.shiftKey || event.altKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      handleToggleChapterPalette();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleToggleChapterPalette]);
  const installDocumentInteractions = useReaderInteractions({
    supportsSelection,
    pendingSelectionMenuRef,
    pendingWordClickRef,
    readerInteractionGenerationRef,
    forceClickSuppressedUntilRef,
    annotationClickDocumentRef,
    doubleClickQuickLookupRef,
    tripleClickQuickSelectRef,
    tripleClickScopeRef,
    chromeOpenRef,
    oneHandModeRef,
    onTapZone: handleTapZone,
    cancelPendingSelectionMenu,
    cancelPendingWordClick,
    openLearningInteraction,
    openPreglossCard,
    openSentenceGlossCard,
    openWeaveCard,
    setContextMenu,
    onMissingPdfTextIntent,
    handleZoom,
    handleZoomFit,
    handlePageTurnKeyDown,
    handlePageTurnMouseDown,
    handlePageTurnContextMenu,
    handlePageTurnWheel,
    handleSwipePageTurn,
    handleReaderBinding,
    onReturnJump: handleJumpBack,
    onOpenSearch: handleOpenSearch,
    onOpenChapterPalette: handleToggleChapterPalette,
    onEscape: forwardEscape,
  });

  useFoliateView({
    book,
    bookId,
    bookReady,
    isTextBook,
    readerRetry,
    settingsReady: settingsSettledBookId !== null && settingsSettledBookId === bookId,
    skipFrontMatterRef,
    readerSettings,
    readerSettingsRef,
    initialCapabilities,
    capabilities,
    onRenditionLayout: handleRenditionLayout,
    viewRef,
    viewerRef,
    currentCfiRef,
    chaptersRef,
    readerInteractionGenerationRef,
    pendingWordClickRef,
    annotationClickDocumentRef,
    contextMenuRequestRef,
    zoomRef,
    fitPctRef,
    markerStyleRef,
    wordMarkWordsRef,
    wordMarkExceptionsRef,
    ensureMarksLoaded,
    autoMarkersRef,
    applyAnnotations,
    applyPassiveVocabAnnotations,
    applyFoliateMarkerStyles,
    installDocumentInteractions,
    queueReadingProgress,
    cancelPendingWordClick,
    cancelPendingSelectionMenu,
    openLearningInteraction,
    setBookReady,
    setReaderError,
    pushJump,
    getCurrentLabel,
    notifyLocationChanged: handleLocationChanged,
    setChapters,
    setCurrentChapterIndex,
    setCurrentSectionIndex,
    setProgress,
    setChapterProgress,
    setPageInfo,
    setPacePosition,
    setActiveVocabCfi,
    setTracesTab,
    setSidePanel,
    setContextMenu,
    setFootnote,
  });

  useReaderNavigation({
    bookId,
    bookReady,
    isTextBook,
    supportsCfiNavigation,
    textNavigationRegistration,
    viewRef,
    textReaderNavigateRef,
    notifyMarkChange,
    flashNavigationTarget,
    pushJump,
    getCurrentLabel,
    currentCfiRef,
    setSidePanel,
    setTracesTab,
    setInitialChatId,
  });

  useEffect(() => {
    const element = readerViewportEl;
    if (!element) return;
    let frame = 0;
    const update = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setReaderRect(serializableRect(element.getBoundingClientRect()));
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener("resize", update);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [readerViewportEl]);

  // The page area, for whoever needs to keep off the text — today the learning
  // card, which parks itself in a blank side margin when one is wide enough to
  // hold it. Only the reflowable paginator has margins worth docking in; the
  // fixed-layout and PDF renderers have no `pageRect` and answer `null`, which
  // sends the card back to opening beside the word.
  const getReaderPageRect = useCallback((): SerializableRect | null => {
    const rect = viewRef.current?.renderer?.pageRect;
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return serializableRect(rect);
  }, []);

  // Toolbar buttons toggle their own panel open/closed. Traces reopens on
  // whichever of its tabs was last active (tracesTab persists across
  // close/reopen); the AI panel has only the conversation to reopen on.
  const toggleTracesPanel = () => {
    // Wide, the toolbar's way in lands on 「本章」 (design §12).
    if (!isNarrow && sidePanel !== "traces") setTracesTab("chapter");
    setSidePanel((prev) => toggleSidePanel(prev, "traces"));
  };

  const toggleAiPanel = () => {
    setSidePanel((prev) => toggleSidePanel(prev, "ai"));
  };

  /** Forces the traces panel open on a specific tab — used by non-toolbar entry points (a vocab marker click, "add note" from the selection menu). */
  const openTraces = (tab: TracesTab) => {
    setTracesTab(tab);
    setSidePanel("traces");
  };

  /** Forces the AI panel open — used by every "ask AI" entry point outside the toolbar. */
  const openAiChat = () => {
    setSidePanel("ai");
  };

  // The query string this reader arrived with, read once at mount.
  //
  // It used to be re-read from `window.location.search` inside each effect
  // below, and the first of them clears the URL — so on a phone, where the
  // reader is the main window and that clear actually runs, `cfi` was gone
  // before the effect that jumps to it ever looked. Every "open in reader"
  // that carried both a chat and a sentence therefore landed on whatever page
  // was last read. Snapshotting takes effect ordering out of it entirely.
  const [arrivalQuery] = useState(() => new URLSearchParams(window.location.search));
  // ...and each half of it is spent once. The snapshot outlives the URL, so
  // without this an unrelated later render would replay the arrival — jumping
  // the reader away from wherever they had since moved to.
  const arrivalSpent = useRef({ chat: false, source: false });

  // Handle navigation state from ChatsPage ("Open in Reader")
  // Supports both location.state (main window) and URL search params (standalone window)
  useEffect(() => {
    const state = location.state as { openChat?: boolean; chatId?: string } | null;
    const fromQuery = !arrivalSpent.current.chat && arrivalQuery.get("openChat") === "true";
    const openChat = state?.openChat || fromQuery;
    const chatId = state?.chatId || (fromQuery ? arrivalQuery.get("chatId") : null) || undefined;
    if (!openChat || !bookReady) return;
    arrivalSpent.current.chat = true;
    // Narrow keeps the page. The AI panel covers the whole screen on a phone
    // (`narrowPanel`), and its header reads「AI 助手」— so forcing it open on
    // arrival landed the reader on a screen indistinguishable from the one
    // they pressed "open in reader" to leave, and the book they asked for was
    // behind it. Every jump *inside* the reader already hands the screen back
    // this way (`closesOnNavigate`); an arrival from outside is the same
    // promise. The conversation is still selected, so opening the panel by
    // hand lands on it.
    if (!isNarrowNow()) setSidePanel("ai");
    if (chatId) setInitialChatId(chatId);
    if (!isStandaloneWindow) navigate(location.pathname, { replace: true });
  }, [arrivalQuery, bookReady, location.state, location.pathname, navigate, setSidePanel]);

  // Arriving from an example sentence in another book's chat. The jump is kept
  // in component state because the router state is cleared immediately below —
  // the return offer has to outlive it, and a reload should not re-run the jump.
  useEffect(() => {
    const jump = parseCrossBookJump(location.state);
    if (!jump || !bookReady) return;
    setCrossBookJump(jump);
    setQuoteAnchorMissed(false);
    void navigateToSource({
      sectionIndex: jump.quote.sectionIndex,
      sectionHref: jump.quote.sectionHref,
      snippet: jump.quote.text,
      prefix: jump.quote.prefix,
      suffix: jump.quote.suffix,
    }).then((outcome) => {
      // Landed in the chapter but not on the sentence: say so rather than let
      // the reader hunt down a page for a line that may not be printed there
      // quite as the answer quoted it.
      if (outcome !== "anchored") setQuoteAnchorMissed(true);
    }).catch(() => setQuoteAnchorMissed(true));
    if (!isStandaloneWindow) navigate(location.pathname, { replace: true });
  }, [bookReady, location.state, location.pathname, navigate, navigateToSource]);

  // Handle source navigation and the optional vocabulary side panel.
  // Supports both location.state (main window) and URL search params (standalone window).
  useEffect(() => {
    const state = location.state as { openVocab?: boolean; cfi?: string; page?: number } | null;
    const fromQuery = !arrivalSpent.current.source;
    const openVocab = state?.openVocab || (fromQuery && arrivalQuery.get("openVocab") === "true");
    const cfi = state?.cfi || (fromQuery ? arrivalQuery.get("cfi") : null) || undefined;
    const page = parseArrivalPage(state?.page, fromQuery ? arrivalQuery.get("page") : null);
    if (!bookReady || (!openVocab && !cfi && page == null)) return;
    arrivalSpent.current.source = true;
    if (openVocab) {
      setTracesTab("vocab");
      // Same reason as the AI panel above: full-screen on a phone, and the
      // whole point of this arrival is the line it jumps to.
      if (!isNarrowNow()) setSidePanel("traces");
    }
    if (cfi && supportsCfiNavigation) flashNavigationTarget(cfi).catch(() => {});
    if (page != null && book?.format === "pdf") {
      pushJump(currentCfiRef.current, getCurrentJumpLabel());
      viewRef.current?.goTo(page).catch(() => {});
    }
    // Clear the state so it doesn't re-trigger
    if (!isStandaloneWindow) navigate(location.pathname, { replace: true });
  }, [
    arrivalQuery,
    book?.format,
    bookReady,
    flashNavigationTarget,
    getCurrentJumpLabel,
    location.state,
    location.pathname,
    navigate,
    pushJump,
    supportsCfiNavigation,
    viewRef,
    setSidePanel,
  ]);

  // The three panels below (TOC, settings, AI) stay mounted while closed —
  // they only hide with CSS — so they re-render on every relocate along with
  // the reader. `memo` on the components only bites if every prop keeps its
  // identity between renders, which is why these are `useCallback` rather than
  // inline arrows.
  /**
   * Hands the screen back to the page once the reader has picked a destination
   * out of a panel. A no-op wide, where the panel is docked beside the page and
   * closing it would throw away the list being worked through — see
   * `closesOnNavigate`.
   *
   * Reads the breakpoint with the unsubscribed `isNarrowNow()` rather than the
   * `isNarrow` already in scope so this keeps one identity for the life of the
   * reader. Everything it is threaded into is memoized precisely so the panels'
   * `memo` bites, and a callback that changed on a window resize would undo
   * that for every page turn afterwards.
   */
  const closeNarrowPanels = useCallback(() => {
    if (!closesOnNavigate(isNarrowNow())) return;
    setTocOpen(false);
    setSearchOpen(false);
    setSidePanel(null);
  }, [setSearchOpen, setSidePanel, setTocOpen]);

  const handleTocNavigate = useCallback((page: number) => {
    const chapter = chapters[page - 1];
    if (!chapter?.targetHref) return;
    // Refuse — with the panel kept up so the tap isn't silently consumed —
    // when the engine can't navigate yet; closing the panel around a no-op
    // reads as "tapped, nothing happened".
    if (isTextBook ? !textReaderNavigateRef.current : !viewRef.current) return;
    navigateToChapter(chapter.targetHref);
    closeNarrowPanels();
    // A card that was only floating has done its job; a pinned one stays.
    if (!isNarrowNow()) dismissFloating("left");
  }, [chapters, closeNarrowPanels, dismissFloating, isTextBook, navigateToChapter]);

  const closeReaderSettings = useCallback(() => setSettingsOpen(false), []);

  // Read once per open, by the popover itself. Stable identity so the memoized
  // panel doesn't re-render on every relocate along with everything else here.
  const measureReaderTextRect = useCallback(
    () => measureRenderedTextRect({ view: viewRef.current, viewport: readerViewportRef.current }),
    [],
  );

  // Measured once, as the right card opens floating — before paint, so a card
  // that has to sit down never shows over the text first. Later widths do not
  // re-measure: the text is translated or the page is narrower by then, and
  // neither is the geometry the decision is about.
  const rightCardWidthRef = useRef(RIGHT_CARD_WIDTH);
  useEffect(() => { rightCardWidthRef.current = panelWidth ?? RIGHT_CARD_WIDTH; }, [panelWidth]);
  const rightOpensFloating = !isNarrow && sides.right.mode === "float";
  useLayoutEffect(() => {
    if (!rightOpensFloating) {
      setRightFit(null);
      return;
    }
    const bounds = readerViewportRef.current?.getBoundingClientRect();
    const text = measureReaderTextRect();
    setRightFit(placeRightCard(
      bounds?.width ?? 0,
      text && bounds ? { left: text.left - bounds.left, right: text.right - bounds.left } : null,
      rightCardWidthRef.current,
    ));
  }, [rightOpensFloating, measureReaderTextRect]);

  const handlePassiveVocabChange = useCallback((enabled: boolean) => {
    const previous = passiveVocab;
    const request = ++passiveVocabToggleRevisionRef.current;
    setPassiveVocab({ ...previous, enabled });
    void invoke("set_setting", { key: "passive_vocab_enabled", value: String(enabled) })
      .then(() => {
        void notifyReadingAssistanceSettingsChanged(["passive_vocab_enabled"]).catch((error) => {
          console.error("Failed to notify passive vocabulary settings change:", error);
        });
      })
      .catch(() => {
        if (passiveVocabToggleRevisionRef.current !== request) return;
        setPassiveVocab((current) => current.enabled === enabled ? previous : current);
        setReaderToast(t("readerSettings.passiveVocabSaveFailed"));
      });
  }, [passiveVocab, setPassiveVocab, t]);

  const openPassiveVocabSettings = useCallback(() => openSettings({ section: "reading", view: "passiveVocab" }), []);

  // Only ever reached through the `bookId ? … : undefined` guard at the call
  // site; the check inside is what lets the callback itself stay stable.
  const clearLookupMarks = useCallback(async () => {
    if (!bookId) return;
    await invoke("clear_lookup_marks_for_book", { bookId });
    window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId } }));
    window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId } }));
    await refreshAnnotations();
  }, [bookId, refreshAnnotations]);

  const consumeAiContext = useCallback(() => setAiContext(undefined), []);

  // Tapping a citation in an answer means "show me that passage", which on a
  // narrow screen it cannot do while the conversation is covering it. Nothing
  // is lost by closing: the panel is hidden rather than unmounted, so the
  // conversation is exactly where it was when the reader taps ✨ again.
  const navigateToCitedCfi = useCallback((cfi: string) => {
    flashNavigationTarget(cfi).catch(() => {});
    closeNarrowPanels();
  }, [closeNarrowPanels, flashNavigationTarget]);

  const navigateToCitedSource = useCallback((source: CitedSource) => {
    navigateToSource(source).catch(() => {});
    closeNarrowPanels();
  }, [closeNarrowPanels, navigateToSource]);

  // Leave for another book, carrying the way back. The target is checked first
  // rather than navigated to hopefully: a book deleted since the answer was
  // written would otherwise land the reader on "book not found", with the book
  // they were actually reading now two steps behind them.
  const navigateToQuote = useCallback((quote: QuotedSource) => {
    void (async () => {
      try {
        await getBook(quote.bookId);
      } catch {
        setQuoteJumpUnavailable(quote.bookTitle);
        return;
      }
      const jump: CrossBookJump = {
        quote,
        from: {
          bookId: book?.id ?? "",
          cfi: currentCfiRef.current ?? undefined,
          title: book?.title ?? "",
        },
      };
      navigate(`/reader/${quote.bookId}`, { state: { crossBookJump: jump } });
    })();
  }, [book?.id, book?.title, navigate]);

  const navigateToQuotedSource = useCallback((quote: QuotedSource) => {
    closeNarrowPanels();
    navigateToQuote(quote);
  }, [closeNarrowPanels, navigateToQuote]);

  // The two whole-book lists in the traces panel do not depend on where the
  // reader is, so their props hold still across page turns and their `memo`
  // skips the re-render — a book with a few hundred saved words otherwise
  // re-rendered every row on every turn. (语境 and 本章 do follow the page.)
  const openExport = useCallback(() => setExportOpen(true), []);
  const tracesVocabProps = useMemo<ComponentProps<typeof DictionaryPanel>>(() => ({
    bookId: bookId ?? "",
    bookTitle: book?.title,
    onNavigate: (cfi) => {
      flashNavigationTarget(cfi).catch(() => {});
      closeNarrowPanels();
    },
    initialWordCfi: activeVocabCfi,
    onWordDetailClosed: () => setActiveVocabCfi(null),
    onExport: openExport,
  }), [activeVocabCfi, book?.title, bookId, closeNarrowPanels, flashNavigationTarget, openExport]);
  const tracesNotesProps = useMemo<ComponentProps<typeof ReaderNotesPanel>>(() => ({
    bookId: bookId ?? "",
    currentCfi: () => currentCfiRef.current,
    onNavigate: (cfi) => {
      navigateToCfi(cfi);
      closeNarrowPanels();
    },
    selectedAnchor: selectedNoteAnchor,
    onSelectedAnchorHandled: () => {
      setSelectedNoteAnchor(null);
      viewRef.current?.deselect();
    },
    resolveChapter: resolveExportChapter,
    onExport: openExport,
  }), [bookId, closeNarrowPanels, navigateToCfi, openExport, resolveExportChapter, selectedNoteAnchor]);

  if (isAwaitingRoutedBook(loading, bookId, book?.id, failedBookId)) {
    return (
      <div className="flex flex-col items-center justify-center h-screen gap-3" style={BOOK_TRANSITION_TARGET}>
        <Loader2 size={24} className="animate-spin text-text-muted" />
        <p className="text-text-muted text-callout">{t("reader.loading")}</p>
      </div>
    );
  }


  const returnToLibrary = () => {
    if (isStandaloneWindow) {
      appWindow.close().catch(() => navigate("/"));
    } else {
      leaveReader();
    }
  };

  if (readerError) {
    // A parser error describes what the reader could not make of the bytes; if
    // the bytes were never there, that description is a red herring, so the
    // file's own verdict outranks it — including "damaged PDF", which is what
    // an unreadable file looks like from inside the parser.
    const fileProblem = fileStatusExplainsFailure(readerError.fileStatus);
    const invalidPdf = readerError.kind === "invalid-pdf" && !fileProblem;
    // The file is in iCloud and the backend is fetching it (D-013). Until that
    // watch ends, this is a wait, not a failure — the parser error underneath
    // is describing bytes that had not arrived yet, and putting a red icon and
    // "could not open" in front of a download in progress is exactly the thing
    // P5 asked to stop doing. It becomes a failure again only when the
    // download itself says so.
    const downloadEnded = bookDownload?.phase === "failed" || bookDownload?.phase === "cancelled";
    const fromDrive = readerError.fileStatus === "cloud_drive";
    const waitingOnDownload = (readerError.fileStatus === "icloud_placeholder" || fromDrive) && !downloadEnded;
    const fileMessage = readerError.fileStatus === "missing"
      ? t("reader.fileUnavailable")
      : readerError.fileStatus === "cloud_drive_failed"
        ? t("reader.downloadFromDriveFailed")
      : fromDrive
        ? (downloadEnded ? t("reader.downloadFromDriveFailed") : t("reader.downloadingFromDrive"))
      : readerError.fileStatus === "icloud_placeholder"
        ? (downloadEnded ? t("reader.downloadFailed") : t("reader.downloadingFromICloud"))
        : t("reader.fileUnreadable");

    if (waitingOnDownload) {
      // iCloud reports no percentage for a great many downloads, so the number
      // is shown when there is one and the spinner carries the wait when there
      // is not — never a 0% that would look stalled.
      const percent = bookDownload?.percent;
      return (
        <>
        <div role="status" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
          <Loader2 size={24} className="animate-spin text-text-muted" aria-hidden="true" />
          <p className="max-w-[420px] text-callout text-text-muted">
            {fromDrive
              ? t("reader.downloadingFromDrive")
              : percent === undefined
              ? t("reader.downloadingFromICloud")
              : t("reader.downloadingFromICloudPercent", { percent: Math.round(percent) })}
          </p>
          <Button variant="ghost" size="sm" onClick={returnToLibrary}>
            <ArrowLeft size={14} />
            {t("reader.returnToLibrary")}
          </Button>
        </div>
        {cellularConsentDialog}
        </>
      );
    }
    // Retry is worth offering whenever the file might be different next time —
    // an iCloud download finishing, a volume coming back — but not for a PDF
    // whose structure is broken, where it would fail identically.
    const showRetry = !invalidPdf;
    return (
      <>
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        {(invalidPdf || fileProblem) && (
          <div className="flex size-10 items-center justify-center rounded-md bg-danger-bg text-danger-text">
            <FileWarning size={21} aria-hidden="true" />
          </div>
        )}
        <div className="max-w-[560px]">
          <p className="text-text-primary text-subhead font-medium">
            {t(invalidPdf ? "reader.pdfInvalidTitle" : "reader.initializationFailed")}
          </p>
          <p className="mt-2 text-body leading-5 text-text-muted break-words">
            {fileProblem ? fileMessage : invalidPdf ? t("reader.pdfInvalidDescription") : readerError.detail}
          </p>
          {/* The structure names above the raw parser message: enough to act on
              (repair and re-export rebuilds them) without putting three PDF
              internals in front of someone who only wanted to read a book.
              A file problem gets the same disclosure, but only the raw message
              — the structure explanation is about a PDF's insides, and the file
              never got far enough to have any. */}
          {(invalidPdf || (fileProblem && readerError.detail)) && (
            <details className="mx-auto mt-3 max-w-[520px] text-left">
              <summary className="cursor-pointer text-center text-caption text-text-secondary">
                {t("reader.errorDetails")}
              </summary>
              {invalidPdf && (
                <p className="mt-2 text-caption leading-5 text-text-muted">
                  {t("reader.pdfInvalidTechnical")}
                </p>
              )}
              {readerError.detail && (
                <p className="mt-2 rounded-md bg-bg-input px-3 py-2 font-mono text-caption leading-5 text-text-muted break-words">
                  {readerError.detail}
                </p>
              )}
            </details>
          )}
        </div>
        <div className="flex items-center gap-2">
          {showRetry && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                if (book && needsPreparation(book) && bookId) {
                  retryPreparation(book)
                    .then(() => getBook(bookId))
                    .then((updated) => {
                      setBook(updated);
                      setReaderError(null);
                      setCurrentSectionIndex(-1);
                      setReaderRetry((value) => value + 1);
                    })
                    .catch((error) => setReaderError(
                      toReaderOpenError(error, book.render_format || book.format),
                    ));
                  return;
                }
                reopenBook();
              }}
            >
              {t("reader.retry")}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={returnToLibrary}>
            <ArrowLeft size={14} />
            {t("reader.returnToLibrary")}
          </Button>
          {showRetry && (
            <Button variant="ghost" size="sm" onClick={() => setDiagnosticsPanelOpen(true)}>
              {t("reader.diagnosticDetails")}
            </Button>
          )}
        </div>
      </div>
      <ReaderDiagnosticsPanel
        open={diagnosticsPanelOpen}
        onClose={() => setDiagnosticsPanelOpen(false)}
      />
      {cellularConsentDialog}
      </>
    );
  }

  if (!book) {
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="max-w-[420px] text-callout text-text-muted">{t("reader.bookNotFound")}</p>
        <Button variant="ghost" size="sm" onClick={returnToLibrary}>
          <ArrowLeft size={14} />
          {t("reader.returnToLibrary")}
        </Button>
      </div>
    );
  }

  if (availabilityState) {
    const waitingForCloud = availabilityState === "checking" || availabilityState === "icloud_placeholder" || availabilityState === "cloud_drive";
    const message = availabilityState === "missing"
      ? t("reader.fileUnavailable")
      : availabilityState === "error"
        ? t("reader.fileCheckFailed")
        : availabilityState === "timeout"
          ? t("reader.downloadTimeout")
          : availabilityState === "cellular_denied"
            ? t("reader.cellularDownloadDeclined")
          : availabilityState === "cloud_drive_failed"
            ? t("reader.downloadFromDriveFailed")
          : availabilityState === "cloud_drive"
            ? t("reader.downloadingFromDrive")
          : waitingForCloud
            ? t("reader.downloadingFromICloud")
            : t("reader.fileCheckFailed");
    return (
      <div className="flex flex-col items-center justify-center h-screen gap-4 px-6 text-center">
        {waitingForCloud && <Loader2 size={24} className="animate-spin text-text-muted" />}
        <p className="text-text-muted text-callout max-w-[420px]">{message}</p>
        {!waitingForCloud && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={retryAvailability}>
              {t("reader.retry")}
            </Button>
            <Button variant="ghost" size="sm" onClick={returnToLibrary}>
              <ArrowLeft size={14} />
              {t("reader.returnToLibrary")}
            </Button>
          </div>
        )}
        {cellularConsentDialog}
      </div>
    );
  }

  const toggleTocPanel = () => {
    setTocOpen((open) => !open);
    setSettingsOpen(false);
    setSearchOpen(false);
  };

  const toggleSearchPanel = () => {
    setSearchOpen((open) => !open);
    setSettingsOpen(false);
    setTocOpen(false);
    setSearchFocusToken((token) => token + 1);
  };

  /**
   * The panel a narrow reader is showing over the page, and null on a wide one
   * — where the panels dock beside the page and nothing covers it.
   */
  const coveringPanel: ReaderPanelId | null = isNarrow
    ? narrowPanel({ tocOpen, searchOpen, sidePanel })
    : null;

  /**
   * The one heading a covering panel carries, and the one thing its ⟨ button
   * is labelled to leave. Literal `t()` calls per branch so the i18n key scan
   * (tests/i18n-keys.test.ts) can see them.
   */
  const coveringPanelTitle = (panel: ReaderPanelId): string => {
    if (panel === "toc") return t("reader.tocTitle");
    if (panel === "search") return t("reader.search.title");
    if (panel === "traces") return t("reader.traces.title");
    return t("reader.aiAssistant");
  };

  /** The one way out of a panel that has taken over the screen. */
  const closeAllPanels = () => {
    setTocOpen(false);
    setSearchOpen(false);
    setSidePanel(null);
  };

  /**
   * The TOC card's 「当前位置」: the chapter, how far through it, and pages
   * left where the paginator counts them (an EPUB's pages are per section,
   * which is the chapter the reader is in; a PDF's are the whole book's).
   */
  const pagesLeft = supportsScrubber && pageInfo
    ? Math.max(0, pageInfo.total - (pageInfo.visibleEnd ?? pageInfo.current))
    : null;
  const tocPositionCard = currentChapterTitle ? (
    <div className="mx-2 mb-2 rounded-[var(--radius-field)] bg-accent-bg px-3 py-2.5">
      <p className="text-caption font-medium leading-4 text-text-muted">{t("reader.side.position")}</p>
      <p className="mt-0.5 truncate text-body font-semibold leading-5 text-text-primary" title={currentChapterTitle}>
        {currentChapterTitle}
      </p>
      <div className="mt-2 flex items-center gap-2">
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-border">
          <div className="h-full rounded-full bg-accent" style={{ width: `${chapterProgress}%` }} />
        </div>
        <span className="shrink-0 text-caption tabular-nums leading-4 text-text-muted">
          {pagesLeft !== null
            ? t("reader.side.pagesLeft", { count: pagesLeft })
            : t("reader.side.chapterPercent", { progress: chapterProgress })}
        </span>
      </div>
    </div>
  ) : null;

  // A card that is closing keeps its content until it has slid away, or it
  // would leave as an empty frame.
  const tocCardOpen = !isNarrow && sides.left.view === "toc" && leftCardLingering;
  const searchCardOpen = !isNarrow && sides.left.view === "search" && leftCardLingering;

  const tocPanel = (variant: "column" | "card") => (
    <TableOfContents
      open={variant === "card" ? tocCardOpen : tocOpen}
      chapters={tocChapters}
      currentPage={currentChapterIndex + 1}
      onNavigate={handleTocNavigate}
      bookId={bookId}
      savedState={tocSavedState}
      variant={variant}
      lead={variant === "card" ? tocPositionCard : undefined}
    />
  );

  const searchPanel = (variant: "column" | "card", id: string) => (
    <BookSearchPanel
      open={variant === "card" ? searchCardOpen : searchOpen}
      onClose={() => setSearchOpen(false)}
      bookId={id}
      viewRef={viewRef}
      focusToken={searchFocusToken}
      variant={variant}
      onNavigateToCfi={(cfi) => {
        if (closesOnNavigate(isNarrowNow())) searchNavigationClosingRef.current = true;
        navigateToCfi(cfi);
        closeNarrowPanels();
      }}
    />
  );

  /**
   * What the right card shows: the open view, or while it slides away, the one
   * it was showing.
   */
  const rightShown = sidePanel ?? (isNarrow ? sheetRightView : rightCardLingering ? sides.right.view : null);

  /**
   * The right side's frame. Narrow, the panel rises in a bottom sheet (see
   * `narrowSheetProps`). Wide, it goes inside the 「浮笺」 card, which carries the views,
   * the pin and the drag edge — and is the element a drag resizes.
   */
  const wrapRightSide = (panel: ReactNode) => isNarrow ? (
    <BottomSheet {...narrowSheetProps(rightShown === "traces" ? "traces" : "ai")} open={coveringPanel === "ai" || coveringPanel === "traces"}>
      {panel}
    </BottomSheet>
  ) : (
    <ReaderRightSide
      side={sides.right}
      layoutMode={rightLayoutMode}
      seated={rightSeated}
      width={panelWidth ?? RIGHT_CARD_WIDTH}
      slotWidth={rightSlot}
      slotRef={rightSlotRef}
      cardRef={panelRef}
      canShowTraces={supportsCfiNavigation && Boolean(bookId)}
      onShowView={(view) => {
        if (view === "traces") setTracesTab("chapter");
        setSidePanel(view);
      }}
      onPin={() => pinSide("right")}
      onClose={() => setSidePanel(null)}
      onResizePointerDown={handlePanelResizePointerDown}
    >
      {panel}
    </ReaderRightSide>
  );

  /**
   * The sheet a narrow panel rises in. One shape for all four, so a reader
   * learns one gesture: half the screen with the page still showing above,
   * the grabber to pull it taller or down and away.
   *
   * Inline rather than portaled, so the sheet keeps the reader theme's colours
   * (they are CSS variables on the shell), and kept mounted while closed, so
   * a scroll position, a search or a half-typed question survives a look at
   * the page — as it did when these were covering panels.
   *
   * The assistant takes no title: its own header (the conversation picker)
   * is the only bar it needs, and a second one above it was the doubled
   * header this replaced.
   */
  const narrowSheetProps = (panel: ReaderPanelId) => ({
    open: coveringPanel === panel,
    onClose: closeAllPanels,
    title: panel === "ai" ? undefined : coveringPanelTitle(panel),
    detents: true,
    inline: true,
    keepMounted: true,
    manageFocus: false,
    scroll: false,
  });

  /** X-Ray's primary entry point: the selection menu's "查看语境解释". Opens the traces panel on its 语境 tab with the interaction that seeds the answer. */
  const openXray = (interaction: ReaderInteraction) => {
    setContextMenu(null);
    setXrayInteraction(interaction);
    setTracesTab("xray");
    setSidePanel("traces");
  };

  /**
   * The one line the phone's top strip carries: where the reader is.
   *
   * Prefer the current TOC title. A PDF without an outline can still show its
   * page number; other formats leave the subtitle empty until a title resolves.
   */
  const narrowLocationLabel = currentChapterTitle
    ?? (book.format === "pdf" && pageInfo
      ? t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })
      : "");

  /**
   * The desktop header's one line (12-03): where the reader is, like a printed
   * running head. The book's name is what was just picked from the shelf and is
   * in the contents card, so it only stands in where there is no chapter to name
   * (a cover, a title page). The window title still carries the book.
   */
  const headerLocationLabel = narrowLocationLabel || book.title;

  /**
   * The read-aloud bar covers the bottom of the page on a phone, and it carries
   * its own chapter readout — so the silent strip underneath it would be saying
   * the same thing twice, in a place the reader cannot see anyway.
   */
  const readAloudBarVisible = continuousReadAloudAvailable
    && continuousReadAloud.state.status !== "idle"
    && !continuousReadAloud.state.collapsed;

  /**
   * ...and whether it is actually on screen. The raised chrome owns the bottom
   * of a phone while it is up: both surfaces are z-30 and the chrome, later in
   * the DOM, paints straight over the transport. Rendering a control nobody can
   * see or press is worse than not rendering it — the reader taps at buttons
   * that are not there. The 朗读 key puts the chrome away, which brings the
   * transport back in the same frame.
   *
   * Kept separate from `readAloudBarVisible` on purpose: the silent strip stays
   * keyed to the state, not to this, so its contents do not flicker back in
   * underneath a bar that is about to cover them again.
   */
  const readAloudBarOnScreen = readAloudBarVisible && !(isNarrow && chromeOpen);

  /**
   * The progress readout, in the two boxes that carry it.
   *
   * `compact` is the phone's 24pt strip, whose height the layout fixed in
   * advance: the desktop row grows to 44px under `touch:` and that is exactly
   * what a fixed-height strip must not do. Same state, same handler, same text
   * in both — only the box differs.
   */
  const progressReadout = (compact: boolean) => (
    supportsScrubber ? (
      // P1.5's click-cycle readout. The button stays in the DOM even in
      // "hidden" mode has no visible text, but keeps a usable click target
      // where the readout was so it can cycle back without opening settings.
      <button
        type="button"
        onClick={() => cycleProgressReadoutMode(effectiveProgressReadoutMode)}
        title={t("reader.progressReadout.toggleLabel")}
        aria-label={progressReadoutText ? undefined : t("reader.progressReadout.toggleLabel")}
        className={compact
          ? `inline-flex h-6 cursor-pointer items-center justify-center px-4 ${progressReadoutText ? "" : "min-w-11"}`
          : `inline-flex h-8 cursor-pointer items-center text-left hover:opacity-100 touch:h-11 ${progressReadoutText ? "" : "min-w-16"}`}
      >
        {progressReadoutText}
      </button>
    ) : (
      <>
        {book.format === "pdf" && pageInfo ? (
          <span>{t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })}</span>
        ) : readerSettings.showChapterProgress ? (
          <span>{t("reader.chapterProgress", { progress: chapterProgress })}</span>
        ) : null}
        {readerSettings.showBookProgress && book.format !== "pdf" && (
          <span className="border-l border-current/20 pl-2">
            {t("reader.bookProgress", { progress })}
          </span>
        )}
        {readerSettings.readingMode === "paginated" && readerSettings.showPageNumbers && pageInfo && book.format !== "pdf" && (
          <span className="border-l border-current/20 pl-2">
            {pageInfo.visibleEnd && pageInfo.visibleEnd > pageInfo.current
              ? t("reader.pageRangeOf", { current: pageInfo.current, end: pageInfo.visibleEnd, total: pageInfo.total })
              : t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })}
          </span>
        )}
      </>
    )
  );

  /** A PDF's zoom controls, which the phone moves out of the silent strip and into the raised chrome. */
  const pdfZoomControls = (
    <div className="flex items-center gap-1">
      <Button variant="icon" size="sm" onClick={() => handleZoom(-10)}>
        <Minus size={12} />
      </Button>
      <button
        type="button"
        onClick={handleZoomFit}
        title={t("reader.zoom.fitTooltip")}
        className={`text-caption font-medium min-w-[36px] px-1 text-center tabular-nums hover:opacity-100 touch:inline-flex touch:min-h-11 touch:min-w-11 touch:items-center touch:justify-center ${isStandaloneWindow ? "opacity-60" : "text-text-muted"} ${zoom === "fit" ? "" : "cursor-pointer"}`}
      >
        {zoom === "fit" ? t("reader.zoom.fit") : `${zoom}%`}
      </button>
      <Button variant="icon" size="sm" onClick={() => handleZoom(10)}>
        <Plus size={12} />
      </Button>
    </div>
  );

  /**
   * The raised chrome's function row.
   *
   * Every key puts the chrome away before it acts. The panel it opens covers
   * the page (z-50, above these bars at z-30), so leaving them up would only
   * mean finding them still there on the way back — and the typography sheet
   * would open with the bars showing through underneath it.
   *
   * Unavailable keys grey out rather than disappear: which five controls a book
   * offers is not something a reader should have to re-learn per format, and a
   * row that changes length between books is a row nobody builds muscle memory
   * for.
   */
  const chromeActions: Array<{
    id: string;
    label: string;
    icon: typeof List;
    active: boolean;
    disabled: boolean;
    run: () => void;
  }> = [
    {
      id: "contents",
      label: t("reader.chrome.contents"),
      icon: List,
      active: tocOpen,
      disabled: chapters.length === 0,
      run: toggleTocPanel,
    },
    {
      id: "search",
      label: t("reader.chrome.search"),
      icon: Search,
      active: searchOpen,
      disabled: !supportsSearch,
      run: toggleSearchPanel,
    },
    {
      id: "traces",
      label: t("reader.chrome.traces"),
      icon: Layers,
      active: sidePanel === "traces",
      disabled: !supportsCfiNavigation,
      run: toggleTracesPanel,
    },
    {
      id: "readAloud",
      label: t("reader.chrome.readAloud"),
      icon: Volume2,
      active: continuousReadAloud.state.status !== "idle",
      disabled: !continuousReadAloudAvailable || !bookReady,
      // Always ends with a transport on screen. Idle starts one (and `start()`
      // publishes `collapsed: false` itself); anything else is already running,
      // so the only thing between the reader and the controls is the collapse a
      // wide window let them make, and the chrome that this key closes.
      run: () => {
        if (continuousReadAloud.state.status === "idle") void continuousReadAloud.start();
        else continuousReadAloud.setCollapsed(false);
      },
    },
    {
      id: "typography",
      label: t("reader.chrome.typography"),
      icon: Type,
      active: settingsOpen,
      disabled: false,
      run: () => setSettingsOpen(true),
    },
  ];

  const themeColors = getThemeStyles(readerSettings.theme, readerSettings.customTheme);
  const readerScheme = readerColorScheme(readerSettings.theme, readerSettings.customTheme);
  const backgroundPicture = readerSettings.background;
  // With a picture behind the page, every in-flow layer between it and the
  // text has to be see-through: the shell paints the theme color once, the
  // picture sits on that at its own opacity, and the header, body, page and
  // footer stop painting over it. The raised bars and cards stay opaque —
  // they sit over the text and need a solid ground of their own.
  const pageColor = backgroundPicture ? "transparent" : themeColors.body;
  const inFlowChromeClass = isStandaloneWindow
    ? ""
    : backgroundPicture ? "" : "bg-bg-surface";
  // The wide top row. In the library window on macOS it is the window's own
  // row: as tall as the lights' row and clear of them on the left, the way
  // the library pages put their tools level with the lights. A standalone
  // reader keeps the system's default lights and its slimmer strip.
  const wideHeaderBox = isStandaloneWindow
    ? `px-3 md:gap-0 md:px-section ${TOP_INSET} pb-2`
    : platform.hasTitleBarInset
      ? "h-titlebar pl-lights-clear pr-section"
      : "px-section py-2";
  const toolSize = isStandaloneWindow ? "md" : "toolbar";


  // `relative` on the shell is the containing block for the raised chrome. The
  // two bars are absolute children of this box rather than flex siblings of
  // <main>, so opening and closing them costs no reflow inside the chapter.
  return (
    <ReaderMarkStoreContext.Provider value={markSource}>
    <div
      data-reader-shell
      className={`relative flex flex-col h-screen ${backgroundPicture ? "isolate" : "bg-bg-page"}${readerScheme ? ` scheme-${readerScheme}` : ""}`}
      style={{
        ...getReaderThemeVars(readerSettings.theme, readerSettings.customTheme),
        ...(backgroundPicture ? { backgroundColor: themeColors.body } : null),
      } as React.CSSProperties}
    >
      <SheetHostContext.Provider value={sheetHost}>
      {/* Everything but the phone's sheets: the screen that steps back while
          one is up (`.motion-recede`). The sheets render into the host after
          it, still inside the shell so they wear the reader theme, but not
          inside the box that scales. Same size as the shell, and positioned,
          so the raised chrome's absolute bars measure against the same box. */}
      <div data-reader-stage className="motion-recede relative flex min-h-0 flex-1 flex-col">
      {backgroundPicture && (
        <div
          aria-hidden
          data-reader-background
          className="pointer-events-none absolute inset-0 -z-10 bg-cover bg-center"
          style={{
            backgroundImage: `url("${convertFileSrc(backgroundPicture.path)}")`,
            opacity: backgroundPicture.opacity / 100,
          }}
        />
      )}
      {/* Invisible overlay to close popovers when clicking anywhere */}
      {settingsOpen && (
        <div
          className="fixed inset-0 z-40"
          onPointerDown={(e) => { e.preventDefault(); setSettingsOpen(false); }}
        />
      )}
      {/* Header */}
      {/* Below the breakpoint this is the silent strip: 40pt, three controls,
          and a height the layout can count on. Its height is load-bearing —
          <main> is its flex sibling, so anything that changes it changes the
          viewport's box and makes foliate re-columnize the whole chapter. That
          is why the rest of the toolbar moved into a floating bar rather than
          into a taller header. */}
      {/* Wide, the bar fades and goes inert after two page turns but keeps its
          height. Its pointer events then land on this wrapper, which brings
          it back. */}
      <div className="shrink-0" {...chromeHoverHandlers}>
      <header
        className={isNarrow
          // Narrow, the strip is part of the page: its colour, no rule under
          // it. The controls that need a surface float above it in glass.
          ? `flex shrink-0 relative select-none ${TOP_INSET}`
          : `flex items-center justify-between gap-1 ${wideHeaderBox} shrink-0 relative select-none transition-opacity duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${chromeFaded ? "opacity-0" : ""} ${inFlowChromeClass}`}
        inert={chromeFaded}
        style={isStandaloneWindow ? {
          backgroundColor: pageColor,
          color: themeColors.text,
        } : isNarrow ? { backgroundColor: pageColor } : undefined}
      >
        {platform.hasTitleBarInset && (
          <div data-tauri-drag-region className={`absolute top-0 left-0 right-0 ${isStandaloneWindow || isNarrow ? "h-titlebar-slim" : "h-titlebar"}`} />
        )}

        {isNarrow ? (
          // Its controls step aside while the raised capsules sit over them —
          // glass shows what is underneath, and two back arrows a few points
          // apart read as a rendering fault. The box keeps its height.
          <div className={`flex h-10 min-w-0 flex-1 items-center gap-1 px-1 ${chromeOpen ? "invisible" : ""}`}>
            {/* A standalone reader cannot route to its own shelf without
                replacing the book, so the book mark reveals the main window's
                library instead. */}
            {isStandaloneWindow ? (
              <button
                type="button"
                onClick={openMainLibrary}
                aria-label={t("reader.returnToLibrary")}
                className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-full bg-accent"
              >
                <BookOpen size={18} className="text-on-accent" />
              </button>
            ) : (
              <button
                type="button"
                // One level at a time. The covering panels sit in the body
                // below this strip, so with one open the screen shows two
                // back-ish arrows stacked at the top-left — and the topmost
                // exiting the whole book while the one under it means "close
                // the panel" is exactly the trap it looks like.
                onClick={() => {
                  if (coveringPanel) {
                    closeAllPanels();
                    return;
                  }
                  leaveReader();
                }}
                aria-label={coveringPanel ? t("reader.panelBack") : t("reader.returnToLibrary")}
                className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-text-muted"
              >
                <ArrowLeft size={18} />
              </button>
            )}
            {/* Centred by giving the two buttons equal, fixed widths rather than
                by absolute positioning: a long chapter name then truncates
                against the buttons instead of running underneath them.

                It is also the dependable way to raise the controls. The body's
                middle tap zone still answers, but it loses every tap that lands
                on a word to the lookup — and on a full page of text most taps
                do, so aiming for the controls there is a coin flip. This strip
                is always on screen and has nothing on it to look up. */}
            <button
              type="button"
              onClick={() => setChromeOpen(true)}
              aria-label={t("reader.showControls")}
              className="h-10 min-w-0 flex-1 cursor-pointer truncate px-1 text-center text-caption leading-4 text-text-muted"
            >
              {narrowLocationLabel}
            </button>
            <button
              type="button"
              onClick={toggleAiPanel}
              aria-label={t("reader.aiAssistant")}
              className={`grid size-10 shrink-0 cursor-pointer place-items-center rounded-full ${
                sidePanel === "ai" ? "text-accent-text" : "text-text-muted"
              }`}
            >
              <AiMark size={18} />
            </button>
          </div>
        ) : (
          <>
        {/* Left section */}
        <div className="flex min-w-0 items-center gap-2 md:gap-3">
          {isStandaloneWindow ? (
            <button
              type="button"
              onClick={openMainLibrary}
              aria-label={t("reader.returnToLibrary")}
              className="hidden size-10 cursor-pointer items-center justify-center rounded-full bg-accent md:flex"
            >
              <BookOpen size={18} className="text-on-accent" />
            </button>
          ) : (
            <>
              {/* 「← 书架」: the way out names where it goes. Button's own
                  `touch:` sizes take it to 44px on a coarse pointer. */}
              <div className="toolbar-group">
                <Button
                  variant="ghost"
                  size="toolbar"
                  className="text-text-secondary"
                  title={t("reader.returnToLibrary")}
                  onClick={() => leaveReader()}
                >
                  <ArrowLeft size={15} />
                  {t("reader.backToShelf")}
                </Button>
              </div>
            </>
          )}

          {isStandaloneWindow ? (
            <>
              {/* TOC on left in standalone window */}
              <div className="w-px h-6 bg-current opacity-15" />
              <Button
                variant="icon"
                size="md"
                active={tocOpen}
                className={`touch:size-11 ${tocOpen ? "bg-accent-bg" : ""}`}
                aria-label={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                aria-expanded={tocOpen}
                title={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                onClick={toggleTocPanel}
              >
                <List size={16} />
              </Button>
              {supportsSearch && (
                <Button
                  variant="icon"
                  size="md"
                  active={searchOpen}
                  className={`touch:size-11 ${searchOpen ? "bg-accent-bg" : ""}`}
                  aria-label={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  aria-expanded={searchOpen}
                  title={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  onClick={toggleSearchPanel}
                >
                  <Search size={16} />
                </Button>
              )}
            </>
          ) : (
            <>
              {/* One line in the main window, straight after 「← 书架」: the
                  chapter, at the button's size and a step quieter, on the same
                  centre line as the tools on the right. The book's name stays
                  the page heading for assistive tech. */}
              <h1 className="sr-only">{book.title}</h1>
              <p className="min-w-0 truncate text-body leading-5 text-text-muted" title={headerLocationLabel}>
                {headerLocationLabel}
              </p>
            </>
          )}
        </div>

        {/* Center — the same one line in a standalone window. Absolutely
            centred, so it has no flex box to be squeezed by and would sit
            straight on top of the buttons at phone width; capped rather than
            hidden. The window title (set when the book loads) names the book. */}
        {isStandaloneWindow && (
          <div className="absolute left-1/2 max-w-[45%] -translate-x-1/2 pointer-events-none">
            <h1 className="sr-only">{book.title}</h1>
            <p className="truncate text-body leading-5 opacity-60" style={{ color: "inherit" }}>
              {headerLocationLabel}
            </p>
          </div>
        )}

        {/* Right section */}
        <div className={isStandaloneWindow ? "flex shrink-0 items-center" : "toolbar-group shrink-0"}>
          {/* TOC button in main window */}
          {!isStandaloneWindow && (
            <>
              <Button
                variant="icon"
                size={toolSize}
                active={tocOpen}
                className={`touch:size-11 ${tocOpen ? "bg-accent-bg" : ""}`}
                aria-label={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                aria-expanded={tocOpen}
                title={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                onClick={toggleTocPanel}
              >
                <List size={16} />
              </Button>
              {supportsSearch && (
                <Button
                  variant="icon"
                  size={toolSize}
                  active={searchOpen}
                  className={`touch:size-11 ${searchOpen ? "bg-accent-bg" : ""}`}
                  aria-label={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  aria-expanded={searchOpen}
                  title={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  onClick={toggleSearchPanel}
                >
                  <Search size={16} />
                </Button>
              )}
            </>
          )}

          {/* Read-aloud keeps its whole cluster or nothing: the collapsed
              transport is five controls in a row, which is the entire phone
              strip on its own. Below the breakpoint it lives in the raised
              chrome's function row, and once playing it has the floating bar
              over the page. */}
          {continuousReadAloudAvailable && (
            continuousReadAloud.state.collapsed && continuousReadAloud.state.status !== "idle" ? (
              <ContinuousReadAloudToolbar
                state={continuousReadAloud.state}
                labels={continuousReadAloudLabels}
                onStart={() => { void continuousReadAloud.start(continuousReadAloud.state.status === "finished"); }}
                onPause={continuousReadAloud.pause}
                onResume={continuousReadAloud.resume}
                onStop={continuousReadAloud.stop}
                onPrevious={() => { void continuousReadAloud.previous(); }}
                onNext={() => { void continuousReadAloud.next(); }}
                onRateChange={continuousReadAloud.setRate}
                onCollapsedChange={continuousReadAloud.setCollapsed}
              />
            ) : (
              <Button
                variant="icon"
                size={toolSize}
                active={continuousReadAloud.state.status !== "idle"}
                className="touch:size-11"
                disabled={!bookReady}
                aria-label={t("reader.continuousReadAloud.start")}
                title={t("reader.continuousReadAloud.start")}
                onClick={() => {
                  if (continuousReadAloud.state.status === "idle") void continuousReadAloud.start();
                  else continuousReadAloud.setCollapsed(true);
                }}
              >
                <Volume2 size={16} />
              </Button>
            )
          )}

          <button
            // `ReaderSettings` measures its popover against this button. Below
            // the breakpoint neither exists: the header is the phone strip, and
            // the settings render as a full-screen sheet that has nothing to
            // anchor to and skips the measurement entirely.
            ref={settingsAnchorRef}
            onClick={() => {
              setSettingsOpen((open) => !open);
              setTocOpen(false);
              setSearchOpen(false);
            }}
            aria-label={t("reader.typography")}
            title={t("reader.typography")}
            className={`hidden md:flex items-center justify-center gap-1 ${isStandaloneWindow ? "size-9" : "size-7"} touch:size-11 rounded-full cursor-pointer transition-colors ${
              settingsOpen ? "text-accent-text" : isStandaloneWindow ? "opacity-60 hover:opacity-100" : "text-text-muted hover:bg-bg-input"
            }`}
          >
            <span className="text-subhead font-semibold leading-6">A</span>
            <span className="text-caption font-semibold leading-4">A</span>
          </button>

          {supportsCfiNavigation && (
            <Button
              variant="icon"
              size={toolSize}
              active={sidePanel === "traces"}
              className="touch:size-11"
              aria-label={t("reader.side.chapter")}
              title={t("reader.side.chapter")}
              onClick={toggleTracesPanel}
            >
              <Layers size={16} />
            </Button>
          )}

          <Button
            variant="icon"
            size={toolSize}
            active={sidePanel === "ai"}
            className="touch:size-11"
            aria-label={t("reader.aiAssistant")}
            title={t("reader.aiAssistant")}
            onClick={toggleAiPanel}
          >
            <AiMark size={16} />
          </Button>
        </div>
          </>
        )}

        {/* Outside the width branch on purpose. Below the breakpoint the
            typography controls are a full-screen sheet reached from the raised
            chrome, so they have to stay mounted even though the toolbar that
            anchors them on desktop is not rendered. */}
        <ReaderSettings
          open={settingsOpen}
          onClose={closeReaderSettings}
          anchorRef={settingsAnchorRef}
          measureTextRect={measureReaderTextRect}
          settings={readerSettings}
          globalSettings={globalReaderSettings}
          onSettingsChange={handleReaderSettingsChange}
          capabilities={capabilities}
          passiveVocab={passiveVocab}
          passiveVocabAvailable={passiveVocabAvailable}
          onPassiveVocabChange={handlePassiveVocabChange}
          onOpenPassiveVocabSettings={openPassiveVocabSettings}
          bookId={bookId}
          bookOverrides={bookOverrides}
          onRestoreBookOverrides={restoreBookOverrides}
          onUndoRestoreBookOverrides={undoRestoreBookOverrides}
          onPromoteBookOverrides={promoteBookOverrides}
          onUndoPromoteBookOverrides={undoPromoteBookOverrides}
          onClearLookupMarks={bookId ? clearLookupMarks : undefined}
        />
      </header>
      </div>

      {/* Body */}
      {/* `relative` is what the narrow panels position against — see `panelShellClass`. */}
      <div
        className="relative flex flex-1 overflow-hidden"
        style={{ backgroundColor: pageColor }}
      >
        {!isNarrow && (earHoldsCards || (aiStreaming && sidePanel !== "ai")) && (
          <ReaderBookmarkEar
            holds={earHoldsCards ? "cards" : "conversation"}
            writing={earHoldsCards ? foldedCards.writing : true}
            // Folded cards come back first: they are what the page turn took
            // away. A conversation still answering keeps the ear after that.
            onOpen={() => (earHoldsCards ? unfoldLearningCards() : setSidePanel("ai"))}
          />
        )}
        {isNarrow ? (
          <>
            <BottomSheet {...narrowSheetProps("toc")}>
              <div className="min-h-0 flex-1">{tocPanel("column")}</div>
            </BottomSheet>
            {supportsSearch && bookId && (
              <BottomSheet {...narrowSheetProps("search")}>
                <div className="min-h-0 flex-1">{searchPanel("column", bookId)}</div>
              </BottomSheet>
            )}
          </>
        ) : (
          <ReaderLeftSide
            side={sides.left}
            segments={spine}
            textArea={readerViewportEl}
            textBox={spineTextBox}
            slotWidth={slotWidth(sides.left, LEFT_CARD_WIDTH, false)}
            slotRef={leftSlotRef}
            chapterCount={topLevelChapterCount}
            canSearch={Boolean(supportsSearch && bookId)}
            peekOnHover={edgePeek}
            onPeek={peekLeftSide}
            onEndPeek={endLeftPeek}
            onPin={() => pinSide("left")}
            onShowView={(view) => {
              if (view === "toc") {
                setTocOpen(true);
                return;
              }
              setSearchOpen(true);
              setSearchFocusToken((token) => token + 1);
            }}
          >
            {/* Both stay mounted, so a search survives a look at the TOC. */}
            <div className={tocCardOpen ? "h-full" : "hidden"}>{tocPanel("card")}</div>
            {supportsSearch && bookId && (
              <div className={searchCardOpen ? "h-full" : "hidden"}>{searchPanel("card", bookId)}</div>
            )}
          </ReaderLeftSide>
        )}
        <div
          className="flex-1 flex flex-col min-w-0 transition-[translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none"
          style={{
            backgroundColor: pageColor,
            // The text stepping aside for a floating right card: a translation,
            // never a reflow. See `placeRightCard`.
            translate: rightShift ? `${-rightShift}px 0` : undefined,
          }}
        >
          <main
            ref={attachReaderViewport}
            className="reader-page-viewport flex-1 relative overflow-hidden"
            style={{ backgroundColor: pageColor }}
            onClick={() => {
              setSettingsOpen(false);
              // Clicks inside the iframe (text content) don't bubble out
              // through the sandbox boundary, so this fires only for clicks
              // on the margins/white space around the page — i.e. "anywhere
              // else" from the reader's perspective. Drop the in-iframe text
              // selection so the highlight doesn't linger.
              viewRef.current?.deselect?.();
            }}
          >
            {isTextBook ? (
              <TextBookReader
                key={`${book.id}:${readerRetry}`}
                bookId={book.id}
                initialLocation={textInitialLocation}
                settings={readerSettings}
                onReady={handleTextBookReady}
                onProgress={handleTextBookProgress}
                onInteraction={openLearningInteraction}
                onError={handleTextBookError}
                onRegisterNavigation={registerTextBookNavigation}
                onRegisterPageNavigation={registerTextBookPageNavigation}
                onHighlightClick={handleTextHighlightClick}
                doubleClickQuickLookup={doubleClickQuickLookup}
                markerStyle={markerStyle}
                onReaderBinding={handleReaderBinding}
                // The same handler the foliate tap-zone loop calls. Text books
                // never get that loop — `readerOpenKey()` returns null for them,
                // and they have no chapter iframe to attach listeners to — so
                // the phone's three zones have to come in through the component.
                onTapZone={handleTapZone}
                chromeOpenRef={chromeOpenRef}
                oneHandModeRef={oneHandModeRef}
                preglossEnabled={preglossEnabled}
                onPreglossTap={openPreglossCard}
                sentenceGlossEnabled={sentenceGlossEnabled}
                onSentenceGlossTap={openSentenceGlossCard}
                weaveEnabled={weaveEnabled}
                weavePercent={weavePercent}
                onWeaveTap={openWeaveCard}
              />
            ) : (
              <div
                ref={viewerRef}
                className="w-full h-full"
                style={book.format === "pdf" ? { backgroundColor: "#ffffff" } : undefined}
              />
            )}
            {book.format === "pdf" && (() => {
              const overlay = getPdfOverlays(readerSettings.theme, readerSettings.customTheme);
              if (!overlay) return null;
              return overlay.layers.map((style, i) => (
                <div
                  key={i}
                  className="z-10 pointer-events-none absolute inset-0"
                  style={style}
                />
              ));
            })()}
            {(ocrAvailable && ocrHudOpen) || bindingHud ? (
              <div className="pointer-events-none absolute bottom-5 left-1/2 z-40 flex w-full -translate-x-1/2 justify-center px-3">
                {ocrAvailable && ocrHudOpen ? (
                  <OcrReaderHud
                    packageStatus={ocrPackage.status}
                    packageError={ocrPackage.errorCode}
                    job={ocrJob.job}
                    jobError={ocrJob.errorCode}
                    busyAction={ocrJob.action}
                    onOpenSettings={() => void openOcrSettings()}
                    onStart={startOcr}
                    onCancel={() => void ocrJob.cancel().catch(() => {})}
                    onRetry={retryOcr}
                    onDismiss={() => setOcrHudOpen(false)}
                  />
                ) : (
                  <div
                    role="status"
                    className="max-w-[min(520px,calc(100%_-_24px))] rounded-md bg-[#18181B]/90 px-3 py-2 text-center text-caption leading-5 text-white shadow-popover"
                  >
                    {bindingHud}
                  </div>
                )}
              </div>
            ) : null}
            {!bookReady && (
              <div className="absolute inset-0 z-20 bg-bg-surface flex items-center justify-center">
                <div className="flex flex-col items-center gap-3">
                  <Loader2 size={24} className="animate-spin text-text-muted" />
                  <span className="text-callout text-text-muted">{t("reader.preparingBook")}</span>
                  {showStuckHint && (
                    <button
                      type="button"
                      className="mt-1 cursor-pointer text-caption text-accent-text underline-offset-2 hover:underline"
                      onClick={() => setDiagnosticsPanelOpen(true)}
                    >
                      {t("reader.diagnostics.stuckHint")}
                    </button>
                  )}
                </div>
              </div>
            )}
            {/* Arriving in a book the reader did not choose to open needs an
                explanation and a way out, both in the same strip. It stays put
                until dismissed rather than fading like the in-book return pill:
                that pill offers to undo a jump inside a book the reader knows
                they are in, and this one is the only thing saying why they are
                somewhere else. */}
            {crossBookJump && (
              <div
                role="status"
                className="absolute inset-x-0 top-0 z-20 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-border bg-bg-surface/95 px-4 py-2 text-caption text-text-muted backdrop-blur"
              >
                <span>
                  {quoteAnchorMissed
                    ? t("reader.crossBookJump.arrivedAtChapter", { book: crossBookJump.from.title })
                    : t("reader.crossBookJump.arrived", { book: crossBookJump.from.title })}
                </span>
                <button
                  type="button"
                  className="cursor-pointer font-medium text-accent-text hover:opacity-70"
                  onClick={() => {
                    const target = crossBookJump;
                    setCrossBookJump(null);
                    setQuoteAnchorMissed(false);
                    navigate(`/reader/${target.from.bookId}`, {
                      state: crossBookReturnState(target),
                    });
                  }}
                >
                  {t("reader.crossBookJump.return", { book: crossBookJump.from.title })}
                </button>
                <button
                  type="button"
                  className="cursor-pointer hover:text-text-primary"
                  onClick={() => {
                    setCrossBookJump(null);
                    setQuoteAnchorMissed(false);
                  }}
                >
                  {t("reader.crossBookJump.dismiss")}
                </button>
              </div>
            )}
            {quoteJumpUnavailable && (
              <div
                role="status"
                className="absolute inset-x-0 bottom-20 z-30 flex justify-center px-4"
              >
                <button
                  type="button"
                  onClick={() => setQuoteJumpUnavailable(null)}
                  className="max-w-[min(520px,calc(100%_-_24px))] cursor-pointer rounded-md bg-[#18181B]/90 px-3 py-2 text-center text-caption leading-5 text-white shadow-popover"
                >
                  {t("reader.crossBookJump.unavailable", { book: quoteJumpUnavailable })}
                </button>
              </div>
            )}
            {jumpHistoryLabel && (
              <button
                type="button"
                onClick={handleJumpBack}
                aria-hidden={!jumpHistoryVisible}
                tabIndex={jumpHistoryVisible ? 0 : -1}
                // The pill is z-20 and the read-aloud bar z-30, so on a phone —
                // where that bar moved to the bottom — the pill would sit
                // underneath it and the one way back from a footnote jump would
                // be invisible for as long as the book is being read aloud.
                // 62px is the bar's min-height; the pill keeps its own 1rem
                // gutter on top of it. Desktop keeps the bar at the top and is
                // untouched.
                className={`absolute ${
                  isNarrow && readAloudBarOnScreen ? "bottom-[calc(62px+1rem)]" : "bottom-4"
                } left-6 z-20 flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-accent-bg text-accent-text shadow-sm cursor-pointer transition-opacity duration-300 motion-reduce:transition-none hover:opacity-80 ${
                  jumpHistoryVisible ? "opacity-100" : "pointer-events-none opacity-0"
                }`}
              >
                <ArrowLeft size={14} />
                <span className="text-body font-medium">
                  {t("reader.jumpHistory.return", { label: jumpHistoryLabel })}
                </span>
              </button>
            )}
            {/* Read-aloud bar, floating over the page rather than above it.
                In flow it reserved ~62px, so every open and close resized the
                viewport and made the paginator re-columnize — the reader
                watched the text re-wrap for a control they open for a few
                minutes. As an overlay it costs no relayout at all. It does hide
                whatever is under it, sometimes the sentence being spoken; that
                is accepted, because the bar shows that sentence itself.

                Click is stopped here so the toolbar keeps behaving as it did
                outside <main>: bubbling would reach the viewport handler and
                deselect the reader's selection on every transport press. */}
            {readAloudBarOnScreen && (
                <div
                  // Bottom on a phone: the transport is a thumb control, and at
                  // the top of the page it sat under the reading hand's reach
                  // and over the first line of text. It needs no safe-area
                  // padding down there — the silent strip is a flex sibling
                  // below <main> and already holds that inset open.
                  className={`absolute inset-x-0 z-30 ${isNarrow ? "bottom-0" : "top-0"}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <ContinuousReadAloudToolbar
                    state={continuousReadAloud.state}
                    labels={continuousReadAloudLabels}
                    onStart={() => { void continuousReadAloud.start(continuousReadAloud.state.status === "finished"); }}
                    onPause={continuousReadAloud.pause}
                    onResume={continuousReadAloud.resume}
                    onStop={continuousReadAloud.stop}
                    onPrevious={() => { void continuousReadAloud.previous(); }}
                    onNext={() => { void continuousReadAloud.next(); }}
                    onRateChange={continuousReadAloud.setRate}
                    // Under narrow the collapsed capsule's home is the header
                    // cluster, which is not rendered below the breakpoint —
                    // collapsing there would keep the audio playing with no
                    // transport anywhere on screen. So this bar does not offer
                    // it, rather than offering a way out that leads nowhere.
                    onCollapsedChange={isNarrow ? undefined : continuousReadAloud.setCollapsed}
                    placement={isNarrow ? "bottom" : "top"}
                  />
                </div>
              )}
            {!continuousReadAloudActive && <ReadingPlaybackBar />}
          </main>

          {/* Bottom progress bar */}
          <footer
            // The 8px bottom gutter is a floor, not the value. This footer is
            // the last thing on the screen, so on a phone its 8px lands inside
            // the home indicator's 34pt and the progress readout sits under the
            // bar — and because it is a `shrink-0` sibling of <main>, whatever
            // it fails to reserve is room the text above it keeps and then has
            // clipped. `max()` so desktop is untouched: no inset, no change.
            className={`${isNarrow ? "" : "px-page"} pb-[max(0.5rem,var(--spacing-safe-bottom))] pt-0 shrink-0 ${isStandaloneWindow || backgroundPicture || isNarrow ? "" : "bg-bg-surface"}`}
            style={isStandaloneWindow ? {
              backgroundColor: pageColor,
              color: themeColors.text,
            } : isNarrow ? { backgroundColor: pageColor } : undefined}
          >
            {isNarrow ? (
              // The silent strip: 24pt, one readout, no track. The scrubber and
              // the function keys live in the raised chrome now, so nothing here
              // needs a finger-sized target and the strip can stay this thin.
              //
              // While the read-aloud bar is up the strip keeps its box and drops
              // its contents. Emptying the box instead would change <main>'s
              // height and re-columnize the chapter on every play and stop.
              <div
                className={`flex h-6 items-center justify-start gap-2 text-caption tabular-nums ${
                  // The EPUB readout is a button that carries its own px-4 —
                  // its tap target has to reach the edge of the strip even
                  // though its text does not. The static spans (PDF, text
                  // books) are not tappable and would otherwise start at x=0,
                  // touching the bezel. Padding them here rather than there
                  // keeps the two readouts from being padded twice.
                  supportsScrubber
                    ? ""
                    : "pl-[max(var(--spacing-page),var(--spacing-safe-left))] pr-[max(var(--spacing-page),var(--spacing-safe-right))]"
                } ${isStandaloneWindow ? "opacity-60" : "text-text-muted"}`}
              >
                {readAloudBarVisible || chromeOpen ? null : progressReadout(true)}
              </div>
            ) : (
            // No standing track: the spine already shows the whole book, and
            // a second line across the bottom read as a divider. The footer
            // rests as one line of small type; resting the pointer on it (or
            // tabbing into it) floats the scrubber up over that line, the way
            // Apple Books and Kindle keep theirs out of sight until asked for.
            <div
              className="relative"
              onPointerEnter={(event) => { if (event.pointerType === "mouse") openFooterScrubber(); }}
              onPointerLeave={closeFooterScrubberSoon}
              onFocus={openFooterScrubber}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closeFooterScrubberSoon();
              }}
            >
              {/* The footer's height is set here, not by its contents, so it
                  has to be told about the finger: `Button` grows to 44px under
                  `touch:` and a 32px row would let the PDF zoom controls hang
                  out over the progress readout. */}
              <div className="flex items-center justify-between h-8 touch:h-11">
                <div className={`flex min-w-0 items-center gap-2 text-caption tabular-nums transition-opacity duration-[var(--motion-fast)] ${isStandaloneWindow ? "opacity-60" : "text-text-muted"} ${footerScrubberOpen ? "!opacity-0" : ""}`}>
                  {progressReadout(false)}
                </div>
                {book.format === "pdf" && pdfZoomControls}
                <span className="w-8 touch:w-11" aria-hidden="true" />
              </div>
              {supportsScrubber && (
                <div
                  className={`glass-bar motion-panel absolute bottom-0 left-1/2 z-30 w-[min(100%,560px)] -translate-x-1/2 rounded-[var(--radius-card)] px-4 pb-2 pt-3 ${
                    footerScrubberOpen ? "" : "pointer-events-none translate-y-2 opacity-0"
                  }`}
                  data-open={footerScrubberOpen}
                  inert={!footerScrubberOpen}
                >
                  <ProgressScrubber
                    progress={progress}
                    ticks={scrubberTicks}
                    onCommit={handleScrubberCommit}
                    raised
                  />
                  <div className="mt-1 flex items-center justify-between gap-3 text-caption tabular-nums text-text-secondary">
                    <span className="min-w-0 truncate">{footerScrubberLabel}</span>
                    <span className="shrink-0">{t("reader.bookProgress", { progress })}</span>
                  </div>
                </div>
              )}
            </div>
            )}
          </footer>
        </div>

        {wrapRightSide(
        <div
          ref={(node) => {
            // Wide, the card is what a drag resizes; see `wrapRightSide`.
            if (isNarrow) panelRef.current = node;
          }}
          className={isNarrow || rightShown ? "flex min-h-0 flex-1 flex-col" : "hidden"}
          onPointerDownCapture={blockPageTurnKeyboard}
        >
          {/* No tab bar: X-Ray moved to the traces panel, so the conversation is
              the only thing in here and a one-tab switcher would be a label
              pretending to be a control. The panel gains back its 45px. */}
          <div className={rightShown === "ai" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <div className="relative flex-1 min-h-0">
              <div className="h-full">
                <AiPanel
                  active={sidePanel === "ai"}
                  bookId={bookId}
                  bookTitle={book.title}
                  bookAuthor={book.author}
                  currentChapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length ? chapters[currentChapterIndex].title : undefined}
                  currentSectionIndex={currentSectionIndex >= 0 ? currentSectionIndex : undefined}
                  currentScopeStartIndex={currentScope.start}
                  currentScopeEndIndex={currentScope.end}
                  currentScopeAmbiguous={currentScope.ambiguous}
                  getViewportText={getViewportText}
                  getSelectionQuote={getSelectionQuote}
                  context={aiContext}
                  initialChatId={initialChatId}
                  onContextConsumed={consumeAiContext}
                  onNavigateToCfi={navigateToCitedCfi}
                  onNavigateToSource={navigateToCitedSource}
                  // A cross-book quote changes the route param but not this
                  // component instance, and the bookId reset effect does not
                  // touch `sidePanel` — so without this the other book opens
                  // underneath a full-screen AI panel, hiding both the passage
                  // and the offer to go back.
                  onNavigateToQuote={navigateToQuotedSource}
                  onLookupWord={lookupWordInPanel}
                  onSelectText={openPanelSelectionMenu}
                  onStreamingChange={setAiStreaming}
                  // Last page of a chapter (pages count from 1; a one-page
                  // section such as a cover is not a chapter's end).
                  atChapterEnd={book.format !== "pdf" && !!pageInfo && pageInfo.total > 1 && pagesLeftInSection(pageInfo) === 0}
                />
              </div>
            </div>
          </div>
          {supportsCfiNavigation && rightShown === "traces" && bookId && (
            <div className="min-h-0 flex-1">
            <ReaderTracesPanel
              tab={isNarrow && tracesTab === "chapter" ? "notes" : tracesTab}
              onTabChange={setTracesTab}
              chapterProps={isNarrow ? undefined : {
                bookId,
                chapterTitle: currentChapterTitle ?? undefined,
                scope: currentScope,
                readPosition: readPeoplePosition,
                positionKey: liveLocation ?? undefined,
                onNavigate: (cfi) => { navigateToCfi(cfi); },
                onOpenChat: (chatId) => {
                  setInitialChatId(chatId);
                  setSidePanel("ai");
                },
                onShowWholeBook: setTracesTab,
              }}
              vocabProps={tracesVocabProps}
              notesProps={tracesNotesProps}
              xrayProps={{
                bookId,
                interaction: xrayInteraction,
                getCurrentLocation: () => currentCfiRef.current,
                currentChapter: currentChapterIndex >= 0 ? chapters[currentChapterIndex]?.title : undefined,
                progress,
                onClear: () => setXrayInteraction(null),
                // Only a jump that actually landed hands the screen back — a
                // failed one would close the panel and leave the reader looking
                // at the same page with nothing to say why.
                onNavigate: async (source) => {
                  const arrived = await navigateToSource(source) !== false;
                  if (arrived) closeNarrowPanels();
                  return arrived;
                },
                // Sits next to `onNavigate` in the same list and means the same
                // thing to a reader — "take me to that page" — so it hands the
                // screen back the same way.
                onNavigateCurrent: async (location) => {
                  const arrived = await navigateToCurrentXrayOccurrence(location);
                  if (arrived) closeNarrowPanels();
                  return arrived;
                },
              }}
            />
            </div>
          )}
        </div>,
        )}
      </div>

      {/* The raised chrome: three capsules along the top (back, where you
          are, the assistant) and one tray along the bottom, floating on the
          page in the floating-bar glass.
          Absolutely positioned over the shell rather than expanded into the
          flex column: an in-flow bar would change <main>'s height and make
          foliate re-columnize the chapter every time the reader tapped the
          middle of the page.
          Always mounted below the breakpoint so it can fade and drift in and
          out; hidden, it is `inert` and lets every touch through. Up, only the
          capsules and the tray take touches — the rows that hold them do not,
          so a tap between two capsules still lands on the page (and puts the
          chrome away, see `useReaderInteractions`).
          z-30 puts it over the page and under the sheets (z-80). Clicks on a
          control stop there so they do not reach the viewport handler that
          clears the reader's selection. */}
      {isNarrow && (
        <div
          inert={!chromeOpen}
          aria-hidden={!chromeOpen || undefined}
          className={`pointer-events-none absolute inset-0 z-30 transition-[opacity,translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
            chromeOpen ? "opacity-100" : "opacity-0"
          }`}
        >
          <div
            className={`absolute inset-x-0 top-0 flex items-center gap-2 pl-[max(12px,var(--spacing-safe-left))] pr-[max(12px,var(--spacing-safe-right))] ${TOP_INSET} transition-[translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
              chromeOpen ? "translate-y-0" : "-translate-y-2"
            }`}
          >
            {/* Same handoff as the silent strip below: reveal the library in
                the main window without replacing this reader window. */}
            <button
              type="button"
              data-haptic="light"
              onClick={(event) => {
                event.stopPropagation();
                if (isStandaloneWindow) openMainLibrary();
                else leaveReader();
              }}
              aria-label={t("reader.returnToLibrary")}
              className="glass-bar pointer-events-auto mt-1 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-text-primary"
            >
              {isStandaloneWindow ? <BookOpen size={18} /> : <ArrowLeft size={19} />}
            </button>
            {/* Two lines: the strip underneath says where you are; the raised
                capsule has room to also say what you are in, which is the
                question a reader who just opened the controls is most likely
                asking. */}
            <div
              className="glass-bar pointer-events-auto mt-1 flex h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-full px-4"
              onClick={(event) => event.stopPropagation()}
            >
              <span className="w-full truncate text-center text-body font-semibold leading-[18px] text-text-primary">
                {book.title}
              </span>
              <span className="w-full truncate text-center text-caption leading-[14px] text-text-secondary">
                {narrowLocationLabel}
              </span>
            </div>
            <button
              type="button"
              data-haptic="light"
              onClick={(event) => { event.stopPropagation(); setChromeOpen(false); toggleAiPanel(); }}
              aria-label={t("reader.aiAssistant")}
              className={`glass-bar pointer-events-auto mt-1 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full ${
                sidePanel === "ai" ? "text-accent-text" : "text-text-primary"
              }`}
            >
              <AiMark size={18} />
            </button>
          </div>

          <div
            className={`absolute inset-x-0 bottom-0 pl-[max(12px,var(--spacing-safe-left))] pr-[max(12px,var(--spacing-safe-right))] pb-[max(12px,var(--spacing-safe-bottom))] transition-[translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
              chromeOpen ? "translate-y-0" : "translate-y-2"
            }`}
          >
            <div
              className="glass-bar pointer-events-auto rounded-[26px] px-1 pb-1"
              onClick={(event) => event.stopPropagation()}
            >
              {/* The scrubber is unconditional here, as it is in the desktop
                  footer's floating card: a reader who has deliberately raised
                  the controls is asking to move through the book. */}
              {supportsScrubber && (
                <div className="px-4 pt-3.5">
                  <ProgressScrubber
                    progress={progress}
                    ticks={scrubberTicks}
                    onCommit={handleScrubberCommit}
                  />
                </div>
              )}
              {/* Zoom is absolutely placed so the readout stays centred on the
                  tray's midline whether or not the book is a PDF — the readout
                  is the same control as the one in the silent strip, and it
                  should not move when the chrome comes up. */}
              <div className="relative flex min-h-10 items-center justify-center gap-2 px-3 text-caption tabular-nums text-text-secondary">
                {progressReadout(false)}
                {book.format === "pdf" && (
                  <div className="absolute right-2 top-1/2 -translate-y-1/2">{pdfZoomControls}</div>
                )}
              </div>
              <div className="flex items-stretch gap-0.5">
                {chromeActions.map((action) => {
                  const Icon = action.icon;
                  return (
                    <button
                      key={action.id}
                      type="button"
                      data-haptic="select"
                      disabled={action.disabled}
                      aria-disabled={action.disabled || undefined}
                      title={action.label}
                      onClick={() => { setChromeOpen(false); action.run(); }}
                      className={`flex min-h-13 flex-1 cursor-pointer flex-col items-center justify-center gap-1 rounded-[20px] disabled:cursor-default disabled:opacity-35 ${
                        action.active ? "text-accent-text" : "text-text-primary"
                      }`}
                    >
                      <Icon size={20} />
                      <span className="line-clamp-2 max-w-full text-center text-micro leading-3">{action.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* The one-time tap-zone guide, over everything including the raised
          bars (it portals to <body>). */}
      {shouldShowZoneGuide({
        narrow: isNarrow,
        readingMode: readerSettings.readingMode,
        bookReady,
        shownFlag: zoneGuideShownFlag,
      }) && (
        <ReaderZoneGuide oneHand={oneHandMode} onDismiss={dismissZoneGuide} />
      )}

      <ReaderChapterPalette
        open={chapterPaletteOpen}
        chapters={tocChapters}
        currentPage={currentChapterIndex + 1}
        onJump={handleTocNavigate}
        onClose={() => setChapterPaletteOpen(false)}
      />

      {bookId && book && <ReaderExportDialog
        open={exportOpen}
        bookId={bookId}
        bookTitle={book.title}
        onClose={() => setExportOpen(false)}
        resolveChapter={resolveExportChapter}
      />}

      {/* Context Menu */}
      <Presence>{contextMenu && (
        <ReaderContextMenu
          anchorRect={contextMenu.anchorRect}
          text={contextMenu.text}
          kind={contextMenu.kind}
          marked={markState.selectionFullyMarked}
          hasBookWordMark={markState.hasBookWordMark}
          markStateLoading={markState.loading}
          bindings={readerBindings}
          showShortcuts={showMenuShortcuts}
          order={learningCardConfig.selectionMenus[contextMenu.kind]
            .filter((item) => item.enabled)
            .map((item) => readerMenuAction(item.id))}
          customActions={learningCardConfig.selectionMenus[contextMenu.kind]
            .filter((item) => item.enabled && item.id.startsWith("custom_") && item.name && item.prompt)
            .map((item) => ({ id: item.id as `custom_${string}`, name: item.name! }))}
          onCustomAction={(id) => {
            const item = learningCardConfig.selectionMenus[contextMenu.kind].find((entry) => entry.id === id);
            if (!item?.name || !item.prompt) return;
            setCustomAction({ interaction: contextMenu, action: { name: item.name, prompt: item.prompt } });
            setContextMenu(null);
          }}
          onClose={() => {
            bumpContextMenuRequest();
            setContextMenu(null);
          }}
          onCopy={() => {
            void copyToClipboard(contextMenu.text);
            setContextMenu(null);
          }}
          onExplain={() => {
            openLearningCard({ ...contextMenu, trigger: "word-quick-lookup" });
            setContextMenu(null);
          }}
          onQuote={() => {
            setAiContext({
              text: contextMenu.text,
              cfi: contextMenu.location || undefined,
            });
            openAiChat();
            setContextMenu(null);
          }}
          onXray={contextMenu.location ? () => openXray(contextMenu) : undefined}
          // Only a single click on a word can end as a glance. A word reached
          // by dragging a selection gets the same card, but the gesture no
          // longer says "I stopped on this word" — and under-counting is the
          // side to err on for something that costs mastery.
          onGlance={bookId && contextMenu.trigger === "word-menu"
            ? (definition) => handleDictionaryGlance(contextMenu, definition)
            : undefined}
          onLookup={() => {
            openLearningCard({ ...contextMenu, trigger: "word-quick-lookup" });
            setContextMenu(null);
          }}
          onNote={contextMenu.location ? (() => {
            setSelectedNoteAnchor({
              anchorKind: "selection",
              scope: "book",
              location: contextMenu.location,
              selectedText: contextMenu.text,
            });
            openTraces("notes");
            setContextMenu(null);
          }) : undefined}
          onTranslate={() => {
            setTranslation({
              x: contextMenu.anchorRect.right,
              y: contextMenu.anchorRect.top,
              text: contextMenu.text,
              context: contextMenu.context,
              cfi: contextMenu.location || undefined,
            });
            setContextMenu(null);
          }}
          onSave={() => {
            if (!bookId) return;
            collectWord({
              bookId,
              word: contextMenu.text,
              contextSentence: contextMenu.context,
              cfi: contextMenu.location,
            }).then(() => {
              window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: contextMenu.location, word: contextMenu.text } }));
            }).catch((error) => console.error("Failed to save selection:", error));
            setContextMenu(null);
          }}
          onToggleMark={supportsManualAnnotations && contextMenu.location ? (() => {
            const interaction = contextMenu;
            const manualFullyMarked = markState.manualSelectionFullyMarked;
            const hasManualSelectionMark = markState.hasManualSelectionMark;
            const hasLookupOccurrence = markState.hasLookupOccurrenceMark;
            const hasBookRule = markState.hasBookWordMark;
            const bookRuleExcluded = markState.bookWordMarkExcluded;
            bumpContextMenuRequest();
            setContextMenu(null);
            if (!interaction.location || !bookId) return;
            const replaceManualMarks = async (plan: HighlightMutationPlan | null) => {
              if (!plan || (plan.removeIds.length === 0 && plan.additions.length === 0)) return;
              await invoke<Highlight[]>("replace_highlights", {
                bookId,
                removeIds: plan.removeIds,
                additions: plan.additions,
              });
              window.dispatchEvent(new CustomEvent("highlight-changed", { detail: { bookId } }));
            };
            (async () => {
              const highlights = await invoke<Highlight[]>("list_highlights", { bookId });
              if (interaction.kind === "word" && markState.selectionFullyMarked) {
                if (hasLookupOccurrence) {
                  await invoke("set_lookup_occurrence_mark_enabled", {
                    bookId,
                    word: interaction.text,
                    location: interaction.location,
                    enabled: false,
                  });
                  window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: interaction.text } }));
                }
                if (hasManualSelectionMark) {
                  await replaceManualMarks(await highlightRemovalPlan(interaction, highlights));
                }
                if (hasBookRule && !bookRuleExcluded) {
                  await invoke("set_word_mark_exception", {
                    bookId,
                    word: interaction.text,
                    location: interaction.location,
                    excluded: true,
                    matchForms: markerStyleRef.current.wordMatchScope === "forms",
                  });
                  window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
                }
              } else if (interaction.kind === "word" && hasBookRule) {
                if (bookRuleExcluded) {
                  await invoke("set_word_mark_exception", {
                    bookId,
                    word: interaction.text,
                    location: interaction.location,
                    excluded: false,
                    matchForms: markerStyleRef.current.wordMatchScope === "forms",
                  });
                  window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
                } else {
                  // The fully-marked branch above owns removal. This path is
                  // retained for defensive state refreshes only.
                  return;
                }
              } else if (interaction.kind === "word"
                && !manualFullyMarked
                && supportsWordMarkers
                && markMatchingWordsRef.current) {
                await invoke("set_word_mark_rule_enabled", {
                  bookId,
                  word: interaction.text,
                  enabled: true,
                  color: "lookup",
                });
                window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
              } else if (interaction.kind === "word") {
                await replaceManualMarks(await highlightMutationPlan(interaction, highlights));
              } else {
                const plan = manualFullyMarked
                  ? await highlightRemovalPlan(interaction, highlights)
                  : await highlightMutationPlan(interaction, highlights);
                await replaceManualMarks(plan);
              }
              await refreshAnnotations();
            })().catch((err) => console.error("Failed to toggle mark:", err));
          }) : undefined}
          onRemoveBookWordMark={contextMenu.kind === "word" && markState.hasBookWordMark ? (() => {
            const interaction = contextMenu;
            // Remove the rule that is actually marking this occurrence, which
            // under form matching may be a rule on another form of the word.
            const ruleWord = markState.bookWordMarkWord ?? interaction.text;
            bumpContextMenuRequest();
            setContextMenu(null);
            if (!bookId) return;
            invoke("remove_word_mark", { bookId, word: ruleWord })
              .then(async () => {
                window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: ruleWord } }));
                window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: ruleWord } }));
                await refreshAnnotations();
              })
              .catch((error) => console.error("Failed to remove book word mark:", error));
          }) : undefined}
        />
      )}</Presence>

      <PresenceGroup>{bookId && learningCards.map((card, index) => (
        <LearningCardController
          key={card.id}
          interaction={card.interaction}
          bookId={bookId}
          bookTitle={book?.title}
          bookAuthor={book?.author}
          chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
            ? chapters[currentChapterIndex].title
            : undefined}
          config={learningCardConfig}
          readerRect={readerRect}
          getTextRect={getReaderPageRect}
          stackIndex={index}
          elevated={card.id === topLearningCardId}
          folded={Boolean(card.folded) && !isNarrow}
          onLoadingChange={(loading) => setLearningCardLoading(card.id, loading)}
          onLookupWord={(event) => lookupWordInPanel(event, card.interaction)}
          onSelectText={(event) => openPanelSelectionMenu(event, card.interaction)}
          onClose={() => closeLearningCard(card.id)}
          onFocus={() => setTopLearningCardId(card.id)}
          onAskAi={(quote, cfi, analysis, source) => {
            // The card becomes the right card, so it goes as the right card
            // comes: read where it stands first, then let it go.
            prepareDockMorph(source, sidePanel !== null);
            closeLearningCard(card.id);
            setAiContext({ text: quote, cfi, analysis });
            openAiChat();
          }}
          onViewAllNotes={() => {
            // Only a standalone reader has a library window to hand off to;
            // in the library's own window the library is a route away.
            if (isStandaloneWindow) invoke("open_library_on_main", { filter: "notes" }).catch(() => {});
            else void navigate("/", { state: { openFilter: "notes" } });
          }}
          onLookupSuccess={handleLookupSuccess}
        />
      ))}</PresenceGroup>

      {preglossCard && bookId && (
        <PreglossCard
          key={`${preglossCard.interaction.location}:${preglossCard.item.lemma}`}
          interaction={preglossCard.interaction}
          item={preglossCard.item}
          onAction={handlePreglossAction}
          onClose={closePreglossCard}
        />
      )}

      {sentenceGlossCard && bookId && (
        <SentenceGlossCard
          key={`${sentenceGlossCard.interaction.location}:${sentenceGlossCard.item.key}`}
          interaction={sentenceGlossCard.interaction}
          item={sentenceGlossCard.item}
          onAction={handleSentenceGlossAction}
          onClose={closeSentenceGlossCard}
        />
      )}
      {weaveCard && bookId && (
        <WeaveCard
          key={`${weaveCard.interaction.location}:${weaveCard.item.lemma}`}
          interaction={weaveCard.interaction}
          item={weaveCard.item}
          onAction={handleWeaveAction}
          onClose={closeWeaveCard}
        />
      )}

      <Presence>{customAction && bookId && (
        <Suspense fallback={null}>
          <ExplainPopover
            key={`${customAction.interaction.location}:${customAction.action.name}`}
            x={customAction.interaction.anchorRect.right}
            y={customAction.interaction.anchorRect.top}
            text={customAction.interaction.text}
            sentence={customAction.interaction.context}
            bookTitle={book?.title}
            chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
              ? chapters[currentChapterIndex].title
              : undefined}
            bookId={bookId}
            cfi={customAction.interaction.location}
            customAction={customAction.action}
            onClose={() => setCustomAction(null)}
            onAskFollowUp={(quote, cfi, focusWord) => {
              setAiContext({ text: quote, cfi, focusWord });
              openAiChat();
            }}
          />
        </Suspense>
      )}</Presence>

      <Presence>{translation && (
        <TranslationPopover
          x={translation.x}
          y={translation.y}
          text={translation.text}
          context={translation.context}
          bookId={bookId!}
          bookTitle={book?.title}
          bookAuthor={book?.author}
          chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
            ? chapters[currentChapterIndex].title
            : undefined}
          cfi={translation.cfi}
          onClose={() => setTranslation(null)}
          onAskFollowUp={(quote, cfi, focusWord) => {
            setAiContext({ text: quote, cfi, focusWord });
            openAiChat();
          }}
        />
      )}</Presence>

      <Presence>{footnote && (
        <FootnotePopover
          x={footnote.x}
          y={footnote.y}
          marker={footnote.marker}
          href={footnote.href}
          contentHost={footnote.contentHost}
          contentHeight={footnote.contentHeight}
          onClose={() => setFootnote(null)}
          onJumpToSource={() => {
            // The popover itself never navigates and never pushes — only this
            // explicit "jump to source" click is a real jump (P1.3).
            pushJump(currentCfiRef.current, getCurrentJumpLabel());
            viewRef.current?.goTo(footnote.href).catch(() => {});
            setFootnote(null);
          }}
        />
      )}</Presence>

      <Presence>{readerToast && <Toast>{readerToast}</Toast>}</Presence>
      <ReaderDiagnosticsPanel
        open={diagnosticsPanelOpen}
        onClose={() => setDiagnosticsPanelOpen(false)}
      />

      </div>
      <div data-sheet-host ref={setSheetHost} />
      </SheetHostContext.Provider>
    </div>
    </ReaderMarkStoreContext.Provider>
  );
}
