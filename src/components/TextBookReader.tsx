import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  getEffectivePageColumns,
  getFontFamily,
  getTextReaderMeasure,
  getThemeStyles,
} from "./reader-settings";
import {
  effectiveAutomaticMarkerStyle,
  markerFontFamily,
  markerStyleCss,
  type MarkerStyleConfig,
} from "./marker-style";
import {
  fadedLookupMarkStyle,
  lookupFadeLevel,
  FADED_LOOKUP_STRENGTH,
  type LookupFade,
} from "./lookup-fade";
import type { PageColumns, ReaderSettingsState } from "./ReaderSettings";
import { prefersReducedMotion } from "./page-turn-transition";
import type { Highlight } from "../hooks/useBookmarks";
import {
  classifySelection,
  contextForRange,
  expandRangeToWordBoundaries,
  isInteractiveReaderTarget,
  normalizeInteractionText,
  rangeFromSelectionSnapshotAtPoint,
  replaceDocumentSelection,
  selectedRange,
  serializableRect,
  snapshotSelectionRange,
  viewportRectForRange,
  wordRangeAtPoint,
  type ReaderInteraction,
  type ReaderSelectionSnapshot,
} from "./reader-interaction";
import { bindingFromKeyboardEvent } from "./reader-bindings";
import { expandWordForms } from "./word-forms";
import {
  parseTextLocation,
  textLocation,
  type TextBookBlock,
  type TextBookDocument,
} from "./text-book-location";
import { getTextBookParagraphStyle, isCjkText } from "./text-book-typography";
import { resolveLineSpacing } from "./reader-paragraph-settings";
import { classifyReaderTapInBox, type TapZone } from "../pages/reader/tap-zones";
import { isNarrowNow } from "../hooks/useIsNarrow";
import { isCoarsePointer } from "../hooks/useCoarsePointer";
import {
  PREGLOSS_CHANGED_EVENT,
  capPreglossPerScreen,
  placePreglossInBlocks,
  type BlockPregloss,
  type VisiblePregloss,
} from "./pregloss";
import {
  PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE,
  passiveVocabRubyCss,
  spreadGlosses,
  uniformGlossLineHeight,
} from "./passive-vocab";
import {
  SENTENCE_GLOSS_ATTRIBUTE,
  SENTENCE_GLOSS_CHANGED_EVENT,
  SENTENCE_GLOSS_TEXT_ATTRIBUTE,
  insideSentence,
  placeSentencesInBlocks,
  sentenceGlossCss,
  sentenceGlossPayload,
  sentenceRangeAfter,
  type BlockSentence,
  type SentenceGlossCardItem,
  type VisibleSentenceGloss,
} from "./sentence-gloss";
import {
  WEAVE_CHANGED_EVENT,
  WEAVE_DEFAULT_PERCENT,
  planWeaveInBlocks,
  weaveCss,
  weaveWrapperAttributes,
  withClaimedAnchors,
  type BlockWeave,
  type VisibleWeave,
  type WeaveAnchor,
} from "./weave";

interface TextBookReaderProps {
  bookId: string;
  initialLocation?: string | null;
  settings: ReaderSettingsState;
  onReady: (document: TextBookDocument) => void;
  onProgress: (
    progress: number,
    location: string,
    tocIndex: number,
    details?: TextBookProgressDetails,
  ) => void;
  onInteraction: (interaction: ReaderInteraction) => void;
  onError: (error: string) => void;
  // Returns whether the location actually resolved and was scrolled to. The
  // X-Ray card and citation jumps only dismiss themselves on a real success
  // (see docs/impls/reader-p3-xray.md), so this must not collapse to void.
  onRegisterNavigation: (navigate: (location: string, flash?: boolean) => boolean) => void;
  onRegisterPageNavigation?: (navigation: TextBookPageNavigation) => void;
  onHighlightClick: (highlight: Highlight, rect: DOMRect, fallbackText?: string) => void;
  doubleClickQuickLookup?: boolean;
  markerStyle: MarkerStyleConfig;
  onReaderBinding?: (trigger: string, interaction: ReaderInteraction | null) => boolean;
  /**
   * The phone's tap zones, wired to the same handler the foliate reader uses so
   * a text book pages, and raises the chrome, exactly the way an EPUB does.
   *
   * Refs rather than values: this component is memoized and re-renders cost a
   * full re-measure of the page, so the two pieces of state a tap reads must not
   * be props that change identity. They are only ever read inside a click.
   */
  onTapZone?: (zone: TapZone) => void;
  chromeOpenRef?: MutableRefObject<boolean>;
  oneHandModeRef?: MutableRefObject<boolean>;
  /** English-book pregloss (an auto-analysis job, default off). */
  preglossEnabled?: boolean;
  /** A tap on a pregloss gloss; `data` is the wrapper's `data-pregloss` JSON. */
  onPreglossTap?: (interaction: ReaderInteraction, data: string) => void;
  /** English-book sentence translations (an auto-analysis job, default off). */
  sentenceGlossEnabled?: boolean;
  /** A tap on a translation line; `data` is the line's `data-sentence-gloss` JSON. */
  onSentenceGlossTap?: (interaction: ReaderInteraction, data: string) => void;
  /** Chinese-book weave (an auto-analysis job, default off). */
  weaveEnabled?: boolean;
  /** Weave's ceiling, in percent of a section's words. */
  weavePercent?: number;
  /** A tap on a swapped word; `data` is the wrapper's `data-weave` JSON. */
  onWeaveTap?: (interaction: ReaderInteraction, data: string) => void;
}

/**
 * How much of a section one pregloss or sentence-translation request covers,
 * in characters. A text
 * book without headings is a single section, and asking for all of it would
 * send the whole book at once; a window is about three of the backend's
 * chunks, and the next one is prepared while the reader is in this one.
 */
const PREGLOSS_WINDOW_CHARS = 30_000;
// Comfortably more text than one screen holds, two columns of small type
// included: the parts that start within it are asked for together.
const PREGLOSS_SCREEN_CHARS = 8_000;

const NO_PREGLOSS: BlockPregloss[] = [];
const NO_SENTENCES: BlockSentence[] = [];

/** An auto-analysis job's two section commands and its changed event. */
interface SectionGlossJob {
  visible: string;
  section: string;
  changed: string;
}

const PREGLOSS_JOB: SectionGlossJob = {
  visible: "pregloss_visible",
  section: "pregloss_section",
  changed: PREGLOSS_CHANGED_EVENT,
};
const SENTENCE_GLOSS_JOB: SectionGlossJob = {
  visible: "sentence_gloss_visible",
  section: "sentence_gloss_section",
  changed: SENTENCE_GLOSS_CHANGED_EVENT,
};
const NO_WEAVE: BlockWeave[] = [];

function preglossKey(entry: BlockPregloss) {
  return `${entry.block}:${entry.start}:${entry.end}`;
}

/** What the tapped gloss's card shows, as the EPUB reader writes it. */
function preglossPayload(item: VisiblePregloss) {
  return JSON.stringify({ lemma: item.lemma, kind: item.kind, level: item.level, gloss: item.gloss });
}

export interface TextBookPageNavigation {
  prev: () => void;
  next: () => void;
}

export interface TextBookProgressDetails {
  chapterProgress: number;
  page?: {
    current: number;
    visibleEnd: number;
    total: number;
  };
}

interface WordMarkRule {
  normalized_word: string;
  enabled: boolean;
}

interface WordMarkException {
  normalized_word: string;
  location: string;
  excluded: boolean;
}

interface LookupOccurrenceMark {
  location: string;
  enabled: boolean;
  /** How much of the mark is left. `gone` still arrives here; it just isn't drawn. */
  fade: LookupFade;
}

/** A lookup occurrence that survived the fade check, and how faint to draw it. */
interface ResolvedLookupMark {
  location: string;
  faded: boolean;
}

function textOffsetInBlock(element: HTMLElement, node: Node, offset: number): number {
  if (node !== element && !element.contains(node)) return 0;
  const range = document.createRange();
  range.selectNodeContents(element);
  try {
    range.setEnd(node, offset);
    return range.toString().length;
  } catch {
    return 0;
  }
}

interface DomTextPosition {
  node: Node;
  offset: number;
}

function domPositionAtRenderedOffset(element: HTMLElement, renderedOffset: number): DomTextPosition {
  const targetOffset = Math.min(Math.max(0, renderedOffset), element.textContent?.length ?? 0);
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let remaining = targetOffset;
  let lastTextNode: Node | null = null;
  let current = walker.nextNode();
  while (current) {
    const length = current.textContent?.length ?? 0;
    if (remaining <= length) return { node: current, offset: remaining };
    remaining -= length;
    lastTextNode = current;
    current = walker.nextNode();
  }
  return lastTextNode
    ? { node: lastTextNode, offset: lastTextNode.textContent?.length ?? 0 }
    : { node: element, offset: 0 };
}

function usableRangeRect(range: Range, last = false): DOMRect | null {
  const rects = Array.from(range.getClientRects()).filter((rect) => (
    Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.height > 0
  ));
  return (last ? rects[rects.length - 1] : rects[0]) ?? null;
}

function rectAtRenderedOffset(element: HTMLElement, renderedOffset: number): DOMRect | null {
  const length = element.textContent?.length ?? 0;
  const offset = Math.min(Math.max(0, renderedOffset), length);
  const range = document.createRange();

  // Selecting the character at the offset gives a stable line box at soft-wrap
  // boundaries, where a collapsed range can resolve to the preceding line.
  for (let candidate = offset; candidate < Math.min(length, offset + 8); candidate += 1) {
    const start = domPositionAtRenderedOffset(element, candidate);
    const end = domPositionAtRenderedOffset(element, candidate + 1);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rect = usableRangeRect(range);
    if (rect) return rect;
  }

  for (let candidate = offset; candidate > Math.max(0, offset - 8); candidate -= 1) {
    const start = domPositionAtRenderedOffset(element, candidate - 1);
    const end = domPositionAtRenderedOffset(element, candidate);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rect = usableRangeRect(range, true);
    if (rect) return rect;
  }

  const position = domPositionAtRenderedOffset(element, offset);
  range.setStart(position.node, position.offset);
  range.collapse(true);
  return usableRangeRect(range);
}

function domPositionFromPoint(x: number, y: number): DomTextPosition | null {
  const caretDocument = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const caretPosition = caretDocument.caretPositionFromPoint?.(x, y);
  if (caretPosition) return { node: caretPosition.offsetNode, offset: caretPosition.offset };
  const caretRange = caretDocument.caretRangeFromPoint?.(x, y);
  return caretRange
    ? { node: caretRange.startContainer, offset: caretRange.startOffset }
    : null;
}

function renderedOffsetFromCaretPoint(element: HTMLElement, x: number, y: number): number | null {
  const position = domPositionFromPoint(x, y);
  if (position && (position.node === element || element.contains(position.node))) {
    return textOffsetInBlock(element, position.node, position.offset);
  }
  return null;
}

