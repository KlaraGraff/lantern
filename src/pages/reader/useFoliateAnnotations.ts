import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { ReaderSettingsState } from "../../components/ReaderSettings";
import type { DictionaryWord } from "../../hooks/useDictionary";
import {
  syncWordMarks,
  classifySelection,
  contextForRange,
  normalizeInteractionText,
  textRangeWithinRange,
  viewportRectForRange,
  type ReaderInteraction,
} from "../../components/reader-interaction";
import { capPileChips } from "../../components/review/review-piles";
import { readerPreferenceSettingKeys } from "./useReaderSettingsSync";
import { fontBoxHeight, glyphInset } from "../../components/glyph-metrics";
import type { Highlight } from "../../hooks/useBookmarks";
import {
  MARKER_STYLE_SETTING_KEY,
  effectiveAutomaticMarkerStyle,
  markerOverlayStyle,
  parseMarkerStyleConfig,
  wordMarkerCss,
  type MarkerStyleConfig,
  type MarkerVisualStyle,
} from "../../components/marker-style";
import {
  NOTE_ANCHOR_MARK_OPACITY,
  NOTE_ANCHOR_MARK_SENTINEL,
  READING_HIGHLIGHT_COLOR,
  READING_HIGHLIGHT_OPACITY,
  SAVED_HIGHLIGHT_OPACITY,
  noteAnchorMarkColor,
  savedHighlightColor,
  washBlendMode,
  wordMarkerColor,
  wordMarkerForMastery,
  wordMarkerStyle,
} from "../../components/mark-palette";
import {
  fadedLookupMarkStyle,
  lookupFadeLevel,
  FADED_LOOKUP_STRENGTH,
} from "../../components/lookup-fade";
import {
  installCustomFontFacesInDocument,
  type CustomFontRecord,
} from "../../components/custom-fonts";
import { getFontFamily, getReaderMeasure } from "../../components/reader-settings";
import { getReaderCSS, getReaderThemeVars } from "./reader-theme";
import { expandWordForms } from "../../components/word-forms";
import type { AnnotationStyleKind, FoliateView } from "./foliate-types";
import {
  cleanupPassiveVocabAnnotations,
  installPassiveVocabAnnotations,
  updatePassiveVocabAnnotations,
  isNarrowPassiveVocabViewport,
  passiveVocabLabel,
  selectPassiveVocab,
  type PassiveVocabDomAnnotation,
  type PassiveVocabSettings,
} from "../../components/passive-vocab";
import {
  PREGLOSS_ANNOTATION_PREFIX,
  PREGLOSS_CHANGED_EVENT,
  capPreglossPerScreen,
  placePregloss,
  preglossRange,
  quoteOccurrences,
  type VisiblePregloss,
} from "../../components/pregloss";
import {
  SENTENCE_GLOSS_CHANGED_EVENT,
  cleanupSentenceGlosses,
  insideSentence,
  installSentenceGlosses,
  sentenceGlossDocumentText,
  type PlacedSentence,
  type VisibleSentenceGloss,
} from "../../components/sentence-gloss";
import {
  WEAVE_CHANGED_EVENT,
  WEAVE_DEFAULT_PERCENT,
  installWeave,
  withClaimedAnchors,
  type VisibleWeave,
} from "../../components/weave";
import {
  AUTO_LINE_SPACING_CJK,
  AUTO_LINE_SPACING_LATIN,
  isAutoLineSpacing,
} from "../../components/reader-paragraph-settings";
import {
  cleanupChapterEndHint,
  installChapterEndHint,
  shouldShowChapterEndHint,
} from "../../components/chapter-end-hint";
import {
  cleanupBookFinishedHint,
  installBookFinishedHint,
} from "../../components/book-finished-hint";
import { loadReaderNotes } from "./load-reader-notes";
import {
  createMarkStore,
  type LookupOccurrenceMark,
  type MarkChange,
  type MarkData,
  type MarkStore,
  type NoteAnchorMark,
} from "./mark-store";
import type { ReaderMarkSource } from "./mark-store-context";
import { notifySettingsChanged } from "../../components/settings-events";

// Reader.tsx has its own copy of this pair for the same reason: a standalone
// reader window (opened from the shelf, one book per window) has no library
// list of its own, so "go review" there means closing the window rather than
// routing within it. Duplicated here instead of threaded through as a prop
// because this hook is the only place that needs it, and Reader.tsx is not a
// file this feature is allowed to touch.
const chapterEndHintAppWindow = getCurrentWebviewWindow();
const isStandaloneReaderWindow = chapterEndHintAppWindow.label.startsWith("reader-");

export type {
  LookupOccurrenceMark,
  NoteAnchorMark,
  WordMarkException,
  WordMarkRule,
} from "./mark-store";

type MarkerKind = "lookup" | "vocab";
/**
 * `fade` rides alongside `kind` rather than inside it: a tap on a faded lookup
 * mark still opens the learning card, and that path keys off `kind === "lookup"`
 * (see `useFoliateView`). How faint the mark is drawn is a separate question
 * from what it is.
 */
export type FoliateMarker = {
  color: string;
  kind: MarkerKind;
  fade?: "full" | "faded";
  /** Stored location, when the visible marker was narrowed from a sentence CFI. */
  sourceLocation?: string;
};
type AppliedAnnotation = { color: string; styleKind: AnnotationStyleKind };

function drawMarkerRects(
  rects: DOMRectList,
  style: MarkerVisualStyle,
  isPdf: boolean,
  boxHeight: number | null,
  // 0–1, the underline's own share of the fade. The background already carries
  // it in `style.opacity`; the underline group is otherwise drawn solid.
  underlineOpacity = 1,
) {
  const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
  group.setAttribute("fill", style.color);
  // Text split by a word marker or an inline tag reports one rect per fragment.
  // Grouping the fills under a single opacity keeps their rounded edges from
  // overlapping into a darker seam.
  const fills = document.createElementNS("http://www.w3.org/2000/svg", "g");
  fills.setAttribute("opacity", String(style.opacity / 100));
  const lines = document.createElementNS("http://www.w3.org/2000/svg", "g");
  if (underlineOpacity < 1) lines.setAttribute("opacity", String(underlineOpacity));
  group.append(fills, lines);
  for (const { left, top, height, width } of rects) {
    // getClientRects reports the line box, so a wide line height would paint a
    // slab around the word. Sit the marker on the glyphs instead.
    const inset = glyphInset(height, boxHeight);
    const markHeight = height - inset * 2;
    const markTop = top + inset;
    if (style.background) {
      const background = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const pad = isPdf ? 1 : 0;
      background.setAttribute("x", String(Math.floor(left)));
      background.setAttribute("y", String(markTop - pad));
      background.setAttribute("height", String(markHeight + pad * 2));
      background.setAttribute("width", String(Math.ceil(width)));
      background.setAttribute("rx", isPdf ? "1" : "0");
      fills.append(background);
    }
    if (style.underline) {
      const underline = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      underline.setAttribute("x", String(left));
      underline.setAttribute("y", String(markTop + markHeight - 1.5));
      underline.setAttribute("height", "1.5");
      underline.setAttribute("width", String(width));
      underline.setAttribute("rx", "0.75");
      lines.append(underline);
    }
  }
  return group;
}

interface DrawAnnotationDetail {
  draw(renderer: (rects: DOMRectList) => SVGGElement): void;
  annotation: {
    color: string;
    styleKind?: AnnotationStyleKind;
    /**
     * How much of a continuously-read sentence the voice has already spoken,
     * 0–1. Absent or `null` means the engine reports no word timings, and the
     * whole sentence is drawn as one shade rather than a guessed split.
     */
    progress?: number | null;
  };
  range?: Range;
}

/** Spoken text keeps the established weight; what is still ahead sits back. */
const CONTINUOUS_SPOKEN_OPACITY = "0.42";
const CONTINUOUS_AHEAD_OPACITY = "0.16";


/**
 * Which screen a range falls on: one screen is one column of the paginated
 * layout, measured across the whole section (see `applyPassiveVocabAnnotations`).
 */