function renderedOffsetNearPoint(element: HTMLElement, x: number, y: number): number {
  const caretOffset = renderedOffsetFromCaretPoint(element, x, y);
  const length = element.textContent?.length ?? 0;
  if (caretOffset !== null) return Math.min(Math.max(0, caretOffset), length);
  if (length === 0) return 0;

  // Range geometry is the fallback for engines that do not expose a caret API.
  // Find the first rendered character whose line box reaches the sample height.
  let low = 0;
  let high = length - 1;
  let bestOffset = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const rect = rectAtRenderedOffset(element, middle);
    if (!rect) break;
    const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    if (distance < bestDistance || (distance === bestDistance && middle < bestOffset)) {
      bestOffset = middle;
      bestDistance = distance;
    }
    if (rect.bottom <= y) low = middle + 1;
    else high = middle - 1;
  }
  return bestOffset;
}

function scrollRenderedOffsetIntoView(
  container: HTMLElement,
  element: HTMLElement,
  renderedOffset: number,
  behavior: ScrollBehavior,
) {
  const targetRect = rectAtRenderedOffset(element, renderedOffset);
  if (!targetRect) {
    element.scrollIntoView({ behavior, block: "center" });
    return;
  }
  const containerRect = container.getBoundingClientRect();
  const targetTop = container.scrollTop + targetRect.top - containerRect.top;
  const centeredTop = targetTop - (container.clientHeight - targetRect.height) / 2;
  const maximumTop = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTo({
    top: Math.min(maximumTop, Math.max(0, centeredTop)),
    behavior,
  });
}

function blockFromNode(node: Node | null): HTMLElement | null {
  const element = node?.nodeType === Node.ELEMENT_NODE
    ? node as HTMLElement
    : node?.parentElement;
  return element?.closest<HTMLElement>("[data-text-source-start][data-text-source-end]") ?? null;
}

function blockRange(element: HTMLElement): { start: number; end: number } | null {
  const start = Number(element.dataset.textSourceStart);
  const end = Number(element.dataset.textSourceEnd);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  return { start, end };
}

function sourceOffsetToRenderedOffset(block: TextBookBlock, sourceOffset: number): number {
  let previousRenderedEnd = 0;
  for (const span of block.source_spans) {
    const sourceEnd = span.source_start + span.length;
    if (sourceOffset < span.source_start) return previousRenderedEnd;
    if (sourceOffset <= sourceEnd) {
      return span.rendered_start + Math.min(span.length, sourceOffset - span.source_start);
    }
    previousRenderedEnd = span.rendered_start + span.length;
  }
  return block.text.length;
}

function renderedOffsetToSourceOffset(
  block: TextBookBlock,
  renderedOffset: number,
  boundary: "start" | "end",
): number {
  for (let index = 0; index < block.source_spans.length; index += 1) {
    const span = block.source_spans[index];
    const renderedEnd = span.rendered_start + span.length;
    if (renderedOffset < span.rendered_start) return span.source_start;
    if (renderedOffset < renderedEnd) {
      return span.source_start + renderedOffset - span.rendered_start;
    }
    if (renderedOffset === renderedEnd) {
      const next = block.source_spans[index + 1];
      if (boundary === "start" && next?.rendered_start === renderedOffset) return next.source_start;
      return span.source_start + span.length;
    }
  }
  return block.source_end;
}

function formatError(error: unknown) {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

function renderHighlightedBlock(
  block: TextBookBlock,
  highlights: Highlight[],
  onHighlightClick: (highlight: Highlight, rect: DOMRect, fallbackText?: string) => void,
  markerStyle: MarkerStyleConfig,
  readerFontFamily: string,
  automaticWords: Set<string>,
  automaticExceptions: Set<string>,
  lookupOccurrenceMarks: ResolvedLookupMark[],
  preglossOnly: BlockPregloss[] = NO_PREGLOSS,
  hiddenPregloss: ReadonlySet<string> = new Set(),
  sentences: BlockSentence[] = NO_SENTENCES,
  weave: BlockWeave[] = NO_WEAVE,
): ReactNode[] {
  // Swapped words wrap their segments exactly as glosses do; the two never
  // overlap (one is English text, the other Chinese).
  const pregloss: Array<BlockPregloss | BlockWeave> = weave.length === 0 ? preglossOnly : [...preglossOnly, ...weave];
  const manualRanges = highlights
    .flatMap((highlight, priority) => {
      const location = parseTextLocation(highlight.cfi_range);
      if (!location || location.end <= block.source_start || location.start >= block.source_end) return [];
      const start = sourceOffsetToRenderedOffset(block, Math.max(location.start, block.source_start));
      const end = sourceOffsetToRenderedOffset(block, Math.min(location.end, block.source_end));
      return end > start ? [{ highlight, start, end, priority }] : [];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.priority - b.priority);

  const wholeBookAutomaticRanges = automaticWords.size === 0
    ? []
    : lexicalSegmentsForBlock(block).flatMap((segment) => {
        const word = normalizeInteractionText(segment.segment);
        if (!automaticWords.has(word)) return [];
        const end = segment.index + segment.segment.length;
        const location = textLocation(
          renderedOffsetToSourceOffset(block, segment.index, "start"),
          renderedOffsetToSourceOffset(block, end, "end"),
        );
        return automaticExceptions.has(`${word}\0${location}`)
          ? []
          : [{ start: segment.index, end, faded: false }];
      });
  const occurrenceAutomaticRanges = lookupOccurrenceMarks.flatMap((mark) => {
    const location = parseTextLocation(mark.location);
    if (!location || location.end <= block.source_start || location.start >= block.source_end) return [];
    const start = sourceOffsetToRenderedOffset(block, Math.max(location.start, block.source_start));
    const end = sourceOffsetToRenderedOffset(block, Math.min(location.end, block.source_end));
    return end > start ? [{ start, end, faded: mark.faded }] : [];
  });
  // Word-mark rules go first and the dedupe keeps the first of any pair, so a
  // span that is both a marked word and a faded occurrence stays full strength
  // — the rule says "always mark this word", and it outranks the fade.
  const automaticRanges = [
    ...wholeBookAutomaticRanges,
    ...occurrenceAutomaticRanges,
  ].filter((range, index, ranges) => (
    ranges.findIndex((candidate) => candidate.start === range.start && candidate.end === range.end) === index
  ));

  const ranges = [
    ...manualRanges.map((range) => ({ ...range, kind: "manual" as const })),
    ...automaticRanges.map((range, priority) => ({
      start: range.start,
      end: range.end,
      highlight: null,
      priority: manualRanges.length + priority,
      kind: (range.faded ? "automaticFaded" : "automatic") as "automatic" | "automaticFaded",
    })),
  ].sort((a, b) => a.start - b.start || a.end - b.end || a.priority - b.priority);

  if (ranges.length === 0 && pregloss.length === 0 && sentences.length === 0) return [block.text];

  // Split at every boundary instead of advancing a single cursor per stored
  // range. The old renderer skipped an entire later range when its start was
  // inside an earlier one, including the non-overlapping text after it.
  // A pregloss span adds its own two boundaries, so every segment is either
  // wholly inside one gloss or outside them all, and the gloss wraps whole
  // segments below. Placement never lets two glosses overlap. A translated
  // sentence splits too, and no segment runs across its start, where its
  // translation line goes.
  const boundaries = [...new Set([
    ...ranges.flatMap((range) => [range.start, range.end]),
    ...pregloss.flatMap((entry) => [entry.start, entry.end]),
    ...sentences.flatMap((entry) => [entry.start, entry.end]),
  ])]
    .sort((left, right) => left - right);
  const glossAt = (start: number, end: number) => (
    pregloss.findIndex((entry) => entry.start < end && entry.end > start)
  );
  const segments: Array<{
    start: number;
    end: number;
    highlight: Highlight | null;
    kind: "manual" | "automatic" | "automaticFaded" | null;
    gloss?: number;
  }> = [];
  let previous = 0;
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const start = boundaries[index];
    const end = boundaries[index + 1];
    if (start > previous) segments.push({ start: previous, end: start, highlight: null, kind: null });
    const active = ranges
      .filter((range) => range.start < end && range.end > start)
      .sort((left, right) => left.priority - right.priority)[0];
    segments.push({ start, end, highlight: active?.highlight ?? null, kind: active?.kind ?? null });
    previous = end;
  }
  if (previous < block.text.length) {
    segments.push({ start: previous, end: block.text.length, highlight: null, kind: null });
  }

  const coalesced = segments.reduce<typeof segments>((result, segment) => {
    if (segment.end <= segment.start) return result;
    const gloss = glossAt(segment.start, segment.end);
    const last = result[result.length - 1];
    if (last?.end === segment.start
      && last.kind === segment.kind
      && last.highlight?.id === segment.highlight?.id
      && last.gloss === gloss
      && !sentences.some((entry) => entry.start === segment.start)) {
      last.end = segment.end;
    } else {
      result.push({ ...segment, gloss });
    }
    return result;
  }, []);

  const nodes: ReactNode[] = [];
  // While a gloss's segments are being rendered they collect here, and the
  // gloss wraps them once its last one is in.
  let glossChildren: ReactNode[] = [];
  const pushNode = (node: ReactNode, gloss: number | undefined, next: number | undefined) => {
    const entry = gloss === undefined || gloss < 0 ? undefined : pregloss[gloss];
    if (!entry) {
      nodes.push(node);
      return;
    }
    glossChildren.push(node);
    if (next === gloss) return;
    const children = glossChildren;
    glossChildren = [];
    if ("placement" in entry) {
      const { outer, inner } = weaveWrapperAttributes(entry.placement);
      nodes.push(
        <span key={`weave:${entry.block}:${entry.start}`} {...outer}>
          <span {...inner}>{children}</span>
        </span>,
      );
      return;
    }
    const key = preglossKey(entry);
    const payload = preglossPayload(entry.item);
    // Over the per-screen cap: kept as a measurable plain span (the cap is
    // worked out from where every candidate lands) and reads as a plain word.
    nodes.push(hiddenPregloss.has(key) ? (
      <span key={`pregloss:${key}`} data-pregloss-key={key}>{children}</span>
    ) : (
      // Same element and attributes the EPUB install writes, so the shared
      // ruby rules draw it and a tap finds `data-pregloss` the same way.
      <ruby
        key={`pregloss:${key}`}
        className="lantern-passive-vocab-ruby"
        data-passive-vocab-root=""
        data-passive-vocab-ruby-text={entry.item.gloss}
        data-passive-vocab-kind={entry.saved ? "saved" : "pregloss"}
        data-pregloss={payload}
        data-pregloss-key={key}
      >
        {children}
      </ruby>
    ));
  };
  for (let index = 0; index < coalesced.length; index += 1) {
    const segment = coalesced[index];
    const next = coalesced[index + 1]?.gloss;
    const sentence = sentences.find((entry) => entry.start === segment.start);
    if (sentence) {
      // Same empty line the EPUB install writes; never inside a gloss, as
      // no gloss straddles a translated sentence's start.
      nodes.push(
        <span
          key={`sentence:${sentence.start}`}
          lang="zh-Hans"
          {...{
            [SENTENCE_GLOSS_ATTRIBUTE]: sentenceGlossPayload(sentence.item),
            [SENTENCE_GLOSS_TEXT_ATTRIBUTE]: sentence.item.translation,
            [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
          }}
        />,
      );
    }
    if (segment.kind === "automatic" || segment.kind === "automaticFaded") {
      const faded = segment.kind === "automaticFaded";
      const configured = effectiveAutomaticMarkerStyle(markerStyle);
      // Same fade the foliate overlay applies, by a completely different route
      // — inline CSS here, SVG rects there — which is why the arithmetic lives
      // in `lookup-fade.ts` and neither renderer keeps its own copy.
      const automaticStyle = faded ? fadedLookupMarkStyle(configured) : configured;
      pushNode(
        <span
          key={`${segment.kind}:${segment.start}:${segment.end}`}
          style={markerStyleCss(
            automaticStyle,
            markerFontFamily(automaticStyle.font, readerFontFamily),
            faded ? FADED_LOOKUP_STRENGTH : 1,
          )}
        >
          {block.text.slice(segment.start, segment.end)}
        </span>,
        segment.gloss,
        next,
      );
      continue;
    }
    if (!segment.highlight) {
      pushNode(block.text.slice(segment.start, segment.end), segment.gloss, next);
      continue;
    }
    pushNode(
      <mark
        key={`${segment.highlight.id}:${segment.start}:${segment.end}`}
        className="cursor-pointer"
        style={{
          ...markerStyleCss(
            markerStyle.manual,
            markerFontFamily(markerStyle.manual.font, readerFontFamily),
          ),
        }}
        onClick={(event) => {
          event.stopPropagation();
          onHighlightClick(
            segment.highlight!,
            event.currentTarget.getBoundingClientRect(),
            event.currentTarget.textContent ?? undefined,
          );
        }}
      >
        {block.text.slice(segment.start, segment.end)}
      </mark>,
      segment.gloss,
      next,
    );
  }
  return nodes;
}

interface LexicalSegment {
  segment: string;
  index: number;
  isWordLike?: boolean;
}

const Segmenter = (Intl as typeof Intl & {
  Segmenter?: new (locale?: string, options?: { granularity: "word" }) => {
    segment(value: string): Iterable<LexicalSegment>;
  };
}).Segmenter;
const wordSegmenter = Segmenter ? new Segmenter(undefined, { granularity: "word" }) : null;
const lexicalSegmentCache = new WeakMap<TextBookBlock, LexicalSegment[]>();

function lexicalSegmentsForBlock(block: TextBookBlock) {
  const cached = lexicalSegmentCache.get(block);
  if (cached) return cached;
  const segments = wordSegmenter
    ? Array.from(wordSegmenter.segment(block.text))
      .filter((segment) => segment.isWordLike)
    : Array.from(block.text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu))
      .map((match) => ({ segment: match[0], index: match.index ?? 0 }));
  lexicalSegmentCache.set(block, segments);
  return segments;
}

/** One section's blocks, as pregloss and sentence placement take them. */
function sectionTextBlocks(document: TextBookDocument, blocks: TextBookBlock[], section: number) {
  return blocks
    .filter((block) => tocIndexAtOffset(document, block.source_start) === section)
    .map((block) => ({ start: block.source_start, text: block.text }));
}

function tocIndexAtOffset(document: TextBookDocument, sourceOffset: number) {
  let low = 0;
  let high = document.toc.length - 1;
  let current = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (document.toc[middle].source_offset <= sourceOffset) {
      current = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return current;
}

function chapterProgressAtOffset(
  document: TextBookDocument,
  tocIndex: number,
  sourceOffset: number,
  sourceEnd: number,
) {
  const chapterStart = document.toc[tocIndex]?.source_offset ?? 0;
  let chapterEnd = sourceEnd;
  for (let index = tocIndex + 1; index < document.toc.length; index += 1) {
    if (document.toc[index].source_offset > chapterStart) {
      chapterEnd = document.toc[index].source_offset;
      break;
    }
  }
  const fraction = (sourceOffset - chapterStart) / Math.max(1, chapterEnd - chapterStart);
  return Math.min(100, Math.max(0, Math.round(fraction * 100)));
}

interface RenderedBlockEntry {
  element: HTMLElement;
  block: TextBookBlock;
  top: number;
  bottom: number;
}

function blockIndexAtOffset(blocks: TextBookBlock[], sourceOffset: number) {
  let low = 0;
  let high = blocks.length - 1;
  let result = blocks.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (blocks[middle].source_end > sourceOffset) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return Math.max(0, result);
}

function visibleBlockIndex(entries: RenderedBlockEntry[], targetTop: number) {
  let low = 0;
  let high = entries.length - 1;
  let result = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].bottom > targetTop) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return result;
}

/**
 * One auto-analysis job's results for a text book, per section: pregloss
 * words and sentence translations share the backend's sections and windows.
 * A text book's "section" is a table-of-contents entry, exactly as the
 * backend's text extraction numbers them: the blocks before the second entry
 * are section 0, and a book with no contents is one section. The reader asks
 * for the window around where it is, through `requestAtRef`.
 */
function useSectionGlosses<T>(
  job: SectionGlossJob,
  enabled: boolean,
  bookId: string,
  document: TextBookDocument | null,
  documentBlocks: TextBookBlock[],
  initialLocationRef: MutableRefObject<string | null | undefined>,
  progressReadyRef: MutableRefObject<boolean>,
) {
  const [bySection, setBySection] = useState<ReadonlyMap<number, T[]>>(() => new Map());
  const requestedRef = useRef(new Set<string>());
  const prefetchedRef = useRef(new Set<string>());
  const signaturesRef = useRef(new Map<number, string>());
  const generationRef = useRef(0);
  const requestAtRef = useRef<((sourceOffset: number) => void) | null>(null);

  const sectionBounds = useCallback((section: number) => {
    const toc = document?.toc ?? [];
    const start = section === 0 ? 0 : (toc[section]?.source_offset ?? 0);
    const end = toc[section + 1]?.source_offset ?? Number.POSITIVE_INFINITY;
    return { start, end };
  }, [document]);

  const store = useCallback((generation: number, section: number, items: T[]) => {
    if (generation !== generationRef.current) return;
    const signature = JSON.stringify(items);
    if (signaturesRef.current.get(section) === signature) return;
    signaturesRef.current.set(section, signature);
    setBySection((current) => new Map(current).set(section, items));
  }, []);

  /**
   * Same order as the EPUB reader: whatever is cached first (instant, no AI),
   * then let the backend fill the chunks of this window it has not seen and
   * read again, then prepare the next window. Every failure is silent — the
   * page reads without glosses, as it did before.
   */
  const requestWindow = useCallback((section: number, sourceOffset: number) => {
    if (!document || !enabled) return;
    const generation = generationRef.current;
    const bounds = sectionBounds(section);
    const windowIndex = Math.max(0, Math.floor((sourceOffset - bounds.start) / PREGLOSS_WINDOW_CHARS));
    const range = (target: number, index: number) => {
      const from = sectionBounds(target).start + index * PREGLOSS_WINDOW_CHARS;
      return { bookId, sectionIndex: target, fromChar: from, toChar: from + PREGLOSS_WINDOW_CHARS };
    };
    const visible = (target: number) => invoke<T[]>(job.visible, { bookId, sectionIndex: target });
    const prefetchNext = () => {
      const nextStart = bounds.start + (windowIndex + 1) * PREGLOSS_WINDOW_CHARS;
      const lastEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
      const next = nextStart < Math.min(bounds.end, lastEnd)
        ? range(section, windowIndex + 1)
        : section + 1 < document.toc.length ? range(section + 1, 0) : null;
      if (!next) return;
      const key = `${next.sectionIndex}:${next.fromChar}`;
      if (requestedRef.current.has(key) || prefetchedRef.current.has(key)) return;
      prefetchedRef.current.add(key);
      // Show what the next part gets, too, so it is ready when it scrolls in.
      void (async () => {
        try {
          await invoke(job.section, next);
          store(generation, next.sectionIndex, await visible(next.sectionIndex));
        } catch {
          // Silent, like every other failure here.
        }
      })();
    };
    const current = range(section, windowIndex);
    const key = `${section}:${current.fromChar}`;
    if (requestedRef.current.has(key)) return;
    requestedRef.current.add(key);
    void (async () => {
      store(generation, section, await visible(section).catch(() => [] as T[]));
      try {
        await invoke(job.section, current);
        store(generation, section, await visible(section));
      } catch {
        return;
      }
      if (generation === generationRef.current) prefetchNext();
    })();
  }, [bookId, document, documentBlocks, enabled, job, sectionBounds, store]);

  // Every part that starts on this screen, not only the one at its top: a
  // title line or a short chapter leaves the next ones in view too.
  const requestAt = useCallback((sourceOffset: number) => {
    if (!document || !enabled) return;
    const first = tocIndexAtOffset(document, sourceOffset);
    const screenEnd = sourceOffset + PREGLOSS_SCREEN_CHARS;
    requestWindow(first, sourceOffset);
    for (let section = first + 1; section < document.toc.length; section += 1) {
      const { start } = sectionBounds(section);
      if (start >= screenEnd) break;
      requestWindow(section, start);
    }
  }, [document, enabled, sectionBounds, requestWindow]);

  useEffect(() => {
    requestAtRef.current = requestAt;
  }, [requestAt]);

  // New book, new document, or the switch flipped: forget what was fetched
  // and ask again for where the reader is (the backend answers from its
  // cache). The cards' feedback does the same, through the job's event.
  useEffect(() => {
    const reset = () => {
      generationRef.current += 1;
      requestedRef.current = new Set();
      prefetchedRef.current = new Set();
      signaturesRef.current = new Map();
      setBySection((current) => (current.size === 0 ? current : new Map()));
      const location = parseTextLocation(initialLocationRef.current);
      if (location && progressReadyRef.current) requestAtRef.current?.(location.start);
    };
    reset();
    window.addEventListener(job.changed, reset);
    return () => window.removeEventListener(job.changed, reset);
  }, [bookId, document, enabled, initialLocationRef, job, progressReadyRef]);

  return { bySection, requestAtRef };
}