function screenOfRange(range: Range, screenSize: number, alongBlockAxis: boolean): number {
  if (screenSize <= 0) return 0;
  const rect = range.getBoundingClientRect();
  const offset = alongBlockAxis ? rect.top : rect.left;
  return Number.isFinite(offset) ? Math.floor(offset / screenSize) : 0;
}
export function drawFoliateAnnotation(
  { draw, annotation, range }: DrawAnnotationDetail,
  markerStyle: MarkerStyleConfig,
  isPdf: boolean,
  // Asked for rather than passed: foliate keeps this callback and re-runs it on
  // every relayout, including the one a theme change causes. A backdrop read
  // here would be the one the mark was first drawn against, and a highlight
  // would keep blending for the old page until the reader turned to the next.
  pageBackdrop: () => string,
) {
  const boxHeight = fontBoxHeight(range?.startContainer ?? null);
  if (annotation.styleKind === "continuous") {
    const progress = typeof annotation.progress === "number" && Number.isFinite(annotation.progress)
      ? Math.min(1, Math.max(0, annotation.progress))
      : null;
    draw((rects) => {
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("fill", annotation.color);
      group.style.mixBlendMode = washBlendMode(pageBackdrop());
      const boxes = Array.from(rects);
      // The split is measured along the underline, not in characters: rects are
      // what the renderer gives us, and their widths already track the glyphs
      // they cover — including across a line break, where the sentence arrives
      // as two boxes and a character count would say nothing about either.
      const total = boxes.reduce((sum, box) => sum + box.width, 0);
      // `null` progress paints the whole sentence as spoken, which is the shade
      // this highlight has always used. An unsplit underline is the honest
      // fallback; a zero-width spoken part would claim the voice had not started.
      let spokenLeft = progress === null ? total : total * progress;
      for (const { left, top, height, width } of boxes) {
        const inset = glyphInset(height, boxHeight);
        const glyphTop = top + inset;
        const glyphHeight = height - inset * 2;
        const y = String(glyphTop + glyphHeight * 0.61);
        const markHeight = String(Math.max(2, glyphHeight * 0.39));
        const spoken = Math.max(0, Math.min(width, spokenLeft));
        spokenLeft -= spoken;
        const segments: [number, number, string][] = [
          [left, spoken, CONTINUOUS_SPOKEN_OPACITY],
          [left + spoken, width - spoken, CONTINUOUS_AHEAD_OPACITY],
        ];
        for (const [x, segmentWidth, opacity] of segments) {
          if (segmentWidth <= 0) continue;
          const marker = document.createElementNS("http://www.w3.org/2000/svg", "rect");
          marker.setAttribute("x", String(x));
          marker.setAttribute("y", y);
          marker.setAttribute("height", markHeight);
          marker.setAttribute("width", String(segmentWidth));
          marker.setAttribute("opacity", opacity);
          marker.setAttribute("rx", "1");
          group.append(marker);
        }
      }
      return group;
    });
    return;
  }
  if (annotation.styleKind === "note") {
    // A hairline sitting on the baseline, not a band through the words: a note
    // anchor has to be findable when looked for and invisible when not. The
    // colour follows the paper for the reason every mark's does — see
    // `noteAnchorMarkColor`.
    const color = noteAnchorMarkColor(pageBackdrop());
    draw((rects) => {
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("fill", color);
      group.setAttribute("opacity", String(NOTE_ANCHOR_MARK_OPACITY));
      for (const { left, top, height, width } of rects) {
        const baseline = top + height - glyphInset(height, boxHeight);
        const line = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        line.setAttribute("x", String(left));
        line.setAttribute("y", String(baseline - 1));
        line.setAttribute("height", "1");
        line.setAttribute("width", String(width));
        group.append(line);
      }
      return group;
    });
    return;
  }
  if (annotation.styleKind === "manual"
    || annotation.styleKind === "automatic"
    || annotation.styleKind === "automaticFaded") {
    const faded = annotation.styleKind === "automaticFaded";
    const base = annotation.styleKind === "manual"
      ? markerStyle.manual
      : effectiveAutomaticMarkerStyle(markerStyle);
    // Relative to whatever the reader set, never a fixed pair of numbers — see
    // `FADED_LOOKUP_STRENGTH`. A manual mark never reaches this branch faded:
    // the reader drew it, so it is theirs to remove.
    const style = faded ? fadedLookupMarkStyle(base) : base;
    const underlineOpacity = faded ? FADED_LOOKUP_STRENGTH : 1;
    draw((rects) => drawMarkerRects(rects, markerOverlayStyle(style), isPdf, boxHeight, underlineOpacity));
    return;
  }
  const marker = wordMarkerStyle[annotation.color];
  if (marker) {
    draw((rects) => {
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("fill", marker.color);
      group.setAttribute("opacity", String(marker.opacity));
      for (const { left, top, height, width } of rects) {
        const baseline = top + height - glyphInset(height, boxHeight);
        if (marker.dashed) {
          // A rect cannot dash, and emitting one rect per dash would round its
          // corners into dots. A stroked line at zero height can, and sits in
          // the same 1.5px band once it is centred rather than topped.
          const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
          line.setAttribute("x1", String(left));
          line.setAttribute("x2", String(left + width));
          line.setAttribute("y1", String(baseline - 0.75));
          line.setAttribute("y2", String(baseline - 0.75));
          line.setAttribute("stroke", marker.color);
          line.setAttribute("stroke-width", "1.5");
          line.setAttribute("stroke-dasharray", "3 2.5");
          group.append(line);
          continue;
        }
        const line = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        line.setAttribute("x", String(left));
        line.setAttribute("y", String(baseline - 1.5));
        line.setAttribute("height", "1.5");
        line.setAttribute("width", String(width));
        line.setAttribute("rx", "0.75");
        group.append(line);
      }
      return group;
    });
    return;
  }
  // Saved highlights name their colour ("yellow"); the reading highlight passes
  // a hex value. Falling back to yellow for anything unnamed had been quietly
  // repainting it, so a constant chosen to be unmistakable never once reached
  // the screen — the sentence being read aloud looked like a yellow highlight.
  const reading = annotation.color === READING_HIGHLIGHT_COLOR;
  const color = savedHighlightColor[annotation.color]
    ?? (/^#[0-9a-f]{6}$/i.test(annotation.color) ? annotation.color : savedHighlightColor.yellow);
  draw((rects) => {
    const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
    group.setAttribute("fill", color);
    group.setAttribute("opacity", String(reading ? READING_HIGHLIGHT_OPACITY : SAVED_HIGHLIGHT_OPACITY));
    // Blended into the page so the words keep their contrast under it — but
    // which way depends on the page. Multiplying into the dark theme was
    // subtracting light that was not there, and the read-aloud wash vanished.
    group.style.mixBlendMode = washBlendMode(pageBackdrop());
    for (const { left, top, height, width } of rects) {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const pad = isPdf ? 1 : 0;
      const inset = glyphInset(height, boxHeight);
      rect.setAttribute("x", String(Math.floor(left)));
      rect.setAttribute("y", String(top + inset - pad));
      rect.setAttribute("height", String(height - inset * 2 + pad * 2));
      rect.setAttribute("width", String(Math.ceil(width)));
      rect.setAttribute("rx", isPdf ? "1" : "0");
      group.append(rect);
    }
    return group;
  });
}

interface ResolvedLocation {
  index: number;
  anchor: (doc: Document) => Range;
}

interface UseFoliateAnnotationsOptions {
  bookId?: string;
  bookReady: boolean;
  isTextBook: boolean;
  /** Gates the §2.2 book-finished hint below — an already-finished book never shows it. */
  isFinished: boolean;
  supportsManualAnnotations: boolean;
  supportsWordMarkers: boolean;
  supportsCfiNavigation: boolean;
  supportsReflowSettings: boolean;
  readerSettings: ReaderSettingsState;
  passiveVocab: PassiveVocabSettings;
  /** English-book pregloss (an auto-analysis job, default on). */
  preglossEnabled?: boolean;
  /** English-book sentence translations (an auto-analysis job, default on). */
  sentenceGlossEnabled?: boolean;
  /** Chinese-book weave (an auto-analysis job, default on). */
  weaveEnabled?: boolean;
  /** Weave's ceiling, in percent of a section's words. */
  weavePercent?: number;
  readerSettingsRef: MutableRefObject<ReaderSettingsState>;
  viewRef: MutableRefObject<FoliateView | null>;
  markerStyle: MarkerStyleConfig;
  markerStyleRef: MutableRefObject<MarkerStyleConfig>;
  markMatchingWordsRef: MutableRefObject<boolean>;
  setMarkerStyle: Dispatch<SetStateAction<MarkerStyleConfig>>;
  setReaderSettings: Dispatch<SetStateAction<ReaderSettingsState>>;
  textReaderNavigateRef: MutableRefObject<((location: string, flash?: boolean) => boolean) | null>;
  currentCfiRef: MutableRefObject<string | null>;
  /** Jump-history push (P1.3) — see `useJumpHistory`. */
  pushJump: (location: string | null | undefined, label: string) => void;
  getCurrentLabel: () => string;
  /** The book-finished hint's action — same command a manual shelf finish runs. */
  onMarkBookFinished: () => void;
  /** `"pdf"` vs anything else, same distinction `useReaderInteractions` makes for its own `ReaderInteraction`s. */
  bookFormat: string;
  /** Opens the same word-lookup card any other in-book tap opens — reused unmodified for the chapter-end hint's chips. */
  openLearningCard: (interaction: ReaderInteraction) => void;
  onToast: (message: string) => void;
}

export function useFoliateAnnotations({
  bookId,
  bookReady,
  isTextBook,
  isFinished,
  supportsManualAnnotations,
  supportsWordMarkers,
  supportsCfiNavigation,
  supportsReflowSettings,
  readerSettings,
  passiveVocab,
  preglossEnabled = false,
  sentenceGlossEnabled = false,
  weaveEnabled = false,
  weavePercent = WEAVE_DEFAULT_PERCENT,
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
  onMarkBookFinished,
  bookFormat,
  openLearningCard,
  onToast,
}: UseFoliateAnnotationsOptions) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const autoMarkersRef = useRef(new Map<string, FoliateMarker>());
  const appliedAnnotationsRef = useRef(new Map<string, AppliedAnnotation>());
  const navigationFlashRef = useRef(new Map<string, number>());
  const markerSnapshotRef = useRef<{
    highlights: Highlight[];
    vocab: DictionaryWord[];
    lookupOccurrences: LookupOccurrenceMark[];
    noteAnchors: NoteAnchorMark[];
  } | null>(null);
  const wordMarkWordsRef = useRef<string[]>([]);
  // Pregloss candidates per section (spine index) for this book. Filled by
  // `requestPregloss`; a section is only asked for once per open book.
  const preglossRef = useRef(new Map<number, VisiblePregloss[]>());
  const preglossRequestedRef = useRef(new Set<number>());
  const preglossGenerationRef = useRef(0);
  const applyPassiveVocabRef = useRef<(() => void) | null>(null);
  const requestPreglossRef = useRef<((index: number) => void) | null>(null);
  // Sentence translations per section, fetched the same way as pregloss.
  const sentenceGlossRef = useRef(new Map<number, VisibleSentenceGloss[]>());
  const sentenceGlossRequestedRef = useRef(new Set<number>());
  const sentenceGlossGenerationRef = useRef(0);
  const requestSentenceGlossRef = useRef<((index: number) => void) | null>(null);
  // Weave, per section, the same way; plus the hints this reader claimed,
  // kept until a fetch reports them so the page does not move meanwhile.
  const weaveRef = useRef(new Map<number, VisibleWeave[]>());
  const weaveRequestedRef = useRef(new Set<number>());
  const weaveClaimedRef = useRef(new Map<number, Map<string, number>>());
  const weaveGenerationRef = useRef(0);
  const requestWeaveRef = useRef<((index: number) => void) | null>(null);
  const wordMarkExceptionsRef = useRef(new Set<string>());
  // `reader_incremental_decorations = "false"` sends every change down the
  // whole-chapter path that every change took before; see
  // docs/impls/reader-incremental-decorations.md §7.4.
  const incrementalRef = useRef(true);
  useEffect(() => {
    incrementalRef.current = true;
    invoke<string | null>("get_setting", { key: "reader_incremental_decorations" })
      .then((value) => { incrementalRef.current = value !== "false"; })
      .catch(() => {});
  }, [bookId]);


  // Where a saved word sits, worked out once. A CFI's section never changes;
  // the word's own CFI inside a loaded document does not either, because
  // every layer this page adds is CFI-transparent. Before this cache every
  // repaint resolved every saved word of the book again — thousands of CFI
  // walks, each leaving Ranges behind that slowed the next DOM change.
  const resolvedCacheRef = useRef(new Map<string, ResolvedLocation | null>());
  const visibleLocationCacheRef = useRef(new WeakMap<Document, Map<string, string | null>>());
  useEffect(() => {
    resolvedCacheRef.current = new Map();
    visibleLocationCacheRef.current = new WeakMap();
  }, [bookId]);

  /** A saved location, parsed once: its section and how to find it in that section's document. */
  const resolveLocation = useCallback((cfi: string): ResolvedLocation | null => {
    // The fallback switch reads every location afresh, as before the cache.
    const cache = incrementalRef.current ? resolvedCacheRef.current : new Map<string, ResolvedLocation | null>();
    if (cache.has(cfi)) return cache.get(cfi) ?? null;
    let resolved: ResolvedLocation | null;
    try {
      const result = viewRef.current?.resolveCFI(cfi);
      resolved = typeof result?.index === "number" && typeof result.anchor === "function"
        ? { index: result.index, anchor: result.anchor }
        : null;
    } catch {
      resolved = null;
    }
    cache.set(cfi, resolved);
    return resolved;
  }, [viewRef]);

  const sectionIndexOf = useCallback((cfi: string): number | null => (
    resolveLocation(cfi)?.index ?? null
  ), [resolveLocation]);

  /**
   * The CFI of the word itself inside the sentence its saved location points
   * at, in whichever loaded document holds it; `null` when it is not loaded or
   * no longer there. A stale location draws nothing; it must never fall back
   * to marking the whole sentence that used to carry the word.
   */
  const visibleWordLocation = useCallback((cfi: string, word: string): string | null => {
    const view = viewRef.current;
    if (!view) return null;
    const index = sectionIndexOf(cfi);
    if (index === null) return null;
    const content = (view.renderer?.getContents?.() ?? [])
      .find((entry: { index?: number }) => entry.index === index);
    const doc = content?.doc as Document | undefined;
    if (!doc) return null;
    let cache = incrementalRef.current ? visibleLocationCacheRef.current.get(doc) : new Map<string, string | null>();
    if (!cache) visibleLocationCacheRef.current.set(doc, cache = new Map());
    const key = `${cfi}\0${word}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    let visible: string | null = null;
    try {
      const sourceRange = resolveLocation(cfi)!.anchor(doc);
      const wordRange = textRangeWithinRange(sourceRange, word, doc.documentElement.lang || undefined);
      if (wordRange) visible = view.getCFI(index, wordRange);
    } catch {
      visible = null;
    }
    cache.set(key, visible);
    return visible;
  }, [resolveLocation, sectionIndexOf, viewRef]);

  const applyAnnotations = useCallback(async (reapplyVisible = false) => {
    const view = viewRef.current;
    if (!view || !supportsManualAnnotations) return;
    const snapshot = markerSnapshotRef.current;
    if (!snapshot) return;
    const { highlights, vocab, lookupOccurrences, noteAnchors } = snapshot;
    const manual = new Set(highlights.map((highlight) => highlight.cfi_range));
    const settings = readerSettingsRef.current;
    const next = new Map<string, FoliateMarker>();
    if (settings.showLookupMarkers) {
      for (const mark of lookupOccurrences) {
        if (!mark.enabled || !mark.location || manual.has(mark.location)) continue;
        // `gone` occurrences still arrive in the list — the backend needs them
        // for its own bookkeeping — and it is here that they stop being drawn.
        const level = lookupFadeLevel(mark.fade, settings.lookupMarkersNeverFade);
        if (!level) continue;
        next.set(mark.location, { color: wordMarkerColor.lookup, kind: "lookup", fade: level });
      }
    }
    if (supportsWordMarkers) {
      // Words the whole-word layer is already painting in the document itself.
      // Both layers draw an underline, at different heights — the CSS one sits
      // at `text-underline-offset`, the overlay one on the baseline — so a word
      // in both ends up with two parallel lines under it. One word, one mark:
      // where the word layer paints, the overlay stands down. It loses nothing,
      // because a rule paints every occurrence of the word, this one included.
      const wordLayer = supportsReflowSettings && settings.showLookupMarkers
        ? new Set(wordMarkWordsRef.current)
        : new Set<string>();
      for (const word of vocab) {
        if (!word.cfi || manual.has(word.cfi)) continue;
        if (wordLayer.has(normalizeInteractionText(word.word))) continue;
        // Looked up by tier, never worked out by elimination. The chain this
        // replaced ended in "everything that is not mastered or learning", so
        // `familiar` — a real tier since migration 038 — was painted with the
        // brand-new-word colour and hidden by the new-word switch. A `null` here
        // is `mastered`, or a tier the palette has not been taught yet; both
        // draw nothing rather than falling into someone else's bucket.
        const mark = wordMarkerForMastery(word.mastery);
        if (!mark || !settings[mark.visibility]) continue;
        const visibleCfi = visibleWordLocation(word.cfi, word.word);
        if (visibleCfi) {
          next.set(visibleCfi, {
            color: mark.color,
            kind: "vocab",
            sourceLocation: word.cfi,
          });
        }
      }
    }
    autoMarkersRef.current = next;
    const desired = new Map<string, AppliedAnnotation>([...next.entries()].map(([cfi, marker]) => [
      cfi,
      {
        color: marker.color,
        styleKind: marker.kind !== "lookup"
          ? "vocab"
          : marker.fade === "faded" ? "automaticFaded" : "automatic",
      },
    ]));
    // Note anchors go in first and never overwrite: foliate's overlayer is keyed
    // by CFI, so a note mark laid over a highlight would evict the highlight
    // rather than sit under it. Where a passage already carries a mark, that
    // mark is the stronger cue and the note anchor has nothing to add.
    for (const note of noteAnchors) {
      if (note.location && !desired.has(note.location)) {
        desired.set(note.location, { color: NOTE_ANCHOR_MARK_SENTINEL, styleKind: "note" });
      }
    }
    for (const highlight of highlights) {
      desired.set(highlight.cfi_range, { color: highlight.color, styleKind: "manual" });
    }
    const previous = appliedAnnotationsRef.current;
    const cfis = new Set([...previous.keys(), ...desired.keys()]);
    await Promise.all([...cfis].map(async (cfi) => {
      const oldAnnotation = previous.get(cfi);
      const newAnnotation = desired.get(cfi);
      if (!reapplyVisible
        && oldAnnotation?.color === newAnnotation?.color
        && oldAnnotation?.styleKind === newAnnotation?.styleKind) return;
      if (oldAnnotation !== undefined) await view.deleteAnnotation({ value: cfi }).catch(() => {});
      if (newAnnotation !== undefined) {
        await view.addAnnotation({
          value: cfi,
          color: newAnnotation.color,
          styleKind: newAnnotation.styleKind,
        }).catch(() => {});
      }
    }));
    appliedAnnotationsRef.current = desired;
  }, [
    readerSettingsRef,
    supportsManualAnnotations,
    supportsReflowSettings,
    supportsWordMarkers,
    viewRef,
    visibleWordLocation,
  ]);

  // "Go review" from the chapter-end line: a standalone reader window has no
  // library of its own to route within, so there it just closes back to the
  // window that does (falling back to a plain navigate if the close somehow
  // fails). The normal in-app reader hands the intent to Home the same way the
  // existing chat/vocab deep links do — via `location.state`, for Home's own
  // code to pick up.
  //
  // Both branches destroy the webview the click came from, and this runs
  // inside a section iframe's own click dispatch. Doing that synchronously
  // asks WebKit to free a frame it is still dispatching an event in; the
  // teardown therefore waits for the next task, by which point the event is
  // done and the layer tree has settled. Cheap insurance against the same
  // class of crash the `a[href]` fix above addresses at the source.
  const reviewChapterEndHint = useCallback(() => {
    window.setTimeout(() => {
      if (isStandaloneReaderWindow) {
        chapterEndHintAppWindow.close().catch(() => navigate("/"));
      } else {
        navigate("/", { state: { openReview: true } });
      }
    }, 0);
  }, [navigate]);

  // "Don't show again": takes effect immediately and everywhere, not just on
  // the page the reader is looking at — the setting is global, so every
  // currently loaded section document has its line pulled the moment this
  // fires, not just on the next per-document install.
  const dismissChapterEndHint = useCallback(() => {
    const next = { ...readerSettingsRef.current, chapterEndReviewHint: false };
    readerSettingsRef.current = next;
    setReaderSettings(next);
    // Same key the settings-panel toggle writes (`readerPreferenceSettingKeys.chapterEndReviewHint`
    // in useReaderSettingsSync.ts) — imported rather than repeated as a second
    // literal, so this "don't show again" and that toggle can never end up
    // reading and writing two different settings that happen to look alike.
    const values = { [readerPreferenceSettingKeys.chapterEndReviewHint]: "false" };
    invoke("set_settings_bulk", { settings: values }).catch(() => {});
    notifySettingsChanged(values).catch(() => {});
    for (const { doc } of viewRef.current?.renderer?.getContents?.() ?? []) {
      if (doc) cleanupChapterEndHint(doc);
    }
    // The only feedback this click gets: a toast that says where the words
    // went, not whether the reader meant it — no confirmation, no undo offer.
    onToast(t("reader.chapterEndHint.dismissedToast"));
  }, [onToast, readerSettingsRef, setReaderSettings, t, viewRef]);

  // The book-finished hint's own "don't show again" — same shape as
  // `dismissChapterEndHint` just above: a global setting, applied immediately
  // to every loaded section document, not only the one the reader is on.
  const dismissBookFinishedHint = useCallback(() => {
    const next = { ...readerSettingsRef.current, bookFinishedHint: false };
    readerSettingsRef.current = next;
    setReaderSettings(next);
    const values = { book_finished_hint: "false" };
    invoke("set_settings_bulk", { settings: values }).catch(() => {});
    notifySettingsChanged(values).catch(() => {});
    for (const { doc } of viewRef.current?.renderer?.getContents?.() ?? []) {
      if (doc) cleanupBookFinishedHint(doc);
    }
  }, [readerSettingsRef, setReaderSettings, viewRef]);

  // What each document's in-text layers were last installed from. A layer
  // whose inputs did not move is left as it is: reinstalling it unwraps and
  // rewraps the same nodes and reads layout in between, which on a long
  // chapter cost more than the change that asked for it.
  const passiveInputsRef = useRef(new WeakMap<Document, unknown[]>());
  const passiveVocabInputsRef = useRef(new WeakMap<Document, string>());
  const passiveScreensRef = useRef(new WeakMap<Document, Map<string, number | null>>());
  // A layer wrote to a document since the overlay was last drawn: its lines
  // may have moved, and ranges in rewrapped nodes may have collapsed.
  const overlayStaleRef = useRef(false);
  const chapterEndInputsRef = useRef(new WeakMap<Document, unknown[]>());
  const bookFinishedInputsRef = useRef(new WeakMap<Document, unknown[]>());
  const anchorResolvesRef = useRef(new WeakMap<Document, Map<string, boolean>>());
  // Installed hints call through here, so a hint left in place by the check
  // above still reaches the page's current callbacks.
  const hintCallbacks = {
    openLearningCard,
    onMarkBookFinished,
    bookFormat,
    reviewChapterEndHint,
    dismissChapterEndHint,
    dismissBookFinishedHint,
  };
  const hintCallbacksRef = useRef(hintCallbacks);
  useEffect(() => {
    hintCallbacksRef.current = hintCallbacks;
  });

  /** Whether a saved location resolves to a Range in this document at all; asked once per document. */
  const anchorResolves = useCallback((doc: Document, cfi: string): boolean => {
    let cache = incrementalRef.current ? anchorResolvesRef.current.get(doc) : new Map<string, boolean>();
    if (!cache) anchorResolvesRef.current.set(doc, cache = new Map());
    const known = cache.get(cfi);
    if (known !== undefined) return known;
    let resolves: boolean;
    try {
      resolves = !!resolveLocation(cfi)?.anchor(doc);
    } catch {
      resolves = false;
    }
    cache.set(cfi, resolves);
    return resolves;
  }, [resolveLocation]);

  // A saved word's own text inside the section document it resolves into.
  const wordRangeIn = useCallback((doc: Document, index: number, cfi: string, word?: string) => {
    try {
      const resolved = resolveLocation(cfi);
      if (!resolved || resolved.index !== index) return null;
      const sourceRange = resolved.anchor(doc);
      return word
        ? textRangeWithinRange(sourceRange, word, doc.documentElement.lang || undefined)
        : sourceRange;
    } catch {
      return null;
    }
  }, [resolveLocation]);

  // Reads before writes. A paint measures the screen of every saved word the
  // gloss layer has not placed yet before any layer writes, so the browser
  // answers from the layout it already has; the gloss layer then reads only
  // after its own writes. One forced layout per paint instead of two.
  // Whether an AI reading aid has anything placed in this section. The three
  // ship on (12-03), so "switched on" alone would send every saved-word change
  // down the whole install even for a reader with no AI service, whose aids
  // never return a single item. What decides is whether one is on the page.
  const aiAidsIn = useCallback((index: number) => (
    (preglossEnabled && (preglossRef.current.get(index)?.length ?? 0) > 0)
    || (sentenceGlossEnabled && (sentenceGlossRef.current.get(index)?.length ?? 0) > 0)
    || (weaveEnabled && (weaveRef.current.get(index)?.length ?? 0) > 0)
  ), [preglossEnabled, sentenceGlossEnabled, weaveEnabled]);

  const measureNewPassiveWords = useCallback((vocab: DictionaryWord[]) => {
    const renderer = viewRef.current?.renderer;
    if (!renderer || !incrementalRef.current) return;
    if (!passiveVocab.enabled) return;
    const screenSize = Number(renderer.size) || 0;
    const alongBlockAxis = renderer.scrollProp === "scrollTop";
    for (const { doc, index } of (renderer.getContents?.() ?? []) as Array<{ doc?: Document; index?: number }>) {
      if (!doc || typeof index !== "number" || aiAidsIn(index)) continue;
      // Only a document whose glosses were installed keeps screens to add to.
      const screens = passiveScreensRef.current.get(doc);
      if (!screens) continue;
      for (const word of vocab) {
        if (!word.cfi || sectionIndexOf(word.cfi) !== index) continue;
        const key = `${word.cfi}\0${word.word}`;
        if (screens.has(key)) continue;
        const range = wordRangeIn(doc, index, word.cfi, word.word);
        screens.set(key, range ? screenOfRange(range, screenSize, alongBlockAxis) : null);
      }
    }
  }, [aiAidsIn, passiveVocab.enabled, sectionIndexOf, viewRef, wordRangeIn]);

  const installPassiveVocabLayers = useCallback((loaded?: { doc: Document; index: number }, options?: { force?: boolean }) => {
    const view = viewRef.current;
    if (!view) return;
    const contents = loaded ? [loaded] : (view.renderer?.getContents?.() ?? []);
    const vocab = markerSnapshotRef.current?.vocab ?? [];
    const force = !!options?.force || !incrementalRef.current;
    const unchanged = (store: WeakMap<Document, unknown[]>, doc: Document, inputs: unknown[]) => {
      const previous = store.get(doc);
      store.set(doc, inputs);
      return !force && !!previous && previous.length === inputs.length
        && previous.every((value, at) => Object.is(value, inputs[at]));
    };
    const vocabIn = (index: number) => vocab.filter((word) => word.cfi && sectionIndexOf(word.cfi) === index);
    // One screen is one column of Foliate's CSS-columns layout, and a content
    // document is laid out in full: a rect measured inside the section iframe
    // is absolute across every column, not relative to whatever is on screen
    // now. That is exactly how the paginator itself turns a rect into a page
    // (`#scrollToRect` divides the same number by the same `size`), so the
    // bucket a word lands in here is stable and does not change as the reader
    // turns pages — which is why this can be computed once per document
    // instead of re-running on every relocate. Re-installing ruby on relocate
    // would change line heights, reflow the columns, and fire relocate again.
    const renderer = view.renderer;
    const screenSize = Number(renderer?.size) || 0;
    // `scrollProp` and the size Foliate reports are always on the same axis:
    // vertical writing and scrolled flow both page along the block axis.
    const alongBlockAxis = renderer?.scrollProp === "scrollTop";
    // Weave goes in last, over whatever the glosses left: their install
    // starts by clearing every wrapper, the weave ones included.
    const installWeaveIn = (doc: Document, index: number) => {
      if (!weaveEnabled || !bookId) return;
      const lineSpacing = readerSettingsRef.current.lineSpacing;
      const claimed = weaveClaimedRef.current.get(index) ?? new Map<string, number>();
      const anchors = installWeave(doc, withClaimedAnchors(weaveRef.current.get(index) ?? [], claimed), {
        uniformLineHeight: isAutoLineSpacing(lineSpacing) ? AUTO_LINE_SPACING_CJK : Number(lineSpacing),
        percent: weavePercent,
      });
      if (anchors.length === 0) return;
      anchors.forEach((anchor) => claimed.set(anchor.quote, anchor.ordinal));
      weaveClaimedRef.current.set(index, claimed);
      void invoke("weave_claim_anchors", { bookId, sectionIndex: index, anchors }).catch(() => {});
    };
    // A pass over the documents for the chapter-end line. Kept
    // separate from the word-gloss loop below rather than merged into it: the line has
    // nothing to do with word density or `supportsWordMarkers`/
    // `supportsReflowSettings` (a scrolling or plain-reflow book still finishes
    // chapters), and folding the two would make one feature's gate silently
    // start applying to the other's.
    const settings = readerSettingsRef.current;
    const themeVars = getReaderThemeVars(settings.theme, settings.customTheme);
    // The reader's resolved paper palette, not the host stylesheet's CSS
    // variables — those do not reach inside a section document's iframe. The
    // fallbacks are the "original" theme's own values (`getReaderThemeVars`
    // returns `undefined` only for a theme id outside the five it knows,
    // which `ReaderSettingsState` does not allow, so these should be inert).
    const chapterEndColor = {
      muted: themeVars?.["--color-text-muted"] ?? "#71717b",
      rule: themeVars?.["--color-border-light"] ?? "rgba(0,0,0,.08)",
    };
    for (const { doc, index } of contents as Array<{ doc?: Document; index?: number }>) {
      if (!doc || typeof index !== "number") continue;
      // "Distinct saved words in this chapter" — not a string match against the
      // TOC, but the same CFI→Range resolution the passive-vocab loop above
      // uses: a word counts for this document only if its saved location
      // actually resolves into it. Collected here, not just tallied — the
      // expanded panel shows the words themselves, and this is the one pass
      // that already resolves each one's CFI, so keeping the matches (and
      // their resolved Ranges, for the word-click handler below) costs no
      // extra lookups.
      const chapterWords = vocabIn(index).filter((word) => anchorResolves(doc, word.cfi!));
      if (unchanged(chapterEndInputsRef.current, doc, [
        settings.chapterEndReviewHint,
        JSON.stringify(chapterWords.map((word) => [word.id, word.word, word.cfi])),
        chapterEndColor.muted,
        chapterEndColor.rule,
        t,
      ])) continue;
      cleanupChapterEndHint(doc);
      const lookupCount = chapterWords.length;
      if (!shouldShowChapterEndHint(settings.chapterEndReviewHint, lookupCount)) continue;
      // Same cap the review board's pile cards use, and the same helper —
      // so the two views of "words looked up in this chapter" never drift
      // to different limits.
      const { visible, overflow } = capPileChips(chapterWords);
      const locale = doc.documentElement.lang || undefined;
      installChapterEndHint({
        doc,
        lookupCount,
        words: visible.map((word) => ({ id: word.id, word: word.word })),
        overflowLabel: overflow > 0 ? t("reviewBoard.pile.moreChips", { count: overflow }) : null,
        text: {
          line: t("reader.chapterEndHint.line", { count: lookupCount }),
          expand: t("reader.chapterEndHint.expand"),
          collapse: t("reader.chapterEndHint.collapse"),
          reason: t("reader.chapterEndHint.reason"),
          openInReview: t("reader.chapterEndHint.openInReview"),
          dismiss: t("reader.chapterEndHint.dismiss"),
        },
        color: chapterEndColor,
        onReview: () => hintCallbacksRef.current.reviewChapterEndHint(),
        onDismiss: () => hintCallbacksRef.current.dismissChapterEndHint(),
        // A chip's own on-screen position anchors the card, not the word's
        // live occurrence in the text — that occurrence can be off-screen or
        // on a page the paginator hasn't turned to yet, which would place the
        // popup somewhere the reader cannot see it. The occurrence Range is
        // still what supplies `context`: it is the actual sentence the word
        // came from, which the chip's own text is not.
        onWordClick: (id, chipElement) => {
          const word = visible.find((entry) => entry.id === id);
          if (!word?.cfi) return;
          // Resolved on the click, not at install: a Range kept for every
          // chip of every chapter would be updated by every DOM change.
          let range: Range | null;
          try {
            range = resolveLocation(word.cfi)?.anchor(doc) ?? null;
          } catch {
            range = null;
          }
          if (!range) return;
          const text = word.word;
          const anchorRange = doc.createRange();
          anchorRange.selectNode(chipElement);
          const interaction: ReaderInteraction = {
            trigger: "word-quick-lookup",
            kind: classifySelection(text, locale),
            text,
            normalizedText: normalizeInteractionText(text),
            context: contextForRange(range, text),
            location: word.cfi ?? "",
            anchorRect: viewportRectForRange(anchorRange),
            source: "foliate",
            format: hintCallbacksRef.current.bookFormat === "pdf" ? "pdf" : "epub",
            locale,
          };
          hintCallbacksRef.current.openLearningCard(interaction);
        },
        // Expanding grows `doc.body`, which in paginated mode can push these
        // chips onto the next column — Foliate's own ResizeObserver (see
        // `View`'s `#observer` in paginator.js, watching `doc.body`) already
        // re-columnizes for that, no new reflow mechanism needed. What it
        // does not do on its own is bring the now-relocated line back into
        // view, so once that relayout has landed, scroll the row's own anchor
        // back into frame — same `scrollToAnchor` call the renderer already
        // exposes for jump-to-CFI navigation elsewhere in this file.
        // `ResizeObserver` notifications land after a frame's own
        // `requestAnimationFrame` callbacks, so the relayout is only
        // guaranteed visible by the *second* animation frame, not the first.
        onExpandChange: (expanded, root) => {
          if (!expanded) return;
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              const currentView = viewRef.current;
              if (!currentView?.renderer?.scrollToAnchor) return;
              try {
                const anchor = doc.createRange();
                anchor.selectNode(root);
                currentView.renderer.scrollToAnchor(anchor).catch(() => {});
              } catch {
                // The document could have unmounted between the click and this
                // deferred frame; nothing left worth scrolling to.
              }
            });
          });
        },
      });
    }
    // Another pass, same discipline as the one above: §2.2's fallback line
    // (docs/impls/reading-flow-decisions-2026-08-06.md) only ever belongs on
    // the book's very last loaded section — `installBookFinishedHint` places
    // it at the end of whatever document it's given, so landing it on the
    // wrong section would put a "finished?" line mid-book. It carries no
    // per-page count of its own: whether the book *should* have finished by
    // now was already decided every time progress was last written (see
    // `do_update_reading_progress`'s auto-finish gate) — this only decides
    // where the resulting line, if any, is allowed to render.
    const lastSectionIndex = (view.book?.sections?.length ?? 0) - 1;
    for (const { doc, index } of contents as Array<{ doc?: Document; index?: number }>) {
      if (!doc || typeof index !== "number") continue;
      const shows = !isFinished && settings.bookFinishedHint && lastSectionIndex >= 0 && index === lastSectionIndex;
      if (unchanged(bookFinishedInputsRef.current, doc, [shows, chapterEndColor.muted, chapterEndColor.rule, t])) continue;
      cleanupBookFinishedHint(doc);
      if (!shows) continue;
      installBookFinishedHint({
        doc,
        text: {
          line: t("reader.bookFinishedHint.line"),
          action: t("reader.bookFinishedHint.action"),
          dismiss: t("reader.bookFinishedHint.dismiss"),
        },
        color: chapterEndColor,
        onMarkFinished: () => hintCallbacksRef.current.onMarkBookFinished(),
        onDismiss: () => hintCallbacksRef.current.dismissBookFinishedHint(),
      });
    }
    // The word glosses go in last: they measure the page between their
    // writes, so every other write to these documents is already done
    // and the browser lays the chapter out for them once.
    for (const { doc, index } of contents as Array<{ doc?: Document; index?: number }>) {
      if (!doc || typeof index !== "number") continue;
      const active = supportsWordMarkers && supportsReflowSettings;
      if (active) {
        if (preglossEnabled) requestPreglossRef.current?.(index);
        if (sentenceGlossEnabled) requestSentenceGlossRef.current?.(index);
        if (weaveEnabled) requestWeaveRef.current?.(index);
      }
      const preglossItems = preglossEnabled ? preglossRef.current.get(index) : undefined;
      const layerSettings = readerSettingsRef.current;
      const vocabInput = JSON.stringify(passiveVocab.enabled ? vocabIn(index) : []);
      const previousVocabInput = passiveVocabInputsRef.current.get(doc);
      passiveVocabInputsRef.current.set(doc, vocabInput);
      const layoutUnchanged = unchanged(passiveInputsRef.current, doc, [
        active,
        JSON.stringify(passiveVocab),
        preglossEnabled,
        sentenceGlossEnabled,
        weaveEnabled,
        weavePercent,
        preglossItems,
        // Pregloss leaves a word that is in the vocabulary book to the saved-word gloss.
        preglossItems?.length ? vocab.map((word) => word.word).join("\n") : "",
        sentenceGlossEnabled ? sentenceGlossRef.current.get(index) : undefined,
        weaveEnabled ? weaveRef.current.get(index) : undefined,
        screenSize,
        alongBlockAxis,
        layerSettings.lineSpacing,
        isNarrowPassiveVocabViewport(window.innerWidth),
        renderer?.getAttribute?.("max-column-count"),
      ]);
      if (layoutUnchanged && previousVocabInput === vocabInput) continue;
      // Every path below may add or remove glosses, which moves lines.
      overlayStaleRef.current = true;
      const resolveRange = (cfi: string, word?: string) => wordRangeIn(doc, index, cfi, word);
      // Which screen each saved word falls on, as the last whole install
      // measured it with no gloss on the page. Kept until the layout inputs
      // above move, which sends the document down the whole install again.
      const screens = passiveScreensRef.current.get(doc);
      if (layoutUnchanged && screens && active && passiveVocab.enabled && !aiAidsIn(index)) {
        // Only the saved words changed: place the words not seen before —
        // every one of them measured before anything is written — choose
        // again, and move only the glosses whose choice changed.
        const placed = vocab.flatMap((word) => {
          if (!word.cfi || sectionIndexOf(word.cfi) !== index) return [];
          const key = `${word.cfi}\0${word.word}`;
          // Normally measured already, before this paint's first write
          // (`measureNewPassiveWords`); a call outside a paint measures here.
          if (!screens.has(key)) {
            const range = resolveRange(word.cfi, word.word);
            screens.set(key, range ? screenOfRange(range, screenSize, alongBlockAxis) : null);
          }
          const screen = screens.get(key);
          return screen === null || screen === undefined ? [] : [{ ...word, cfi: word.cfi, screen }];
        });
        const stages = selectPassiveVocab(placed, passiveVocab.limit);
        const annotations = placed.flatMap((word) => {
          const stage = stages.get(word.cfi);
          if (!stage) return [];
          const label = passiveVocabLabel(word.definition);
          return label ? [{ cfi: word.cfi, word: word.word, label, stage }] : [];
        });
        if (updatePassiveVocabAnnotations({
          doc,
          annotations,
          resolveRange,
          style: passiveVocab.style,
          narrowViewport: isNarrowPassiveVocabViewport(window.innerWidth),
          spread: Number(renderer?.getAttribute?.("max-column-count")) > 1,
        })) continue;
      }
      passiveScreensRef.current.delete(doc);
      cleanupPassiveVocabAnnotations(doc);
      cleanupSentenceGlosses(doc);
      if (!active) continue;
      // Sentence lines go in first: they add no text, so every offset and
      // range found below is the same with or without them.
      const sentences: PlacedSentence[] = sentenceGlossEnabled
        ? installSentenceGlosses(doc, sentenceGlossRef.current.get(index) ?? [])
        : [];
      if (!passiveVocab.enabled && !preglossEnabled) {
        installWeaveIn(doc, index);
        continue;
      }
      // A measuring pass first, deliberately separate from the install below:
      // installing extracts and re-inserts DOM, and measuring against a
      // document that is being rewritten underneath would read positions that
      // the next insertion invalidates. Costs a second CFI resolution per
      // word; the chapter-end pass further down already pays the same price.
      const measured = new Map<string, number | null>();
      const placed = (passiveVocab.enabled ? vocab : []).flatMap((word) => {
        if (!word.cfi) return [];
        const range = resolveRange(word.cfi, word.word);
        if (!range) {
          measured.set(`${word.cfi}\0${word.word}`, null);
          return [];
        }
        const screen = screenOfRange(range, screenSize, alongBlockAxis);
        measured.set(`${word.cfi}\0${word.word}`, screen);
        return [{ ...word, cfi: word.cfi, screen }];
      });
      if (!aiAidsIn(index)) passiveScreensRef.current.set(doc, measured);
      // Which of the three stages each saved word is in: the gloss itself, a
      // bare marker, or nothing at all. Mastery decides the stage; the limit
      // caps glosses per screen, which is why it is applied here — over the
      // words that resolve into *this* document, each tagged with the screen
      // it falls on — rather than once over the whole book's vocabulary.
      const stages = selectPassiveVocab(placed, passiveVocab.limit);
      const annotations = placed.flatMap((word) => {
        const stage = stages.get(word.cfi);
        if (!stage) return [];
        const label = passiveVocabLabel(word.definition);
        return label ? [{ cfi: word.cfi, word: word.word, label, stage }] : [];
      });
      // Pregloss: candidates are found by their quoted text, not a CFI, and
      // are capped per screen on their own budget. A word that is in the
      // vocabulary book is left to the saved-word gloss above.
      // A sentence that has its translation above it gets no word glosses.
      const pregloss = preglossEnabled ? (preglossRef.current.get(index) ?? []) : [];
      const flatText = sentences.length > 0 ? sentenceGlossDocumentText(doc) : "";
      const preglossPlaced = pregloss.length === 0 ? [] : capPreglossPerScreen(
        placePregloss(doc, pregloss, vocab.map((word) => word.word)).flatMap((entry) => {
          if (sentences.length > 0) {
            const at = quoteOccurrences(flatText, entry.item.quote)[entry.ordinal];
            if (at !== undefined && insideSentence(sentences, at)) return [];
          }
          const range = preglossRange(doc, entry.item.quote, entry.ordinal);
          if (!range) return [];
          return [{ ...entry, screen: screenOfRange(range, screenSize, alongBlockAxis) }];
        }),
      );
      const preglossById = new Map(preglossPlaced.map((entry) => [
        `${PREGLOSS_ANNOTATION_PREFIX}${entry.ordinal}:${entry.item.quote}`,
        entry,
      ]));
      const preglossAnnotations: PassiveVocabDomAnnotation[] = [...preglossById].map(([cfi, entry]) => ({
        cfi,
        word: entry.item.quote,
        label: entry.item.gloss,
        stage: "definition",
        kind: entry.saved ? "saved" : "pregloss",
        data: JSON.stringify({
          lemma: entry.item.lemma,
          kind: entry.item.kind,
          level: entry.item.level,
          gloss: entry.item.gloss,
        }),
      }));
      const settings = readerSettingsRef.current;
      installPassiveVocabAnnotations({
        doc,
        annotations: [...annotations, ...preglossAnnotations],
        resolveRange: (cfi, word) => {
          const entry = preglossById.get(cfi);
          if (!entry) return resolveRange(cfi, word);
          const range = preglossRange(doc, entry.item.quote, entry.ordinal);
          // Never wrap inside a gloss that is already there.
          const container = range?.commonAncestorContainer;
          const element = container?.nodeType === 1 ? container as Element : container?.parentElement;
          return element?.closest("[data-passive-vocab-root]") ? null : range;
        },
        style: passiveVocab.style,
        narrowViewport: isNarrowPassiveVocabViewport(window.innerWidth),
        spread: Number(renderer?.getAttribute?.("max-column-count")) > 1,
        // Only when this section has pregloss to place: an empty one (no AI
        // service, nothing cached) leaves the lines as they are, and keeps the
        // install updatable in place on the next saved-word change.
        uniformLineHeight: pregloss.length > 0
          ? (isAutoLineSpacing(settings.lineSpacing) ? AUTO_LINE_SPACING_LATIN : Number(settings.lineSpacing))
          : undefined,
      });
      installWeaveIn(doc, index);
    }
  }, [
    aiAidsIn,
    anchorResolves,
    bookId,
    resolveLocation,
    isFinished,
    passiveVocab,
    preglossEnabled,
    readerSettingsRef,
    sectionIndexOf,
    sentenceGlossEnabled,
    supportsReflowSettings,
    supportsWordMarkers,
    t,
    viewRef,
    weaveEnabled,
    weavePercent,
    wordRangeIn,
  ]);

  // Every layer above wraps words by moving text nodes, which collapses an
  // overlay range that sat in a moved node. After the paint's last write,
  // re-resolve just those (`Overlayer#repair`, LANTERN).
  const repairOverlays = useCallback(() => {
    if (!overlayStaleRef.current) return;
    overlayStaleRef.current = false;
    for (const content of viewRef.current?.renderer?.getContents?.() ?? []) {
      (content as { overlayer?: { repair?: () => number } }).overlayer?.repair?.();
    }
  }, [viewRef]);

  // The gloss layers are the last writer of every paint and of a section's
  // first load, so the overlay is repaired here.
  const applyPassiveVocabAnnotations = useCallback((loaded?: { doc: Document; index: number }, options?: { force?: boolean }) => {
    installPassiveVocabLayers(loaded, options);
    repairOverlays();
  }, [installPassiveVocabLayers, repairOverlays]);

  useEffect(() => {
    applyPassiveVocabRef.current = () => applyPassiveVocabAnnotations();
  }, [applyPassiveVocabAnnotations]);

  // New book, or the switch turned off: forget what was fetched, so turning
  // it back on asks again (the backend answers from its cache).
  useEffect(() => {
    preglossRef.current = new Map();
    preglossRequestedRef.current = new Set();
    preglossGenerationRef.current += 1;
  }, [bookId, preglossEnabled]);

  /**
   * Fetch one section's pregloss: first whatever is already cached (instant,
   * no AI), then let the backend fill any chunk it has not seen yet and read
   * again. The next section is prepared in the background so turning the page
   * into it does not wait. Every failure is silent — the chapter simply reads
   * without pregloss, which is what it looked like before.
   */
  const requestPregloss = useCallback((index: number) => {
    if (!bookId || isTextBook || !preglossEnabled) return;
    if (preglossRequestedRef.current.has(index)) return;
    preglossRequestedRef.current.add(index);
    const generation = preglossGenerationRef.current;
    const store = (items: VisiblePregloss[]) => {
      if (generation !== preglossGenerationRef.current) return;
      const previous = preglossRef.current.get(index) ?? [];
      preglossRef.current.set(index, items);
      if (items.length > 0 || previous.length > 0) applyPassiveVocabRef.current?.();
    };
    const visible = () => invoke<VisiblePregloss[]>("pregloss_visible", { bookId, sectionIndex: index });
    void (async () => {
      const cached = await visible().catch(() => [] as VisiblePregloss[]);
      store(cached);
      try {
        await invoke("pregloss_section", { bookId, sectionIndex: index });
        store(await visible());
      } catch {
        return;
      }
      if (!preglossRequestedRef.current.has(index + 1)) {
        void invoke("pregloss_section", { bookId, sectionIndex: index + 1 }).catch(() => {});
      }
    })();
  }, [bookId, isTextBook, preglossEnabled]);
  useEffect(() => {
    requestPreglossRef.current = requestPregloss;
  }, [requestPregloss]);

  // The card's 这个我会 / 详细讲讲 change what the backend selects: forget
  // this book's sections and ask again (cache only, no AI on a known chunk).
  useEffect(() => {
    const onChanged = () => {
      preglossRef.current = new Map();
      preglossRequestedRef.current = new Set();
      preglossGenerationRef.current += 1;
      applyPassiveVocabRef.current?.();
    };
    window.addEventListener(PREGLOSS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PREGLOSS_CHANGED_EVENT, onChanged);
  }, []);

  useEffect(() => {
    sentenceGlossRef.current = new Map();
    sentenceGlossRequestedRef.current = new Set();
    sentenceGlossGenerationRef.current += 1;
  }, [bookId, sentenceGlossEnabled]);

  /** `requestPregloss`, for sentence translations. */
  const requestSentenceGloss = useCallback((index: number) => {
    if (!bookId || isTextBook || !sentenceGlossEnabled) return;
    if (sentenceGlossRequestedRef.current.has(index)) return;
    sentenceGlossRequestedRef.current.add(index);
    const generation = sentenceGlossGenerationRef.current;
    const store = (items: VisibleSentenceGloss[]) => {
      if (generation !== sentenceGlossGenerationRef.current) return;
      const previous = sentenceGlossRef.current.get(index) ?? [];
      sentenceGlossRef.current.set(index, items);
      if (items.length > 0 || previous.length > 0) applyPassiveVocabRef.current?.();
    };
    void (async () => {
      store(await invoke<VisibleSentenceGloss[]>("sentence_gloss_visible", { bookId, sectionIndex: index })
        .catch(() => [] as VisibleSentenceGloss[]));
      try {
        store(await invoke<VisibleSentenceGloss[]>("sentence_gloss_section", { bookId, sectionIndex: index }));
      } catch {
        return;
      }
      if (!sentenceGlossRequestedRef.current.has(index + 1)) {
        void invoke("sentence_gloss_section", { bookId, sectionIndex: index + 1 }).catch(() => {});
      }
    })();
  }, [bookId, isTextBook, sentenceGlossEnabled]);
  useEffect(() => {
    requestSentenceGlossRef.current = requestSentenceGloss;
  }, [requestSentenceGloss]);

  // 这句我懂 and a hand translation change what the backend selects.
  useEffect(() => {
    const onChanged = () => {
      sentenceGlossRef.current = new Map();
      sentenceGlossRequestedRef.current = new Set();
      sentenceGlossGenerationRef.current += 1;
      applyPassiveVocabRef.current?.();
    };
    window.addEventListener(SENTENCE_GLOSS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(SENTENCE_GLOSS_CHANGED_EVENT, onChanged);
  }, []);

  // Weave mirrors pregloss: a new book or the switch forgets everything.
  useEffect(() => {
    weaveRef.current = new Map();
    weaveRequestedRef.current = new Set();
    weaveClaimedRef.current = new Map();
    weaveGenerationRef.current += 1;
  }, [bookId, weaveEnabled]);
  const requestWeave = useCallback((index: number) => {
    if (!bookId || isTextBook || !weaveEnabled) return;
    if (weaveRequestedRef.current.has(index)) return;
    weaveRequestedRef.current.add(index);
    const generation = weaveGenerationRef.current;
    const store = (items: VisibleWeave[]) => {
      if (generation !== weaveGenerationRef.current) return;
      const previous = weaveRef.current.get(index) ?? [];
      weaveRef.current.set(index, items);
      if (JSON.stringify(items) !== JSON.stringify(previous)) applyPassiveVocabRef.current?.();
    };
    const visible = () => invoke<VisibleWeave[]>("weave_visible", { bookId, sectionIndex: index });
    void (async () => {
      store(await visible().catch(() => [] as VisibleWeave[]));
      try {
        await invoke("weave_section", { bookId, sectionIndex: index });
        store(await visible());
      } catch {
        return;
      }
      if (!weaveRequestedRef.current.has(index + 1)) {
        void invoke("weave_section", { bookId, sectionIndex: index + 1 }).catch(() => {});
      }
    })();
  }, [bookId, isTextBook, weaveEnabled]);
  useEffect(() => {
    requestWeaveRef.current = requestWeave;
  }, [requestWeave]);
  // The card's answers keep what is drawn and only read it again, so the
  // page does not flash back to Chinese while the new selection loads.
  useEffect(() => {
    const onChanged = () => {
      weaveRequestedRef.current = new Set();
      weaveGenerationRef.current += 1;
      applyPassiveVocabRef.current?.();
    };
    window.addEventListener(WEAVE_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(WEAVE_CHANGED_EVENT, onChanged);
  }, []);

  /**
   * The in-text word layer. A first paint of a document, `full`, or the
   * fallback switch paints the whole chapter; otherwise only words that came,
   * went, or (`redo`) had an exception move are touched.
   */
  const applyFoliateMarkerStyles = useCallback((options?: { full?: boolean; redo?: Iterable<string> }) => {
    const view = viewRef.current;
    if (!view || !supportsReflowSettings) return;
    const markerStyle = markerStyleRef.current;
    const automaticStyle = effectiveAutomaticMarkerStyle(markerStyle);
    const css = wordMarkerCss(
      markerStyle,
      automaticStyle,
      // The marker's own font is meant to be the reading font, so it has to
      // follow the Chinese half of the pair too — otherwise a marked Chinese
      // word renders in a different face from the sentence around it.
      getFontFamily(readerSettingsRef.current.font, readerSettingsRef.current.cjkFont),
    );
    // Most words have no exception, and computing a CFI for every match just
    // to look it up in an empty set was a large share of a repaint.
    const exceptions = wordMarkExceptionsRef.current;
    const wordsWithExceptions = new Set(Array.from(exceptions, (key) => key.slice(0, key.indexOf("\0"))));
    let changed = false;
    for (const { doc, index } of view.renderer?.getContents?.() ?? []) {
      if (!doc || typeof index !== "number") continue;
      installCustomFontFacesInDocument(doc);
      const outcome = syncWordMarks(
        doc,
        readerSettingsRef.current.showLookupMarkers ? wordMarkWordsRef.current : [],
        "lantern-word-marks",
        {
          css,
          full: options?.full || !incrementalRef.current,
          redo: options?.redo,
          includeRange: (word, range) => {
            if (!wordsWithExceptions.has(word)) return true;
            const location = view.getCFI(index, range());
            return !exceptions.has(`${word}\0${location}`);
          },
        },
      );
      if (outcome !== "none") {
        changed = true;
        overlayStaleRef.current = true;
      }
    }
    if (!changed) return;
    view.refreshSearchHighlights();
  }, [markerStyleRef, readerSettingsRef, supportsReflowSettings, viewRef]);

  const storeRef = useRef<MarkStore | null>(null);
  // An explicit refresh paints after its own read, with its own options; the
  // store's change callback stands down meanwhile so the read is not drawn twice.
  const explicitRefreshRef = useRef(0);

  /**
   * Draws what the store holds. The in-text word layer only needs its rule
   * words worked out again when rules, exceptions or the word-form scope moved.
   */
  const paintMarks = useCallback(async (data: MarkData, change: MarkChange, reapplyVisible = false) => {
    if (!viewRef.current) return;
    const redo = new Set<string>();
    if (supportsWordMarkers && (change.full || change.wordMarks)) {
      wordMarkWordsRef.current = await expandWordForms(
        data.rules.filter((rule) => rule.enabled).map((rule) => rule.normalized_word),
        markerStyleRef.current.wordMatchScope === "forms",
      );
      const before = wordMarkExceptionsRef.current;
      const after = new Set(data.exceptions
        .filter((exception) => exception.excluded)
        .map((exception) => `${exception.normalized_word}\0${exception.location}`));
      // A word whose exceptions moved keeps its place in the rule list, so the
      // word layer would not see it change; it is wrapped again instead.
      for (const key of [...before, ...after]) {
        if (before.has(key) !== after.has(key)) redo.add(key.slice(0, key.indexOf("\0")));
      }
      wordMarkExceptionsRef.current = after;
    }
    if (!supportsManualAnnotations) {
      // Without the overlay there is nothing else here to draw; the word layer
      // is all a change can reach.
      if (change.full || change.wordMarks) applyFoliateMarkerStyles({ full: reapplyVisible, redo });
      return;
    }
    const { highlights, vocab, lookupOccurrences, noteAnchors } = data;
    markerSnapshotRef.current = { highlights, vocab, lookupOccurrences, noteAnchors };
    // Every write to the documents first, the overlay last: the overlay
    // measures its rects as it adds them, and a measurement taken between two
    // writes makes the browser lay the whole chapter out once more.
    if (!reapplyVisible) measureNewPassiveWords(vocab);
    applyFoliateMarkerStyles({ full: reapplyVisible, redo });
    applyPassiveVocabAnnotations(undefined, { force: reapplyVisible });
    await applyAnnotations(reapplyVisible);
  }, [
    applyAnnotations,
    applyFoliateMarkerStyles,
    applyPassiveVocabAnnotations,
    markerStyleRef,
    measureNewPassiveWords,
    supportsManualAnnotations,
    supportsWordMarkers,
    viewRef,
  ]);
  const paintMarksRef = useRef(paintMarks);
  useEffect(() => {
    paintMarksRef.current = paintMarks;
  }, [paintMarks]);

  const [markStore, setMarkStore] = useState<MarkStore | null>(null);
  useEffect(() => {
    if (!bookId || isTextBook) {
      storeRef.current = null;
      setMarkStore(null);
      return;
    }
    const store = createMarkStore({
      bookId,
      supportsWordMarkers,
      invoke: (command, args) => invoke(command, args),
      loadNotes: (signal) => loadReaderNotes<NoteAnchorMark>(bookId, "selection", signal),
      onChange: (data, change) => {
        if (explicitRefreshRef.current > 0) return;
        paintMarksRef.current(data, change).catch(() => {});
      },
    });
    storeRef.current = store;
    setMarkStore(store);
    return () => {
      store.dispose();
      if (storeRef.current === store) storeRef.current = null;
    };
  }, [bookId, isTextBook, supportsWordMarkers]);
  // For the panels beside the book (`ReaderMarkStoreContext`).
  const markSource = useMemo<ReaderMarkSource | null>(
    () => (bookId && !isTextBook ? { bookId, store: markStore?.bookId === bookId ? markStore : null } : null),
    [bookId, isTextBook, markStore],
  );

  // The lists, read once however many places ask while a book opens (the
  // first section's word marks, the first paint); a write later reads again
  // through `refreshAnnotations` / the store's own notices.
  const ensureMarksLoaded = useCallback(async (): Promise<MarkData | null> => {
    const store = storeRef.current;
    if (!store) return null;
    explicitRefreshRef.current += 1;
    try {
      await store.ensureLoaded();
    } finally {
      explicitRefreshRef.current -= 1;
    }
    return store === storeRef.current ? store.data : null;
  }, []);

  // Reads every list again and draws. Callers that just wrote something use
  // this; `onlyIfChanged` (a focus) asks the revision stamp first and reads
  // only when it moved.
  const refreshAnnotations = useCallback(async (reapplyVisible = false, onlyIfChanged = false) => {
    if (isTextBook || !bookId || !viewRef.current) return;
    const store = storeRef.current;
    if (!store) return;
    if (onlyIfChanged && store.data) {
      await store.checkRevision();
      return;
    }
    explicitRefreshRef.current += 1;
    try {
      await store.load();
    } finally {
      explicitRefreshRef.current -= 1;
    }
    if (store !== storeRef.current || !store.data) return;
    await paintMarks(store.data, { full: true, words: [], highlights: true, notes: true, wordMarks: true }, reapplyVisible);
  }, [bookId, isTextBook, paintMarks, viewRef]);

  /** A change notification from this window or another one showing the book. */
  const notifyMarkChange = useCallback((
    kind: "word" | "highlights" | "notes",
    detail?: { bookId?: string | null; word?: string | null } | null,
  ) => {
    if (detail?.bookId && detail.bookId !== bookId) return;
    const store = storeRef.current;
    if (!store || !viewRef.current) return;
    if (kind === "highlights") void store.reloadHighlights().catch(() => {});
    else if (kind === "notes") void store.reloadNotes().catch(() => {});
    else if (typeof detail?.word === "string" && detail.word.trim()) store.word(detail.word);
    else void store.load().catch(() => {});
  }, [bookId, viewRef]);

  const flashNavigationTarget = useCallback(async (cfi: string): Promise<boolean> => {
    // Centralized here rather than at each caller: every AI/vocab/cross-window
    // jump that lands on a specific spot goes through this one function, so
    // pushing once here covers all of them (P1.3). The push happens only once
    // the jump is known to be feasible — recording a jump that never happened
    // would send "return" to a place the reader never left.
    if (isTextBook) {
      const navigateText = textReaderNavigateRef.current;
      if (!navigateText) return false;
      // Read "here" before moving; afterwards it is the destination.
      const from = currentCfiRef.current;
      const label = getCurrentLabel();
      if (!navigateText(cfi, true)) return false;
      pushJump(from, label);
      return true;
    }
    const view = viewRef.current;
    if (!view || !supportsCfiNavigation) return false;
    pushJump(currentCfiRef.current, getCurrentLabel());
    await view.goTo(cfi);
    await view.addAnnotation({ value: cfi, color: "#c27aff" }).catch(() => {});
    const token = Date.now() + Math.random();
    navigationFlashRef.current.set(cfi, token);
    window.setTimeout(async () => {
      if (navigationFlashRef.current.get(cfi) !== token || viewRef.current !== view) return;
      navigationFlashRef.current.delete(cfi);
      await view.deleteAnnotation({ value: cfi }).catch(() => {});
      const annotation = appliedAnnotationsRef.current.get(cfi);
      if (annotation) await view.addAnnotation({ value: cfi, ...annotation }).catch(() => {});
    }, 3000);
    return true;
  }, [currentCfiRef, getCurrentLabel, isTextBook, pushJump, supportsCfiNavigation, textReaderNavigateRef, viewRef]);

  /**
   * The sentence being read aloud. Temporary, but drawn with the same mechanism
   * as a saved highlight, so removing it has to put back whatever it covered —
   * the sequence `flashNavigationTarget` already performs, minus the timer,
   * because this one ends when the audio does.
   */
  const readingHighlightRef = useRef<string | null>(null);

  const clearReadingHighlight = useCallback(async () => {
    const cfi = readingHighlightRef.current;
    if (!cfi) return;
    // Cleared before awaiting anything, so a stop arriving mid-removal cannot
    // start a second removal of the same annotation.
    readingHighlightRef.current = null;
    const view = viewRef.current;
    if (!view) return;
    await view.deleteAnnotation({ value: cfi }).catch(() => {});
    const annotation = appliedAnnotationsRef.current.get(cfi);
    if (annotation) await view.addAnnotation({ value: cfi, ...annotation }).catch(() => {});
  }, [viewRef]);

  const showReadingHighlight = useCallback(async (cfi: string) => {
    if (readingHighlightRef.current === cfi) return;
    await clearReadingHighlight();
    const view = viewRef.current;
    if (!view || !supportsCfiNavigation) return;
    readingHighlightRef.current = cfi;
    await view.addAnnotation({ value: cfi, color: READING_HIGHLIGHT_COLOR }).catch(() => {});
  }, [clearReadingHighlight, supportsCfiNavigation, viewRef]);

  type ContinuousHighlight = { cfi: string; paused: boolean; progress: number | null };
  const continuousHighlightDesiredRef = useRef<ContinuousHighlight | null>(null);
  const continuousHighlightRenderedRef = useRef<ContinuousHighlight | null>(null);
  const continuousHighlightQueueRef = useRef<Promise<void>>(Promise.resolve());

  const updateContinuousReadingHighlight = useCallback((next: ContinuousHighlight | null) => {
    continuousHighlightDesiredRef.current = next;
    const sync = async () => {
      const target = continuousHighlightDesiredRef.current;
      const rendered = continuousHighlightRenderedRef.current;
      if (rendered?.cfi === target?.cfi
        && rendered?.paused === target?.paused
        && rendered?.progress === target?.progress) return;
      const view = viewRef.current;
      if (rendered && view) {
        await view.deleteAnnotation({ value: rendered.cfi }).catch(() => {});
        const annotation = appliedAnnotationsRef.current.get(rendered.cfi);
        if (annotation) await view.addAnnotation({ value: rendered.cfi, ...annotation }).catch(() => {});
      }
      continuousHighlightRenderedRef.current = null;
      if (!target || target !== continuousHighlightDesiredRef.current || !view || !supportsCfiNavigation) return;
      await view.addAnnotation({
        value: target.cfi,
        color: target.paused ? "#B4AEA6" : "#B99BE5",
        styleKind: "continuous",
        progress: target.progress,
      }).catch(() => {});
      continuousHighlightRenderedRef.current = target;
    };
    continuousHighlightQueueRef.current = continuousHighlightQueueRef.current.then(sync, sync);
    return continuousHighlightQueueRef.current;
  }, [supportsCfiNavigation, viewRef]);

  const showContinuousReadingHighlight = useCallback(
    (cfi: string, paused: boolean, progress: number | null) =>
      updateContinuousReadingHighlight({ cfi, paused, progress }),
    [updateContinuousReadingHighlight],
  );
  const clearContinuousReadingHighlight = useCallback(
    () => updateContinuousReadingHighlight(null),
    [updateContinuousReadingHighlight],
  );

  const resetAnnotationState = useCallback(() => {
    const view = viewRef.current;
    for (const { doc } of view?.renderer?.getContents?.() ?? []) {
      if (doc) {
        cleanupPassiveVocabAnnotations(doc);
        cleanupChapterEndHint(doc);
        cleanupBookFinishedHint(doc);
      }
    }
    autoMarkersRef.current.clear();
    appliedAnnotationsRef.current.clear();
    readingHighlightRef.current = null;
    continuousHighlightDesiredRef.current = null;
    continuousHighlightRenderedRef.current = null;
    navigationFlashRef.current.clear();
    markerSnapshotRef.current = null;
    wordMarkWordsRef.current = [];
    wordMarkExceptionsRef.current.clear();
  }, [viewRef]);

  useEffect(() => {
    const refreshFonts = async (event: Event) => {
      const records = (event as CustomEvent<CustomFontRecord[]>).detail ?? [];
      const available = new Set(records.map((font) => font.id));
      setReaderSettings((current) => {
        if (!current.font.startsWith("custom-") || available.has(current.font)) return current;
        const next = { ...current, font: "system" };
        readerSettingsRef.current = next;
        // Nothing is persisted here: `delete_custom_font` already resets the
        // book's `font` row to `system`, and writing the whole state would
        // re-freeze the typography fields that follow global settings.
        return next;
      });
      const storedMarkerStyle = await invoke<string | null>("get_setting", {
        key: MARKER_STYLE_SETTING_KEY,
      }).catch(() => null);
      const nextMarkerStyle = parseMarkerStyleConfig(storedMarkerStyle);
      markerStyleRef.current = nextMarkerStyle;
      markMatchingWordsRef.current = nextMarkerStyle.wordMatchScope !== "current";
      setMarkerStyle(nextMarkerStyle);
      const view = viewRef.current;
      if (!view) return;
      for (const { doc } of view.renderer?.getContents?.() ?? []) {
        if (doc) installCustomFontFacesInDocument(doc);
      }
      if (supportsReflowSettings && view.renderer) {
        const measure = getReaderMeasure(
          readerSettingsRef.current,
          view.renderer.clientWidth,
          view.renderer.clientHeight,
        );
        view.renderer.setStyles?.(getReaderCSS(readerSettingsRef.current, measure.fontSize));
      }
      applyFoliateMarkerStyles();
      // New faces moved every line.
      overlayStaleRef.current = true;
      repairOverlays();
    };
    window.addEventListener("custom-font-faces-loaded", refreshFonts);
    return () => window.removeEventListener("custom-font-faces-loaded", refreshFonts);
  }, [
    applyFoliateMarkerStyles,
    repairOverlays,
    markMatchingWordsRef,
    markerStyleRef,
    readerSettingsRef,
    setMarkerStyle,
    setReaderSettings,
    supportsReflowSettings,
    viewRef,
  ]);

  const markerVisibility = [
    readerSettings.showLookupMarkers,
    // Not visibility exactly, but it decides the same thing for a `gone`
    // occurrence: whether anything is drawn there at all.
    readerSettings.lookupMarkersNeverFade,
    readerSettings.showNewVocabMarkers,
    readerSettings.showLearningMarkers,
  ].join(":");
  const passiveVocabSignature = `${passiveVocab.enabled}:${passiveVocab.style}:${passiveVocab.limit}:${preglossEnabled}:${weaveEnabled}:${weavePercent}:${preglossEnabled || weaveEnabled ? readerSettings.lineSpacing : ""}:${sentenceGlossEnabled}`;
  // Theme is in here too, not just the toggle: the chapter-end line's colour is
  // baked into inline styles at install time (the iframe cannot see the host's
  // CSS variables), so a theme switch has to force a reinstall to repaint it,
  // the way `getReaderCSS` repaints everything else that reads the theme.
  const chapterEndHintSignature = `${readerSettings.chapterEndReviewHint}:${readerSettings.theme}:${readerSettings.customTheme.color}:${readerSettings.customTheme.opacity}`;
  // Theme is already covered by `chapterEndHintSignature` above (the two
  // hints share the same colour object) — this only needs to add the two
  // things that are specific to the book-finished line: whether the book
  // just became finished, and whether the reader dismissed the line itself.
  const bookFinishedHintSignature = `${isFinished}:${readerSettings.bookFinishedHint}`;
  // A settings change draws what the store already holds; only the first
  // paint of an open book has to read the lists.
  useEffect(() => {
    if (isTextBook || !bookId) return;
    ensureMarksLoaded().then((data) => {
      if (data && viewRef.current) {
        return paintMarks(data, { full: true, words: [], highlights: true, notes: true, wordMarks: true }, true);
      }
    }).catch(() => {});
  }, [
    bookId,
    ensureMarksLoaded,
    isTextBook,
    bookFinishedHintSignature,
    bookReady,
    chapterEndHintSignature,
    markerVisibility,
    markerStyle,
    paintMarks,
    passiveVocabSignature,
    viewRef,
  ]);

  // Rules changed shape without a rule changing: the word-form scope, or the
  // forms themselves. Only the words the in-text layer paints move.
  const repaintWordForms = useCallback(() => {
    const data = storeRef.current?.data;
    if (!data) return;
    paintMarksRef.current(data, { full: false, words: [], highlights: false, notes: false, wordMarks: true })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!bookId || isTextBook || !supportsWordMarkers) return;
    repaintWordForms();
    window.addEventListener("word-forms-changed", repaintWordForms);
    return () => window.removeEventListener("word-forms-changed", repaintWordForms);
  }, [bookId, isTextBook, markerStyle.wordMatchScope, repaintWordForms, supportsWordMarkers]);

  useEffect(() => {
    if (!bookId || isTextBook) return;
    const detailOf = (event: Event) => (event as CustomEvent<{ bookId?: string; word?: string } | undefined>).detail;
    const onWord = (event: Event) => notifyMarkChange("word", detailOf(event));
    const onHighlights = (event: Event) => notifyMarkChange("highlights", detailOf(event));
    const onNotes = (event: Event) => notifyMarkChange("notes", detailOf(event));
    const words = ["lookup-record-changed", "vocab-changed", "word-mark-changed", "lookup-mark-changed"];
    for (const name of words) window.addEventListener(name, onWord);
    window.addEventListener("highlight-changed", onHighlights);
    window.addEventListener("note-changed", onNotes);
    // Sync, MCP and other devices write without telling this page. Getting
    // focus back, or opening another chapter, asks whether anything moved.
    const checkRevision = () => { void storeRef.current?.checkRevision().catch(() => {}); };
    window.addEventListener("focus", checkRevision);
    const view = bookReady ? viewRef.current : null;
    view?.addEventListener("load", checkRevision);
    return () => {
      for (const name of words) window.removeEventListener(name, onWord);
      window.removeEventListener("highlight-changed", onHighlights);
      window.removeEventListener("note-changed", onNotes);
      window.removeEventListener("focus", checkRevision);
      view?.removeEventListener("load", checkRevision);
    };
  }, [bookId, bookReady, isTextBook, notifyMarkChange, viewRef]);

  return {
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
  };
}