function TextBookReader({
  bookId,
  initialLocation,
  settings,
  onReady,
  onProgress,
  onInteraction,
  onError,
  onRegisterNavigation,
  onRegisterPageNavigation,
  onHighlightClick,
  doubleClickQuickLookup = true,
  markerStyle,
  onReaderBinding,
  onTapZone,
  chromeOpenRef,
  oneHandModeRef,
  preglossEnabled = false,
  onPreglossTap,
  sentenceGlossEnabled = false,
  onSentenceGlossTap,
  weaveEnabled = false,
  weavePercent = WEAVE_DEFAULT_PERCENT,
  onWeaveTap,
}: TextBookReaderProps) {
  const [document, setDocument] = useState<TextBookDocument | null>(null);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [wordMarks, setWordMarks] = useState<WordMarkRule[]>([]);
  const [wordMarkExceptions, setWordMarkExceptions] = useState<WordMarkException[]>([]);
  const [lookupOccurrenceMarks, setLookupOccurrenceMarks] = useState<LookupOccurrenceMark[]>([]);
  const [wordFormWords, setWordFormWords] = useState<string[]>([]);
  const [preparationPending, setPreparationPending] = useState(false);
  const [hiddenPregloss, setHiddenPregloss] = useState<ReadonlySet<string>>(() => new Set());
  const [savedWords, setSavedWords] = useState<string[]>([]);
  const [weaveBySection, setWeaveBySection] = useState<ReadonlyMap<number, VisibleWeave[]>>(() => new Map());
  const weaveVisitedRef = useRef(new Set<string>());
  const weaveFilledRef = useRef(new Set<string>());
  const weaveClaimedRef = useRef(new Map<number, Map<string, number>>());
  const weaveGenerationRef = useRef(0);
  const requestWeaveAtRef = useRef<((sourceOffset: number) => void) | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const renderedBlocksRef = useRef<RenderedBlockEntry[]>([]);
  const renderedElementsByStartRef = useRef(new Map<number, HTMLElement>());
  const layoutFrameRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const paginationSettleTimerRef = useRef<number | null>(null);
  const initialLocationRef = useRef(initialLocation);
  const progressReadyRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const loadActiveRef = useRef(false);
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  const loadedGenerationRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const selectionMenuTimerRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const pointerCaptureTargetRef = useRef<HTMLElement | null>(null);
  const selectionNormalizationUntilRef = useRef(0);
  const forceClickSuppressedUntilRef = useRef(0);
  const doubleClickSelectionRef = useRef<ReaderSelectionSnapshot | null>(null);
  const [flashOffset, setFlashOffset] = useState<number | null>(null);
  const isPaginated = settings.readingMode === "paginated";
  const [effectivePageColumns, setEffectivePageColumns] = useState<PageColumns>(() => (
    isPaginated ? settings.pageColumns : 1
  ));
  const [containerWidth, setContainerWidth] = useState(0);
  const measureSettings = useMemo(() => ({
    margins: settings.margins,
    fontSize: settings.fontSize,
    narrowFontShrink: settings.narrowFontShrink,
  }), [settings.fontSize, settings.margins, settings.narrowFontShrink]);
  const pageTurnAnimation = settings.pageTurnAnimation;
  const documentBlocks = useMemo(
    () => document?.chunks.flatMap((chunk) => chunk.blocks) ?? [],
    [document],
  );
  const documentBlocksByStart = useMemo(
    () => new Map(documentBlocks.map((block) => [block.source_start, block])),
    [documentBlocks],
  );
  const firstDocumentBlockStart = documentBlocks[0]?.source_start;
  const readerFontFamily = getFontFamily(settings.font, settings.cjkFont);
  // The paragraph renderer below depends on exactly these three fields, but
  // `settings` is a fresh object on every reader-settings change and the
  // article is rendered unvirtualized. Depending on the whole object would
  // rebuild every paragraph element in the book on each frame of, say, a
  // line-spacing drag.
  const paragraphSettings = useMemo(() => ({
    textJustification: settings.textJustification,
    paragraphSpacing: settings.paragraphSpacing,
    firstLineIndent: settings.firstLineIndent,
  }), [settings.textJustification, settings.paragraphSpacing, settings.firstLineIndent]);
  const automaticWordSet = useMemo(
    () => new Set(settings.showLookupMarkers
      ? [
          ...wordMarks.map((rule) => normalizeInteractionText(rule.normalized_word)),
          ...(markerStyle.wordMatchScope === "forms" ? wordFormWords : []),
        ]
      : []),
    [markerStyle.wordMatchScope, settings.showLookupMarkers, wordFormWords, wordMarks],
  );
  const automaticExceptionSet = useMemo(
    () => new Set(wordMarkExceptions.map((exception) => `${exception.normalized_word}\0${exception.location}`)),
    [wordMarkExceptions],
  );
  const visibleLookupOccurrenceMarks = useMemo<ResolvedLookupMark[]>(
    () => settings.showLookupMarkers
      ? lookupOccurrenceMarks.flatMap((mark) => {
          if (!mark.enabled) return [];
          const level = lookupFadeLevel(mark.fade, settings.lookupMarkersNeverFade);
          return level ? [{ location: mark.location, faded: level === "faded" }] : [];
        })
      : [],
    [lookupOccurrenceMarks, settings.lookupMarkersNeverFade, settings.showLookupMarkers],
  );

  const { bySection: preglossBySection, requestAtRef: requestPreglossAtRef } = useSectionGlosses<VisiblePregloss>(
    PREGLOSS_JOB,
    preglossEnabled,
    bookId,
    document,
    documentBlocks,
    initialLocationRef,
    progressReadyRef,
  );
  const {
    bySection: sentenceGlossBySection,
    requestAtRef: requestSentenceGlossAtRef,
  } = useSectionGlosses<VisibleSentenceGloss>(
    SENTENCE_GLOSS_JOB,
    sentenceGlossEnabled,
    bookId,
    document,
    documentBlocks,
    initialLocationRef,
    progressReadyRef,
  );

  // The vocabulary book, so a pregloss word that is in it is drawn as one of
  // the reader's own ("查过的") — text books have no saved-word gloss of
  // their own for it to give way to.
  useEffect(() => {
    if (!preglossEnabled) return;
    let cancelled = false;
    const refresh = () => {
      invoke<Array<{ word: string }>>("list_vocab_words", { bookId })
        .then((words) => {
          if (!cancelled) setSavedWords(words.map((word) => word.word));
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener("vocab-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("vocab-changed", refresh);
    };
  }, [bookId, preglossEnabled]);

  const sentenceGlossByBlock = useMemo(() => {
    const byBlock = new Map<number, BlockSentence[]>();
    if (!sentenceGlossEnabled || !document) return byBlock;
    for (const [section, items] of sentenceGlossBySection) {
      if (items.length === 0) continue;
      for (const entry of placeSentencesInBlocks(sectionTextBlocks(document, documentBlocks, section), items)) {
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
    }
    return byBlock;
  }, [document, documentBlocks, sentenceGlossBySection, sentenceGlossEnabled]);
  const hasSentenceGloss = sentenceGlossByBlock.size > 0;

  const preglossByBlock = useMemo(() => {
    const byBlock = new Map<number, BlockPregloss[]>();
    if (!preglossEnabled || !document) return byBlock;
    for (const [section, items] of preglossBySection) {
      if (items.length === 0) continue;
      const blocks = sectionTextBlocks(document, documentBlocks, section);
      for (const entry of placePreglossInBlocks(blocks, items, savedWords)) {
        // A translated sentence gets no pregloss words on top; the reader's
        // own words keep theirs, unless one straddles where the line goes.
        const sentences = sentenceGlossByBlock.get(entry.block) ?? NO_SENTENCES;
        if (!entry.saved && insideSentence(sentences, entry.start)) continue;
        if (sentences.some((sentence) => entry.start < sentence.start && sentence.start < entry.end)) continue;
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
    }
    byBlock.forEach((list) => list.sort((left, right) => left.start - right.start));
    return byBlock;
  }, [document, documentBlocks, preglossBySection, preglossEnabled, savedWords, sentenceGlossByBlock]);
  const hasPregloss = preglossByBlock.size > 0;

  // Weave: the same windows as pregloss, kept to the essentials — the window
  // the reader enters (cache first, then the backend fills it), then the next.
  const weaveSectionBounds = useCallback((section: number) => {
    const toc = document?.toc ?? [];
    const start = section === 0 ? 0 : (toc[section]?.source_offset ?? 0);
    const end = toc[section + 1]?.source_offset ?? Number.POSITIVE_INFINITY;
    return { start, end };
  }, [document]);
  const requestWeaveAt = useCallback((sourceOffset: number) => {
    if (!document || !weaveEnabled) return;
    const generation = weaveGenerationRef.current;
    const section = tocIndexAtOffset(document, sourceOffset);
    const bounds = weaveSectionBounds(section);
    const windowIndex = Math.max(0, Math.floor((sourceOffset - bounds.start) / PREGLOSS_WINDOW_CHARS));
    const visitKey = `${section}:${windowIndex}`;
    if (weaveVisitedRef.current.has(visitKey)) return;
    weaveVisitedRef.current.add(visitKey);
    const lastEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
    const store = async (target: number) => {
      const fetched = await invoke<VisibleWeave[]>("weave_visible", { bookId, sectionIndex: target });
      if (generation !== weaveGenerationRef.current) return;
      const items = withClaimedAnchors(fetched, weaveClaimedRef.current.get(target) ?? new Map());
      setWeaveBySection((current) => (
        JSON.stringify(current.get(target) ?? []) === JSON.stringify(items) ? current : new Map(current).set(target, items)
      ));
    };
    const fill = async (target: number, index: number) => {
      await store(target).catch(() => {});
      const fromChar = weaveSectionBounds(target).start + index * PREGLOSS_WINDOW_CHARS;
      const key = `${target}:${fromChar}`;
      if (weaveFilledRef.current.has(key) || generation !== weaveGenerationRef.current) return;
      weaveFilledRef.current.add(key);
      await invoke("weave_section", { bookId, sectionIndex: target, fromChar, toChar: fromChar + PREGLOSS_WINDOW_CHARS });
      await store(target);
    };
    void (async () => {
      // Every failure is silent: the page simply reads as the book wrote it.
      try {
        await fill(section, windowIndex);
        const nextStart = bounds.start + (windowIndex + 1) * PREGLOSS_WINDOW_CHARS;
        if (nextStart < Math.min(bounds.end, lastEnd)) await fill(section, windowIndex + 1);
        else if (section + 1 < document.toc.length) await fill(section + 1, 0);
      } catch {
        // Nothing more to draw.
      }
    })();
  }, [bookId, document, documentBlocks, weaveSectionBounds, weaveEnabled]);

  useEffect(() => {
    requestWeaveAtRef.current = requestWeaveAt;
  }, [requestWeaveAt]);

  // New book, new document, or the switch flipped: start over. The card's
  // answers keep what is drawn and only read it again, so the page does not
  // flash back to Chinese while the new selection loads.
  useEffect(() => {
    const refetch = () => {
      weaveGenerationRef.current += 1;
      weaveVisitedRef.current = new Set();
      const location = parseTextLocation(initialLocationRef.current);
      if (location && progressReadyRef.current) requestWeaveAtRef.current?.(location.start);
    };
    weaveFilledRef.current = new Set();
    weaveClaimedRef.current = new Map();
    setWeaveBySection(new Map());
    refetch();
    window.addEventListener(WEAVE_CHANGED_EVENT, refetch);
    return () => window.removeEventListener(WEAVE_CHANGED_EVENT, refetch);
  }, [bookId, document, weaveEnabled]);

  const weavePlan = useMemo(() => {
    const byBlock = new Map<number, BlockWeave[]>();
    const anchors: Array<{ section: number; anchors: WeaveAnchor[] }> = [];
    if (!weaveEnabled || !document) return { byBlock, anchors };
    for (const [section, items] of weaveBySection) {
      if (items.length === 0) continue;
      const blocks = documentBlocks
        .filter((block) => tocIndexAtOffset(document, block.source_start) === section)
        .map((block) => ({ start: block.source_start, text: block.text }));
      const plan = planWeaveInBlocks(blocks, items, weavePercent);
      for (const entry of plan.placed) {
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
      if (plan.anchors.length > 0) anchors.push({ section, anchors: plan.anchors });
    }
    return { byBlock, anchors };
  }, [document, documentBlocks, weaveBySection, weaveEnabled, weavePercent]);
  const hasWeave = weavePlan.byBlock.size > 0;

  // Remember the hints placed for the first time, so they stay where they
  // are until the backend reports them (`store` keeps applying them), and
  // tell the backend.
  useEffect(() => {
    for (const { section, anchors } of weavePlan.anchors) {
      const claimed = weaveClaimedRef.current.get(section) ?? new Map<string, number>();
      const fresh = anchors.filter((anchor) => !claimed.has(anchor.quote));
      if (fresh.length === 0) continue;
      fresh.forEach((anchor) => claimed.set(anchor.quote, anchor.ordinal));
      weaveClaimedRef.current.set(section, claimed);
      void invoke("weave_claim_anchors", { bookId, sectionIndex: section, anchors: fresh }).catch(() => {});
      setWeaveBySection((current) => new Map(current).set(section, withClaimedAnchors(current.get(section) ?? [], claimed)));
    }
  }, [bookId, weavePlan]);

  const updateEffectivePageColumns = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const next = getEffectivePageColumns(
      { readingMode: settings.readingMode, pageColumns: settings.pageColumns },
      container.clientWidth,
      container.clientHeight,
    );
    setEffectivePageColumns((current) => current === next ? current : next);
    setContainerWidth((current) => current === container.clientWidth ? current : container.clientWidth);
  }, [settings.pageColumns, settings.readingMode]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    updateEffectivePageColumns();
    const observer = new ResizeObserver(updateEffectivePageColumns);
    observer.observe(container);
    return () => observer.disconnect();
  }, [updateEffectivePageColumns]);

  const refreshHighlights = useCallback(async () => {
    const generation = loadGenerationRef.current;
    const result = await invoke<Highlight[]>("list_highlights", { bookId });
    if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
    setHighlights(result.filter((highlight) => highlight.cfi_range.startsWith("textloc:")));
  }, [bookId]);

  const refreshWordMarks = useCallback(async () => {
    const generation = loadGenerationRef.current;
    const [rules, exceptions, occurrences] = await Promise.all([
      invoke<WordMarkRule[]>("list_word_marks", { bookId }),
      invoke<WordMarkException[]>("list_word_mark_exceptions", { bookId }),
      invoke<LookupOccurrenceMark[]>("list_lookup_occurrence_marks", { bookId }),
    ]);
    if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
    setWordMarks(rules.filter((rule) => rule.enabled));
    setWordFormWords(await expandWordForms(
      rules.filter((rule) => rule.enabled).map((rule) => rule.normalized_word),
      markerStyle.wordMatchScope === "forms",
    ));
    setWordMarkExceptions(exceptions.filter((exception) => exception.excluded));
    setLookupOccurrenceMarks(occurrences.filter((mark) => mark.enabled));
  }, [bookId, markerStyle.wordMatchScope]);

  const loadDocument = useCallback(() => {
    if (!loadActiveRef.current) return Promise.resolve();
    if (loadedGenerationRef.current === loadGenerationRef.current) return Promise.resolve();
    if (loadInFlightRef.current) return loadInFlightRef.current;
    const generation = loadGenerationRef.current;
    const request = (async () => {
      try {
        const result = await invoke<TextBookDocument>("get_text_book_document", { bookId });
        if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
        setPreparationPending(false);
        loadedGenerationRef.current = generation;
        progressReadyRef.current = false;
        setDocument(result);
        onReady(result);
        await Promise.allSettled([refreshHighlights(), refreshWordMarks()]);
      } catch (error) {
        if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
        const message = formatError(error);
        if (message.includes("TEXT_PREPARATION_PENDING")) setPreparationPending(true);
        else {
          setPreparationPending(false);
          onError(message);
        }
      }
    })().finally(() => {
      if (loadInFlightRef.current === request) loadInFlightRef.current = null;
    });
    loadInFlightRef.current = request;
    return request;
  }, [bookId, onError, onReady, refreshHighlights, refreshWordMarks]);

  useEffect(() => {
    initialLocationRef.current = initialLocation;
  }, [bookId, initialLocation]);

  useEffect(() => {
    loadGenerationRef.current += 1;
    loadActiveRef.current = true;
    loadInFlightRef.current = null;
    loadedGenerationRef.current = null;
    setDocument(null);
    setPreparationPending(false);
    progressReadyRef.current = false;
    loadDocument().catch(() => {});
    return () => {
      loadActiveRef.current = false;
      loadGenerationRef.current += 1;
      loadInFlightRef.current = null;
      loadedGenerationRef.current = null;
    };
  }, [bookId, loadDocument]);

  useEffect(() => {
    if (!preparationPending) return;
    const timer = window.setInterval(() => loadDocument().catch(() => {}), 750);
    return () => window.clearInterval(timer);
  }, [loadDocument, preparationPending]);

  useEffect(() => {
    const generation = loadGenerationRef.current;
    const unlisten = listen<{ book_id?: string; state?: string }>("book-preparation-changed", (event) => {
      if (event.payload.book_id !== bookId) return;
      if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
      if (event.payload.state === "ready") loadDocument().catch(() => {});
      if (event.payload.state === "failed") {
        setPreparationPending(false);
        onError("TEXT_PREPARATION_FAILED");
      }
    });
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ bookId?: string }>).detail;
      if (!detail?.bookId || detail.bookId === bookId) refreshHighlights().catch(() => {});
    };
    const refreshMarks = (event: Event) => {
      const detail = (event as CustomEvent<{ bookId?: string }>).detail;
      if (!detail?.bookId || detail.bookId === bookId) refreshWordMarks().catch(() => {});
    };
    window.addEventListener("highlight-changed", refresh);
    window.addEventListener("word-mark-changed", refreshMarks);
    window.addEventListener("lookup-mark-changed", refreshMarks);
    window.addEventListener("word-forms-changed", refreshMarks);
    return () => {
      unlisten.then((stop) => stop());
      window.removeEventListener("highlight-changed", refresh);
      window.removeEventListener("word-mark-changed", refreshMarks);
      window.removeEventListener("lookup-mark-changed", refreshMarks);
      window.removeEventListener("word-forms-changed", refreshMarks);
    };
  }, [bookId, loadDocument, onError, refreshHighlights, refreshWordMarks]);

  const updateRenderedBlockCache = useCallback(() => {
    const container = containerRef.current;
    const article = articleRef.current;
    if (!container || !article) return;

    if (isPaginated) {
      if (container.scrollTop !== 0) container.scrollTop = 0;
      // The live reader viewport is the hard upper bound. A fixed minimum here
      // would make narrow two-page layouts wider than their allocated slot.
      const measure = getTextReaderMeasure(
        measureSettings,
        container.clientWidth,
        effectivePageColumns,
      );
      const columnWidth = Math.max(1, measure.columnWidth);
      const columnGap = measure.padding * 2;
      const widthValue = `${columnWidth}px`;
      const gapValue = `${columnGap}px`;
      if (article.style.columnWidth !== widthValue) article.style.columnWidth = widthValue;
      if (article.style.columnGap !== gapValue) article.style.columnGap = gapValue;
    } else {
      if (container.scrollLeft !== 0) container.scrollLeft = 0;
      article.style.removeProperty("column-width");
      article.style.removeProperty("column-gap");
    }

    const elements = Array.from(article.querySelectorAll<HTMLElement>(
      "[data-text-source-start][data-text-source-end]",
    ));
    const byStart = new Map<number, HTMLElement>();
    const containerRect = container.getBoundingClientRect();
    const scrollTop = container.scrollTop;
    const entries = elements.flatMap((element) => {
      const start = Number(element.dataset.textSourceStart);
      const block = documentBlocksByStart.get(start);
      if (!block) return [];
      byStart.set(start, element);
      if (isPaginated) return [{ element, block, top: 0, bottom: 0 }];
      const rect = element.getBoundingClientRect();
      return [{
        element,
        block,
        top: rect.top - containerRect.top + scrollTop,
        bottom: rect.bottom - containerRect.top + scrollTop,
      }];
    });
    renderedElementsByStartRef.current = byStart;
    renderedBlocksRef.current = entries;
  }, [documentBlocksByStart, effectivePageColumns, isPaginated, measureSettings]);

  const scheduleRenderedBlockCacheUpdate = useCallback(() => {
    if (layoutFrameRef.current !== null) return;
    layoutFrameRef.current = requestAnimationFrame(() => {
      layoutFrameRef.current = null;
      updateRenderedBlockCache();
    });
  }, [updateRenderedBlockCache]);

  useEffect(() => {
    if (!document || !containerRef.current || !articleRef.current) return;
    scheduleRenderedBlockCacheUpdate();
    const observer = new ResizeObserver(scheduleRenderedBlockCacheUpdate);
    observer.observe(containerRef.current);
    observer.observe(articleRef.current);
    window.document.fonts?.addEventListener?.("loadingdone", scheduleRenderedBlockCacheUpdate);
    window.addEventListener("resize", scheduleRenderedBlockCacheUpdate);
    return () => {
      observer.disconnect();
      window.document.fonts?.removeEventListener?.("loadingdone", scheduleRenderedBlockCacheUpdate);
      window.removeEventListener("resize", scheduleRenderedBlockCacheUpdate);
      if (layoutFrameRef.current !== null) {
        cancelAnimationFrame(layoutFrameRef.current);
        layoutFrameRef.current = null;
      }
      renderedBlocksRef.current = [];
      renderedElementsByStartRef.current.clear();
    };
  }, [document, scheduleRenderedBlockCacheUpdate]);

  const paginationInfo = useCallback(() => {
    const container = containerRef.current;
    if (!container || !isPaginated) return undefined;
    const viewportWidth = Math.max(1, container.clientWidth);
    const pageSlotWidth = viewportWidth / effectivePageColumns;
    const total = Math.max(1, Math.ceil((container.scrollWidth - 1) / pageSlotWidth));
    const current = Math.min(total, Math.max(1, Math.round(container.scrollLeft / pageSlotWidth) + 1));
    return {
      current,
      visibleEnd: Math.min(total, current + effectivePageColumns - 1),
      total,
    };
  }, [effectivePageColumns, isPaginated]);

  const scrollToSpread = useCallback((spreadIndex: number, behavior?: ScrollBehavior) => {
    const container = containerRef.current;
    if (!container || !isPaginated) return;
    const viewportWidth = Math.max(1, container.clientWidth);
    const maximumIndex = Math.max(0, Math.ceil(container.scrollWidth / viewportWidth) - 1);
    const targetIndex = Math.min(maximumIndex, Math.max(0, spreadIndex));
    container.scrollTo({
      left: targetIndex * viewportWidth,
      behavior: behavior ?? (
        pageTurnAnimation === "slide" && !prefersReducedMotion()
          ? "smooth"
          : "auto"
      ),
    });
  }, [isPaginated, pageTurnAnimation]);

  const navigateByPage = useCallback((direction: -1 | 1) => {
    const container = containerRef.current;
    if (!container) return;
    if (isPaginated) {
      const currentSpread = Math.round(container.scrollLeft / Math.max(1, container.clientWidth));
      scrollToSpread(currentSpread + direction);
      return;
    }
    container.scrollBy({
      top: direction * Math.max(1, container.clientHeight - 64),
      behavior: pageTurnAnimation === "slide" && !prefersReducedMotion() ? "smooth" : "auto",
    });
  }, [isPaginated, pageTurnAnimation, scrollToSpread]);

  useEffect(() => {
    onRegisterPageNavigation?.({
      prev: () => navigateByPage(-1),
      next: () => navigateByPage(1),
    });
  }, [navigateByPage, onRegisterPageNavigation]);

  const navigateToLocation = useCallback((
    location: string,
    flash = false,
    behavior: ScrollBehavior = "smooth",
  ) => {
    if (!document || !containerRef.current) return null;
    const resolved = parseTextLocation(location);
    if (!resolved) return null;
    if (renderedElementsByStartRef.current.size === 0) updateRenderedBlockCache();
    const targetBlock = documentBlocks[blockIndexAtOffset(documentBlocks, resolved.start)];
    const target = targetBlock
      ? renderedElementsByStartRef.current.get(targetBlock.source_start)
      : undefined;
    if (!target) return null;
    const renderedOffset = targetBlock
      ? sourceOffsetToRenderedOffset(targetBlock, resolved.start)
      : 0;
    initialLocationRef.current = textLocation(resolved.start);
    const effectiveBehavior = behavior === "smooth" && prefersReducedMotion() ? "auto" : behavior;
    if (isPaginated) {
      const targetRect = rectAtRenderedOffset(target, renderedOffset) ?? target.getBoundingClientRect();
      const containerRect = containerRef.current.getBoundingClientRect();
      const viewportWidth = Math.max(1, containerRef.current.clientWidth);
      const pageSlotWidth = viewportWidth / effectivePageColumns;
      const targetLeft = containerRef.current.scrollLeft + targetRect.left - containerRect.left;
      const physicalPage = Math.max(0, Math.floor(targetLeft / Math.max(1, pageSlotWidth)));
      scrollToSpread(Math.floor(physicalPage / effectivePageColumns), effectiveBehavior);
    } else {
      scrollRenderedOffsetIntoView(containerRef.current, target, renderedOffset, effectiveBehavior);
    }
    if (flash) {
      setFlashOffset(resolved.start);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashOffset(null), 3000);
    }
    return resolved;
  }, [
    document,
    documentBlocks,
    effectivePageColumns,
    isPaginated,
    scrollToSpread,
    updateRenderedBlockCache,
  ]);

  useEffect(() => {
    const container = containerRef.current;
    if (!document || !container || !isPaginated) return;
    let reanchorTimer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (reanchorTimer !== null) window.clearTimeout(reanchorTimer);
      reanchorTimer = window.setTimeout(() => {
        reanchorTimer = null;
        const location = initialLocationRef.current;
        if (location) navigateToLocation(location, false, "auto");
      }, 180);
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (reanchorTimer !== null) window.clearTimeout(reanchorTimer);
    };
  }, [document, isPaginated, navigateToLocation]);

  useEffect(() => {
    // `navigateToLocation` already returns null for every failure (no document,
    // unresolvable location, block not rendered); narrow it to the boolean the
    // caller needs rather than discarding it.
    onRegisterNavigation((location, flash) => navigateToLocation(location, flash) !== null);
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, [navigateToLocation, onRegisterNavigation]);

  useEffect(() => {
    if (!document) return;
    let cancelled = false;
    let settleFrame = 0;
    const frame = requestAnimationFrame(() => {
      const location = initialLocationRef.current;
      const restored = location ? navigateToLocation(location, false, "auto") : null;
      // Scrolling can dispatch synchronously. Enable persistence only after
      // the restoration scroll and its first scroll event have completed.
      settleFrame = requestAnimationFrame(() => {
        if (cancelled) return;
        if (restored) {
          const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
          const sourceOffset = Math.min(Math.max(0, restored.start), sourceEnd);
          const normalizedLocation = textLocation(sourceOffset);
          initialLocationRef.current = normalizedLocation;
          requestPreglossAtRef.current?.(sourceOffset);
          requestSentenceGlossAtRef.current?.(sourceOffset);
          requestWeaveAtRef.current?.(sourceOffset);
          const progress = Math.round((sourceOffset / Math.max(1, sourceEnd)) * 100);
          const tocIndex = tocIndexAtOffset(document, sourceOffset);
          onProgress(
            Math.min(100, Math.max(0, progress)),
            normalizedLocation,
            tocIndex,
            {
              chapterProgress: chapterProgressAtOffset(document, tocIndex, sourceOffset, sourceEnd),
              page: paginationInfo(),
            },
          );
        }
        progressReadyRef.current = true;
        // A book opened at its start has no restore scroll to report from.
        if (!restored) {
          requestPreglossAtRef.current?.(0);
          requestSentenceGlossAtRef.current?.(0);
          requestWeaveAtRef.current?.(0);
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (settleFrame) cancelAnimationFrame(settleFrame);
    };
  }, [document, documentBlocks, navigateToLocation, onProgress, paginationInfo, requestPreglossAtRef, requestSentenceGlossAtRef]);

  const reportScrollProgress = useCallback(() => {
    const container = containerRef.current;
    if (!container || !document || !progressReadyRef.current) return;
    const containerRect = container.getBoundingClientRect();
    let sourceOffset: number | null = null;

    if (isPaginated) {
      const marginPercent = Math.min(30, Math.max(0, settings.margins));
      const pageSlotWidth = container.clientWidth / effectivePageColumns;
      const pageMargin = Math.max(12, pageSlotWidth * marginPercent / 100);
      const sampleX = Math.min(containerRect.right - 2, containerRect.left + pageMargin + 2);
      const contentTop = containerRect.top + 48;
      const sampleYs = [
        contentTop + 2,
        contentTop + 24,
        contentTop + 64,
        containerRect.top + container.clientHeight * 0.3,
        containerRect.top + container.clientHeight * 0.5,
      ].filter((value) => value < containerRect.bottom - 2);
      for (const sampleY of sampleYs) {
        const position = domPositionFromPoint(sampleX, sampleY);
        const element = position ? blockFromNode(position.node) : null;
        const range = element ? blockRange(element) : null;
        const block = range ? documentBlocksByStart.get(range.start) : null;
        if (!position || !element || !block) continue;
        const renderedOffset = textOffsetInBlock(element, position.node, position.offset);
        sourceOffset = renderedOffsetToSourceOffset(block, renderedOffset, "start");
        break;
      }
    } else {
      if (renderedBlocksRef.current.length === 0) updateRenderedBlockCache();
      const entries = renderedBlocksRef.current;
      const visible = entries[visibleBlockIndex(entries, container.scrollTop + 24)];
      if (visible) {
        const blockRect = visible.element.getBoundingClientRect();
        const sampleY = Math.min(
          Math.max(containerRect.top + 24, blockRect.top + 1),
          Math.min(containerRect.bottom - 1, blockRect.bottom - 1),
        );
        const sampleX = Math.min(
          Math.max(containerRect.left + 1, blockRect.left + 2),
          Math.min(containerRect.right - 1, blockRect.right - 2),
        );
        const renderedOffset = renderedOffsetNearPoint(visible.element, sampleX, sampleY);
        sourceOffset = renderedOffsetToSourceOffset(visible.block, renderedOffset, "start");
      }
    }

    const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
    const atEnd = isPaginated
      ? container.scrollLeft >= container.scrollWidth - container.clientWidth - 1
      : container.scrollTop >= container.scrollHeight - container.clientHeight - 1;
    if (sourceOffset === null) {
      const numerator = isPaginated ? container.scrollLeft : container.scrollTop;
      const denominator = isPaginated
        ? container.scrollWidth - container.clientWidth
        : container.scrollHeight - container.clientHeight;
      sourceOffset = Math.round((numerator / Math.max(1, denominator)) * sourceEnd);
    }
    sourceOffset = atEnd ? sourceEnd : Math.min(sourceEnd, Math.max(0, sourceOffset));
    const progress = atEnd
      ? 100
      : Math.round((sourceOffset / Math.max(1, sourceEnd)) * 100);
    const location = textLocation(sourceOffset);
    initialLocationRef.current = location;
    requestPreglossAtRef.current?.(sourceOffset);
    requestSentenceGlossAtRef.current?.(sourceOffset);
    requestWeaveAtRef.current?.(sourceOffset);
    const tocIndex = tocIndexAtOffset(document, sourceOffset);
    onProgress(
      Math.min(100, Math.max(0, progress)),
      location,
      tocIndex,
      {
        chapterProgress: chapterProgressAtOffset(document, tocIndex, sourceOffset, sourceEnd),
        page: paginationInfo(),
      },
    );
  }, [
    document,
    documentBlocks,
    documentBlocksByStart,
    effectivePageColumns,
    isPaginated,
    onProgress,
    paginationInfo,
    requestPreglossAtRef,
    requestSentenceGlossAtRef,
    settings.margins,
    updateRenderedBlockCache,
  ]);

  const scheduleScrollProgress = useCallback(() => {
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      reportScrollProgress();
    });
  }, [reportScrollProgress]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handleScroll = () => {
      scheduleScrollProgress();
      if (!isPaginated) return;
      if (paginationSettleTimerRef.current !== null) {
        window.clearTimeout(paginationSettleTimerRef.current);
      }
      paginationSettleTimerRef.current = window.setTimeout(() => {
        paginationSettleTimerRef.current = null;
        const spread = Math.round(container.scrollLeft / Math.max(1, container.clientWidth));
        scrollToSpread(spread);
      }, 140);
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
      if (paginationSettleTimerRef.current !== null) {
        window.clearTimeout(paginationSettleTimerRef.current);
        paginationSettleTimerRef.current = null;
      }
    };
  }, [isPaginated, scheduleScrollProgress, scrollToSpread]);

  const interactionFromRange = useCallback((
    range: Range,
    trigger: ReaderInteraction["trigger"],
  ): ReaderInteraction | null => {
      const text = range.toString().trim();
      const normalizedText = normalizeInteractionText(text);
      if (!text || !normalizedText) return null;
      const startBlock = blockFromNode(range.startContainer);
      const endBlock = blockFromNode(range.endContainer);
      if (!startBlock || !endBlock) return null;
      const startRange = blockRange(startBlock);
      const endRange = blockRange(endBlock);
      if (!startRange || !endRange) return null;
      const startBlockData = documentBlocks
        .find((block) => block.source_start === startRange.start && block.source_end === startRange.end);
      const endBlockData = startBlock === endBlock
        ? startBlockData
        : documentBlocks
          .find((block) => block.source_start === endRange.start && block.source_end === endRange.end);
      if (!startBlockData || !endBlockData) return null;
      const start = renderedOffsetToSourceOffset(
        startBlockData,
        textOffsetInBlock(startBlock, range.startContainer, range.startOffset),
        "start",
      );
      const end = renderedOffsetToSourceOffset(
        endBlockData,
        textOffsetInBlock(endBlock, range.endContainer, range.endOffset),
        "end",
      );
      const locale = window.document.documentElement.lang || undefined;
      return {
        trigger,
        kind: trigger === "word-menu"
          ? "word"
          : classifySelection(text, locale),
        text,
        normalizedText,
        context: contextForRange(range, startBlock.textContent || text),
        location: textLocation(start, end),
        anchorRect: viewportRectForRange(range),
        source: "text",
        format: "text",
        locale,
      };
  }, [documentBlocks]);

  const cancelSelectionMenu = useCallback(() => {
    if (selectionMenuTimerRef.current !== null) {
      window.clearTimeout(selectionMenuTimerRef.current);
      selectionMenuTimerRef.current = null;
    }
  }, []);

  const handleTextClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < forceClickSuppressedUntilRef.current) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (isInteractiveReaderTarget(event.target) || (event.target as Element | null)?.closest?.("mark")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    // A pregloss gloss opens its own small card instead of the word menu, on
    // every width — the same call the EPUB reader makes for the same tap.
    // The container holds pointer capture during a press, and Chromium (the
    // Windows webview) then aims the click at the container rather than at
    // the word, so look at what is under the pointer as well.
    const pointed = window.document.elementFromPoint(event.clientX, event.clientY);
    const tapped = (selector: string) => (event.target as Element | null)?.closest?.(selector)
      ?? (pointed && containerRef.current?.contains(pointed) ? pointed.closest(selector) : null);
    // A translation line opens its card the same way, with the sentence
    // under it as the interaction's text and place.
    const sentenceTarget = tapped(`[${SENTENCE_GLOSS_ATTRIBUTE}]`);
    const sentenceData = sentenceTarget?.getAttribute(SENTENCE_GLOSS_ATTRIBUTE);
    if (sentenceTarget && sentenceData && onSentenceGlossTap) {
      const { sentence } = JSON.parse(sentenceData) as SentenceGlossCardItem;
      const range = sentenceRangeAfter(sentenceTarget, sentence);
      const interaction = range ? interactionFromRange(range, "selection-menu") : null;
      if (interaction) {
        doubleClickSelectionRef.current = null;
        onSentenceGlossTap(
          { ...interaction, anchorRect: serializableRect(sentenceTarget.getBoundingClientRect()) },
          sentenceData,
        );
        return;
      }
    }
    const weaveTarget = tapped("[data-weave]");
    const weaveData = weaveTarget?.getAttribute("data-weave");
    if (weaveTarget && weaveData && onWeaveTap) {
      const range = window.document.createRange();
      range.selectNodeContents(weaveTarget);
      const interaction = interactionFromRange(range, "word-menu");
      if (interaction) {
        doubleClickSelectionRef.current = null;
        onWeaveTap(interaction, weaveData);
        return;
      }
    }
    const preglossTarget = tapped("[data-pregloss]");
    const preglossData = preglossTarget?.getAttribute("data-pregloss");
    if (preglossTarget && preglossData && onPreglossTap) {
      const range = window.document.createRange();
      range.selectNodeContents(preglossTarget);
      const interaction = interactionFromRange(range, "word-menu");
      if (interaction) {
        doubleClickSelectionRef.current = null;
        onPreglossTap(interaction, preglossData);
        return;
      }
    }
    // Below the breakpoint a tap that lands on a word opens it, and only a
    // tap that misses every word falls back to the three tap zones — the same
    // trade the foliate reader makes in `useReaderInteractions`, for the same
    // reason: the lookup is the primary reading gesture on a phone, and any
    // wait between finger and response reads as lag. Both answers fire
    // immediately; the accepted cost is that a page-turn tap aimed at the
    // text looks a word up instead, leaving paging the blank space, the
    // margins, and the swipe.
    //
    // Placed after everything that already claimed the click (a link, an
    // annotation, a live selection). Long press never reaches here.
    if (isNarrowNow() && onTapZone) {
      if (chromeOpenRef?.current) {
        // With the chrome up, every tap means "put it away", and it goes away
        // now: no second tap could change the answer, and a visible lag on a
        // dismiss reads as a control that did not register the press.
        onTapZone("menu");
        return;
      }
      const wordRange = wordRangeAtPoint(window.document, event.clientX, event.clientY);
      if (wordRange && containerRef.current?.contains(wordRange.startContainer)) {
        const wordInteraction = interactionFromRange(wordRange, "word-menu");
        if (wordInteraction?.normalizedText) {
          // No document selection is painted here, and the snapshot is dropped
          // with it — same call as the foliate reader makes on this path, for
          // the same reason: a real selection is what makes iOS draw its blue
          // handles, dragging one would not widen a card already built from
          // this range, and phrase selection belongs to the long press. See
          // `useReaderInteractions` for the full argument.
          doubleClickSelectionRef.current = null;
          onInteraction(wordInteraction);
          return;
        }
      }
      const box = containerRef.current?.getBoundingClientRect();
      const zone = classifyReaderTapInBox(
        event.clientX,
        box ?? { left: 0, width: 0 },
        oneHandModeRef?.current ?? false,
      );
      onTapZone(zone);
      return;
    }
    const selectionRange = rangeFromSelectionSnapshotAtPoint(
      doubleClickSelectionRef.current,
      event.clientX,
      event.clientY,
    );
    const range = selectionRange ?? wordRangeAtPoint(window.document, event.clientX, event.clientY);
    if (!range || !containerRef.current?.contains(range.startContainer)) {
      // A click on blank space is a dismissal, not a near-miss on a word.
      doubleClickSelectionRef.current = null;
      window.getSelection()?.removeAllRanges();
      return;
    }
    replaceDocumentSelection(window.document, range);
    doubleClickSelectionRef.current = snapshotSelectionRange(range);
    const interaction = interactionFromRange(
      range,
      selectionRange ? "selection-menu" : "word-menu",
    );
    if (!interaction?.normalizedText) return;
    // Immediate, not deferred behind the double-click grace — the tap is the
    // lookup gesture and the card must answer it; a double-click that follows
    // repaints the card mid-flight, the accepted cost of a first click that
    // never waits. Mirrors the foliate reader.
    onInteraction(interaction);
  }, [chromeOpenRef, interactionFromRange, onInteraction, onPreglossTap, onSentenceGlossTap, onWeaveTap, oneHandModeRef, onTapZone]);

  const handleTextDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    cancelSelectionMenu();
    // Below the breakpoint each of the two taps already got its own immediate
    // answer from the click handler — a third answer here would only reopen
    // the same card over itself.
    if (isNarrowNow()) return;
    if (event.button !== 0 || isInteractiveReaderTarget(event.target)) return;
    // Quick lookup always targets the word under the cursor; sentences and
    // phrases go through the selection menu. See useReaderInteractions.
    const range = wordRangeAtPoint(window.document, event.clientX, event.clientY);
    if (!range || !containerRef.current?.contains(range.startContainer)) return;
    const interaction = interactionFromRange(range, "word-quick-lookup");
    if (!interaction?.normalizedText) return;
    if (!doubleClickQuickLookup) {
      if (onReaderBinding?.("mouse:double", interaction)) event.preventDefault();
      return;
    }
    event.preventDefault();
    replaceDocumentSelection(window.document, range);
    doubleClickSelectionRef.current = snapshotSelectionRange(range);
    onInteraction(interaction);
  }, [cancelSelectionMenu, doubleClickQuickLookup, interactionFromRange, onInteraction, onReaderBinding]);

  useEffect(() => {
    if (!onReaderBinding) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.target as Element | null)?.closest?.("input,textarea,select,[contenteditable='true']")) return;
      const trigger = bindingFromKeyboardEvent(event);
      if (!trigger) return;
      const range = selectedRange(window.document);
      const interaction = range && containerRef.current?.contains(range.commonAncestorContainer)
        ? interactionFromRange(range, "selection-menu")
        : null;
      if (!onReaderBinding(trigger, interaction)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [interactionFromRange, onReaderBinding]);

  const scheduleSelectionMenu = useCallback((delay = 150, includeWord = false) => {
    cancelSelectionMenu();
    selectionMenuTimerRef.current = window.setTimeout(() => {
      selectionMenuTimerRef.current = null;
      const range = selectedRange(window.document);
      if (!range || !containerRef.current?.contains(range.commonAncestorContainer)) return;
      const interaction = interactionFromRange(range, "selection-menu");
      if (interaction && (includeWord || interaction.kind !== "word")) onInteraction(interaction);
    }, delay);
  }, [cancelSelectionMenu, interactionFromRange, onInteraction]);

  const handleTextContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    cancelSelectionMenu();
    const range = selectedRange(window.document);
    if (!range || !containerRef.current?.contains(range.commonAncestorContainer)) return;
    const interaction = interactionFromRange(range, "selection-menu");
    if (!interaction) return;
    event.preventDefault();
    onInteraction(interaction);
  }, [cancelSelectionMenu, interactionFromRange, onInteraction]);

  useEffect(() => {
    const handleSelectionChange = () => {
      if (
        activePointerIdRef.current === null
        && Date.now() >= selectionNormalizationUntilRef.current
      ) {
        const range = selectedRange(window.document);
        doubleClickSelectionRef.current = range
          && containerRef.current?.contains(range.commonAncestorContainer)
          ? snapshotSelectionRange(range)
          : null;
        // A touch long-press hands the gesture to the OS selection UI and never
        // reaches our pointer handlers — this `selectionchange` firing is the
        // only signal a single-word selection happened at all. On a mouse the
        // default still drops word-kind selections, because a plain click
        // already opens the learning card for a word and a lone left click
        // collapsing to a word range should not also pop the menu underneath it.
        scheduleSelectionMenu(150, isCoarsePointer());
      }
    };
    window.document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      window.document.removeEventListener("selectionchange", handleSelectionChange);
      cancelSelectionMenu();
    };
  }, [cancelSelectionMenu, scheduleSelectionMenu]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const preserveSystemForceClick = () => {
      forceClickSuppressedUntilRef.current = Date.now() + 600;
      cancelSelectionMenu();
    };
    container.addEventListener("webkitmouseforcedown", preserveSystemForceClick);
    return () => {
      container.removeEventListener("webkitmouseforcedown", preserveSystemForceClick);
    };
  }, [cancelSelectionMenu]);

  const finalizePointerSelection = useCallback((pointerId?: number, openMenu = true) => {
    const activePointerId = activePointerIdRef.current;
    if (activePointerId === null || (pointerId !== undefined && pointerId !== activePointerId)) return;
    activePointerIdRef.current = null;
    const captureTarget = pointerCaptureTargetRef.current;
    pointerCaptureTargetRef.current = null;
    try {
      if (captureTarget?.hasPointerCapture(activePointerId)) {
        captureTarget.releasePointerCapture(activePointerId);
      }
    } catch {
      // Pointer capture is best-effort and may already be released by WebKit.
    }
    if (!openMenu || Date.now() < forceClickSuppressedUntilRef.current) {
      cancelSelectionMenu();
      return;
    }
    const range = selectedRange(window.document);
    const expanded = range && containerRef.current?.contains(range.commonAncestorContainer)
      ? expandRangeToWordBoundaries(range, window.document.documentElement.lang || undefined)
      : null;
    if (expanded) {
      selectionNormalizationUntilRef.current = Date.now() + 80;
      replaceDocumentSelection(window.document, expanded);
      doubleClickSelectionRef.current = snapshotSelectionRange(expanded);
      scheduleSelectionMenu(30, true);
    } else cancelSelectionMenu();
  }, [cancelSelectionMenu, scheduleSelectionMenu]);

  const handleSelectionPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    activePointerIdRef.current = event.pointerId;
    pointerCaptureTargetRef.current = event.currentTarget;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Some WebKit reader surfaces reject capture; window listeners are the fallback.
    }
    cancelSelectionMenu();
  }, [cancelSelectionMenu]);

  const handleSelectionPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId);
  }, [finalizePointerSelection]);

  const handleSelectionPointerCancel = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId, false);
  }, [finalizePointerSelection]);

  const handleLostPointerCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId);
  }, [finalizePointerSelection]);

  useEffect(() => {
    const handlePointerUp = (event: PointerEvent) => finalizePointerSelection(event.pointerId);
    const handlePointerCancel = (event: PointerEvent) => finalizePointerSelection(event.pointerId, false);
    const handleWindowBlur = () => finalizePointerSelection(undefined, false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("blur", handleWindowBlur);
      activePointerIdRef.current = null;
      pointerCaptureTargetRef.current = null;
    };
  }, [finalizePointerSelection]);

  // Same measure rules as the EPUB reader: the column never runs wider than
  // MEASURE_EM_CAP ems, and on a viewport too narrow for a comfortable line the
  // rendered size shrinks. Render-time only — `settings` keeps the user's number.
  const measure = useMemo(
    () => getTextReaderMeasure(measureSettings, containerWidth, effectivePageColumns),
    [containerWidth, effectivePageColumns, measureSettings],
  );

  const typography = useMemo(() => ({
    // A background picture shows through from the reader shell behind this.
    backgroundColor: settings.background ? "transparent" : getThemeStyles(settings.theme, settings.customTheme).body,
    color: getThemeStyles(settings.theme, settings.customTheme).text,
    fontFamily: getFontFamily(settings.font, settings.cjkFont),
    fontSize: `${measure.fontSize}px`,
    // 容器上的行距按西文解析——标题、分隔线这些非正文块用它。正文段落在下面
    // 按自己那一段是中文还是西文各自覆盖，因为「自动」行距是按脚本分的。
    lineHeight: resolveLineSpacing(settings.lineSpacing, false),
    letterSpacing: settings.charSpacing === 0 ? undefined : `${settings.charSpacing * 0.01}em`,
    wordSpacing: settings.wordSpacing === 0 ? undefined : `${settings.wordSpacing * 0.01}em`,
  }), [measure.fontSize, settings]);

  const renderedDocument = useMemo(() => document?.chunks.map((chunk, chunkIndex) => {
    // Tracks whether a "paragraph" kind block has already been seen, so the
    // opening paragraph of the document can skip the first-line indent like a
    // chapter opener does in the EPUB reader -- a running flag kept across one
    // forward pass over `chunk.blocks`, not a re-scan per paragraph.
    //
    // Only the first chunk may claim that exception. Chunks are not chapters:
    // `chunk_text_blocks` splits purely on accumulated byte count against a
    // 24,000-character target, with no heading awareness at all. Letting every
    // chunk claim it would leave one mid-scene paragraph flush left roughly
    // every 24,000 characters. Real chapter openers are already covered by the
    // `previousBlock?.kind === "heading"` half of the condition below.
    let sawParagraph = chunkIndex > 0;
    return (
      <section key={chunkIndex}>
        {chunk.blocks.map((block, blockIndex, blocks) => {
          const isFlashing = flashOffset !== null
            && block.source_start <= flashOffset
            && block.source_end >= flashOffset;
          const className = `${isFlashing ? "outline outline-2 outline-purple-400 outline-offset-4" : ""} transition-colors`;
          const content = renderHighlightedBlock(
            block,
            highlights,
            onHighlightClick,
            markerStyle,
            readerFontFamily,
            automaticWordSet,
            automaticExceptionSet,
            visibleLookupOccurrenceMarks,
            preglossByBlock.get(block.source_start),
            hiddenPregloss,
            sentenceGlossByBlock.get(block.source_start),
            weavePlan.byBlock.get(block.source_start),
          );
          // Weave on: Chinese lines get the same uniform height, for the
          // one-time hint above a swapped word.
          const uniformLines = preglossEnabled || (weaveEnabled && isCjkText(block.text));
          const attributes = {
            "data-text-source-start": block.source_start,
            "data-text-source-end": block.source_end,
          };
          if (block.kind === "heading") {
            const startsChapterPage = isPaginated
              && block.starts_page === true
              && block.source_start !== firstDocumentBlockStart;
            // With pregloss on every line is raised to fit a gloss above it,
            // headings included, as the EPUB reader's uniform rule does.
            const headingStyle = {
              ...(startsChapterPage
                ? { breakBefore: "column", pageBreakBefore: "always" } as React.CSSProperties
                : undefined),
              ...(uniformLines ? { lineHeight: uniformGlossLineHeight(1.375) } : undefined),
            };
            return block.depth === 0 ? (
              <h2 key={block.source_start} {...attributes} style={headingStyle} className={`mb-8 mt-14 text-[1.35em] font-semibold leading-snug ${className}`}>
                {content}
              </h2>
            ) : (
              <h3 key={block.source_start} {...attributes} style={headingStyle} className={`mb-6 mt-10 text-[1.15em] font-semibold leading-snug ${className}`}>
                {content}
              </h3>
            );
          }
          const isFirstParagraphInChunk = !sawParagraph;
          sawParagraph = true;
          const previousBlock = blocks[blockIndex - 1];
          const isCjkParagraph = isCjkText(block.text);
          const paragraphStyle = {
            ...getTextBookParagraphStyle(paragraphSettings, {
              isCjk: isCjkParagraph,
              noIndent: isFirstParagraphInChunk || previousBlock?.kind === "heading",
            }),
            // Pregloss on: one line height for every line, whether or not it
            // carries a gloss yet — glosses arrive a window at a time, and an
            // uneven page would jump as they do.
            lineHeight: uniformLines
              ? uniformGlossLineHeight(resolveLineSpacing(settings.lineSpacing, isCjkParagraph))
              : resolveLineSpacing(settings.lineSpacing, isCjkParagraph),
          };
          return (
            <p key={block.source_start} {...attributes} style={paragraphStyle} className={`mb-5 whitespace-pre-wrap ${className}`}>
              {content}
            </p>
          );
        })}
      </section>
    );
  }) ?? null, [
    automaticExceptionSet,
    automaticWordSet,
    document,
    firstDocumentBlockStart,
    flashOffset,
    hiddenPregloss,
    highlights,
    isPaginated,
    markerStyle,
    onHighlightClick,
    preglossByBlock,
    preglossEnabled,
    readerFontFamily,
    paragraphSettings,
    sentenceGlossByBlock,
    settings.lineSpacing,
    visibleLookupOccurrenceMarks,
    weaveEnabled,
    weavePlan,
  ]);

  // The per-screen cap and the nudge that keeps two glosses on one line off
  // each other both need the laid-out page, so they run after render. With
  // the uniform line height a gloss changes no line's height, so hiding one
  // over the cap does not move the others and this settles in one pass.
  const layoutPregloss = useCallback(() => {
    const container = containerRef.current;
    const article = articleRef.current;
    if (!container || !article) return;
    const nodes = Array.from(article.querySelectorAll<HTMLElement>("[data-pregloss-key]"));
    if (nodes.length === 0) {
      setHiddenPregloss((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    const entries = new Map<string, BlockPregloss>();
    preglossByBlock.forEach((list) => list.forEach((entry) => entries.set(preglossKey(entry), entry)));
    const articleRect = article.getBoundingClientRect();
    const screenSize = isPaginated
      ? Math.max(1, container.clientWidth / effectivePageColumns)
      : Math.max(1, container.clientHeight);
    const measured = nodes.flatMap((node) => {
      const key = node.dataset.preglossKey ?? "";
      const entry = entries.get(key);
      const rect = node.getClientRects()[0];
      if (!entry || !rect) return [];
      const offset = isPaginated ? rect.left - articleRect.left : rect.top - articleRect.top;
      return [{ key, item: entry.item, screen: Math.floor(Math.max(0, offset) / screenSize) }];
    });
    const kept = new Set(capPreglossPerScreen(measured).map((entry) => entry.key));
    const hidden = measured.filter((entry) => !kept.has(entry.key)).map((entry) => entry.key);
    setHiddenPregloss((current) => (
      current.size === hidden.length && hidden.every((key) => current.has(key)) ? current : new Set(hidden)
    ));
    // React keeps the element across renders, so last pass's nudge is
    // cleared before measuring again.
    const rubies = Array.from(article.querySelectorAll<HTMLElement>("ruby[data-pregloss-key]"));
    rubies.forEach((ruby) => ruby.style.removeProperty("--lantern-passive-vocab-shift"));
    spreadGlosses(rubies);
  }, [effectivePageColumns, isPaginated, preglossByBlock]);

  useLayoutEffect(() => {
    if (!hasPregloss) {
      setHiddenPregloss((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    layoutPregloss();
  }, [hasPregloss, layoutPregloss, renderedDocument]);

  useEffect(() => {
    const container = containerRef.current;
    if (!hasPregloss || !container) return;
    let frame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        layoutPregloss();
      });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [hasPregloss, layoutPregloss]);

  return (
    <div
      ref={containerRef}
      data-reader-theme={settings.theme}
      className={`text-book-reader h-full overscroll-contain ${isPaginated
        ? "overflow-x-auto overflow-y-hidden [&::-webkit-scrollbar]:hidden"
        : "overflow-y-auto overflow-x-hidden"}`}
      style={typography}
      onClick={handleTextClick}
      onDoubleClick={handleTextDoubleClick}
      onMouseDownCapture={() => {
        const range = selectedRange(window.document);
        if (range) doubleClickSelectionRef.current = snapshotSelectionRange(range);
      }}
      onContextMenu={handleTextContextMenu}
      onPointerDown={handleSelectionPointerDown}
      onPointerUp={handleSelectionPointerUp}
      onPointerCancel={handleSelectionPointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
    >
      {document && (
        <article
          ref={articleRef}
          className={`w-full py-12 ${isPaginated ? "h-full" : "min-h-full"}`}
          style={{
            paddingLeft: `${measure.padding}px`,
            paddingRight: `${measure.padding}px`,
            columnFill: isPaginated ? "auto" : undefined,
          }}
        >
          {hasPregloss && (
            // The shared ruby rules, plus the uniform line height's one change
            // to them: the line already has room, so the word reserves none.
            <style data-text-book-pregloss="">
              {`${passiveVocabRubyCss()}
              .text-book-reader ruby[data-passive-vocab-root] { margin-top: 0; }`}
            </style>
          )}
          {hasSentenceGloss && (
            <style data-text-book-sentence-gloss="">{sentenceGlossCss()}</style>
          )}
          {hasWeave && <style data-text-book-weave="">{weaveCss()}</style>}
          {renderedDocument}
        </article>
      )}
    </div>
  );
}

export default memo(TextBookReader);
