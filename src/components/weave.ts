/**
 * Chinese-book weave (中英参杂, step two): a few Chinese words in a section are
 * replaced in place by English.
 *
 * The backend (`weave_visible`) returns, per section, the words that may be
 * swapped, each with the exact Chinese it replaces. Like pregloss there is no
 * CFI: a word is found by its quote, and an occurrence is "the n-th time this
 * quote appears in the section's text". This module decides which occurrences
 * to swap (density, per-sentence and per-clause caps) and where the one-time
 * Chinese hint goes, then draws them.
 *
 * Drawing keeps the book's own text: the Chinese stays in the page inside a
 * zero-size span, and the English is a pseudo-element, so copying, read-aloud,
 * CFIs and the ordinals above all still see the original Chinese.
 */

import {
  PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE,
  PASSIVE_VOCAB_ROOT_ATTRIBUTE,
  PASSIVE_VOCAB_STYLE_ATTRIBUTE,
  RUBY_GLOSS_GAP,
  RUBY_GLOSS_LINE_HEIGHT,
  RUBY_GLOSS_MIN_PX,
  RUBY_GLOSS_SCALE,
  uniformGlossLineHeight,
} from "./passive-vocab.ts";
import { indexText, type PreglossTextBlock, type TextIndex } from "./pregloss.ts";

export interface VisibleWeave {
  /** The exact Chinese text as it appears in the section. */
  quote: string;
  /** What is drawn instead. */
  english: string;
  /** English dictionary form, lowercase. */
  lemma: string;
  level: string;
  /** 0 = vocabulary-book word … 4 = known word; lower goes first. */
  priority: number;
  /** 1 easy to guess from context … 3 hard. */
  guess: number;
  /** In the vocabulary book: never draw the Chinese hint. */
  inVocab: boolean;
  /** This section holds the hint: at this occurrence of `quote` (0-based). */
  glossOrdinal: number | null;
  /** No hint anywhere yet: the first occurrence swapped here gets it. */
  needsAnchor: boolean;
  chunkCharStart?: number | null;
}

/** One swapped occurrence, in flat-text offsets. */
export interface WeavePlacement {
  item: VisibleWeave;
  /** Which occurrence of `item.quote` in the text (0-based). */
  ordinal: number;
  start: number;
  end: number;
  /** Draw the Chinese above the English here. */
  gloss: boolean;
  /**
   * Which sides get a thin space: only where the English meets a Han
   * character. Next to punctuation, a space, or a line's edge it would read
   * as a stray gap ("门口， hesitate").
   */
  padStart: boolean;
  padEnd: boolean;
}

/** "This word's hint lives at the ordinal-th occurrence of its quote here." */
export interface WeaveAnchor {
  lemma: string;
  quote: string;
  ordinal: number;
}

export interface WeavePlan {
  placements: WeavePlacement[];
  /** Hints placed here for the first time, for `weave_claim_anchors`. */
  anchors: WeaveAnchor[];
}

/** Fired when weave feedback changes what should be drawn. */
export const WEAVE_CHANGED_EVENT = "weave-changed";

/** Attribute on a weave wrapper carrying what its card shows. */
export const WEAVE_DATA_ATTRIBUTE = "data-weave";
const WEAVE_TEXT_ATTRIBUTE = "data-weave-text";
const WEAVE_GLOSS_ATTRIBUTE = "data-weave-gloss";
const WEAVE_HIDDEN_ATTRIBUTE = "data-weave-hidden";
/** `start`, `end` or `both`: where the English needs a thin space. */
const WEAVE_PAD_ATTRIBUTE = "data-weave-pad";
const HAN_CHAR = /\p{Script=Han}/u;

/**
 * The most of a section's words that may be swapped, in percent: a ceiling the
 * reader sets in Settings, never a quota. Only words the backend offered and
 * the reader's level lets through are candidates, so a section with fewer of
 * them simply gets fewer swaps.
 */
export const WEAVE_DEFAULT_PERCENT = 3;
export const WEAVE_MIN_PERCENT = 1;
export const WEAVE_MAX_PERCENT = 10;
/** Han characters per Chinese word, to turn characters into words. */
const HAN_CHARS_PER_WORD = 1.6;
const MAX_PER_SENTENCE = 2;
const MAX_PER_CLAUSE = 1;

const SENTENCE_END = /[。！？!?…；;\n]/u;
const CLAUSE_END = /[，,、：:]/u;
const CLOSING_MARK = /[”’」』）)》〉】"']/u;
const HAN = /\p{Script=Han}/gu;
const LATIN = /[A-Za-z0-9]/;

/** Clamps a stored or stepped percent into the range the settings offer. */
export function clampWeavePercent(value: number) {
  if (!Number.isFinite(value)) return WEAVE_DEFAULT_PERCENT;
  return Math.min(WEAVE_MAX_PERCENT, Math.max(WEAVE_MIN_PERCENT, Math.round(value)));
}

/** The ceiling from the settings blob; a row never written is the default. */
export function parseWeavePercent(stored: string | undefined) {
  return stored ? clampWeavePercent(Number(stored)) : WEAVE_DEFAULT_PERCENT;
}

/** How many occurrences one section may swap at most. */
export function weaveBudget(text: string, percent = WEAVE_DEFAULT_PERCENT) {
  const han = text.match(HAN)?.length ?? 0;
  return Math.max(1, Math.round((han / HAN_CHARS_PER_WORD) * (clampWeavePercent(percent) / 100)));
}

/** Whether a section reads as Chinese (it gets the uniform line height). */
export function isMostlyHan(text: string) {
  const sample = text.slice(0, 4000).replace(/\s+/g, "");
  if (!sample) return false;
  return (sample.match(HAN)?.length ?? 0) / sample.length >= 0.3;
}

/**
 * Start offsets of every occurrence of `quote`, non-overlapping, in document
 * order; an occurrence's ordinal is its index here. Chinese has no word
 * boundaries, so this is a plain substring search.
 */
export function weaveOccurrences(text: string, quote: string): number[] {
  const out: number[] = [];
  if (!quote) return out;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + quote.length)) out.push(at);
  return out;
}

/** A quote with Latin at an edge must not match inside a longer Latin word. */
function insideLatinWord(text: string, at: number, quote: string) {
  return (LATIN.test(quote[0]) && LATIN.test(text[at - 1] ?? ""))
    || (LATIN.test(quote[quote.length - 1]) && LATIN.test(text[at + quote.length] ?? ""));
}

/** Sentence and clause number of every character. `breaks` also end a sentence. */
function segments(text: string, breaks: Iterable<number>) {
  const breakAt = new Set(breaks);
  const sentence = new Int32Array(text.length);
  const clause = new Int32Array(text.length);
  let s = 0;
  let c = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (i > 0 && breakAt.has(i)) {
      s += 1;
      c += 1;
    }
    sentence[i] = s;
    clause[i] = c;
    if (SENTENCE_END.test(text[i])) {
      // A closing quote after the full stop still belongs to its sentence.
      while (i + 1 < text.length && CLOSING_MARK.test(text[i + 1]) && !breakAt.has(i + 1)) {
        i += 1;
        sentence[i] = s;
        clause[i] = c;
      }
      s += 1;
      c += 1;
    } else if (CLAUSE_END.test(text[i])) {
      c += 1;
    }
  }
  return { sentence, clause };
}

/** The backend's claim stays put until the next fetch says so too. */
export function withClaimedAnchors(items: VisibleWeave[], claimed: ReadonlyMap<string, number>): VisibleWeave[] {
  return items.map((item) => {
    const ordinal = claimed.get(item.quote);
    return item.glossOrdinal === null && item.needsAnchor && ordinal !== undefined
      ? { ...item, glossOrdinal: ordinal, needsAnchor: false }
      : item;
  });
}

export interface WeavePlanOptions {
  /** Offsets where a new block starts: a sentence ends there. */
  breaks?: Iterable<number>;
  /** Whether a span can actually be drawn (EPUB: inside one text node). */
  canPlace?: (start: number, end: number) => boolean;
  /** The reader's ceiling, in percent of the section's words. */
  percent?: number;
}

/**
 * Choose what to swap in one section's text.
 *
 * Longer quotes shadow shorter ones they overlap ("犹豫不决" over "犹豫"), so a
 * swap never splits a longer word the backend also knows. Anchor occurrences
 * (where this word's one-time hint lives) are always swapped; the rest go by
 * priority, then how guessable, then document order, within the section's
 * budget and at most two per sentence and one per clause. Every occurrence of
 * a word may be swapped — seeing it again is the point.
 */
export function planWeave(text: string, items: VisibleWeave[], options: WeavePlanOptions = {}): WeavePlan {
  const seen = new Set<string>();
  const candidates: Array<{ item: VisibleWeave; ordinal: number; start: number; end: number; anchor: boolean }> = [];
  for (const item of items) {
    if (!item.quote || !item.english || seen.has(item.quote)) continue;
    seen.add(item.quote);
    weaveOccurrences(text, item.quote).forEach((start, ordinal) => {
      const end = start + item.quote.length;
      if (insideLatinWord(text, start, item.quote)) return;
      if (options.canPlace && !options.canPlace(start, end)) return;
      candidates.push({ item, ordinal, start, end, anchor: ordinal === item.glossOrdinal });
    });
  }

  const covered = new Uint8Array(text.length);
  const free = [...candidates]
    .sort((a, b) => Number(b.anchor) - Number(a.anchor) || (b.end - b.start) - (a.end - a.start) || a.start - b.start)
    .filter((candidate) => {
      for (let i = candidate.start; i < candidate.end; i += 1) if (covered[i]) return false;
      covered.fill(1, candidate.start, candidate.end);
      return true;
    });

  const { sentence, clause } = segments(text, options.breaks ?? []);
  const budget = weaveBudget(text, options.percent);
  const perSentence = new Map<number, number>();
  const perClause = new Map<number, number>();
  const chosen: typeof candidates = [];
  const take = (candidate: (typeof candidates)[number]) => {
    chosen.push(candidate);
    const s = sentence[candidate.start];
    const c = clause[candidate.start];
    perSentence.set(s, (perSentence.get(s) ?? 0) + 1);
    perClause.set(c, (perClause.get(c) ?? 0) + 1);
  };
  free.filter((candidate) => candidate.anchor).forEach(take);
  free
    .filter((candidate) => !candidate.anchor)
    .sort((a, b) => a.item.priority - b.item.priority || a.item.guess - b.item.guess || a.start - b.start)
    .forEach((candidate) => {
      if (chosen.length >= budget) return;
      if ((perSentence.get(sentence[candidate.start]) ?? 0) >= MAX_PER_SENTENCE) return;
      if ((perClause.get(clause[candidate.start]) ?? 0) >= MAX_PER_CLAUSE) return;
      take(candidate);
    });
  chosen.sort((a, b) => a.start - b.start);

  const first = new Map<string, (typeof candidates)[number]>();
  chosen.forEach((candidate) => {
    if (!first.has(candidate.item.quote)) first.set(candidate.item.quote, candidate);
  });
  const placements = chosen.map(({ item, ordinal, start, end, anchor }) => ({
    item,
    ordinal,
    start,
    end,
    gloss: !item.inVocab && (anchor || (item.needsAnchor && first.get(item.quote)?.start === start)),
    padStart: start > 0 && HAN_CHAR.test(text[start - 1]),
    padEnd: end < text.length && HAN_CHAR.test(text[end]),
  }));
  const anchors = [...first.values()]
    .filter(({ item }) => item.needsAnchor && !item.inVocab && item.glossOrdinal === null)
    .map(({ item, ordinal }) => ({ lemma: item.lemma, quote: item.quote, ordinal }));
  return { placements, anchors };
}

/** A swap pinned to a span of one text-book block. */
export interface BlockWeave {
  placement: WeavePlacement;
  /** The block's `source_start`. */
  block: number;
  /** Rendered offsets into the block's text. */
  start: number;
  end: number;
}

/**
 * The text-book twin of `planWeave`. A section's blocks are joined with line
 * breaks, which also end a sentence, so ordinals count over the whole section
 * as the backend counts them.
 */
export function planWeaveInBlocks(blocks: PreglossTextBlock[], items: VisibleWeave[], percent = WEAVE_DEFAULT_PERCENT) {
  const starts: number[] = [];
  let text = "";
  blocks.forEach((block, index) => {
    if (index > 0) text += "\n";
    starts.push(text.length);
    text += block.text;
  });
  const blockAt = (offset: number) => {
    let index = starts.length - 1;
    while (index > 0 && starts[index] > offset) index -= 1;
    return index;
  };
  const plan = planWeave(text, items, {
    percent,
    canPlace: (start, end) => {
      const index = blockAt(start);
      return end <= starts[index] + blocks[index].text.length;
    },
  });
  const placed: BlockWeave[] = plan.placements.map((placement) => {
    const index = blockAt(placement.start);
    return {
      placement,
      block: blocks[index].start,
      start: placement.start - starts[index],
      end: placement.end - starts[index],
    };
  });
  return { placed, anchors: plan.anchors };
}

/** What the tapped word's card shows. */
export interface WeaveCardItem {
  english: string;
  lemma: string;
  level: string;
  quote: string;
  inVocab: boolean;
}

export function weavePayload(item: VisibleWeave) {
  const payload: WeaveCardItem = {
    english: item.english,
    lemma: item.lemma,
    level: item.level,
    quote: item.quote,
    inVocab: item.inVocab,
  };
  return JSON.stringify(payload);
}

/** The attributes of the two wrappers, shared by the EPUB install and the text-book renderer. */
export function weaveWrapperAttributes(placement: WeavePlacement) {
  return {
    outer: {
      [PASSIVE_VOCAB_ROOT_ATTRIBUTE]: "",
      [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
      [WEAVE_DATA_ATTRIBUTE]: weavePayload(placement.item),
      [WEAVE_TEXT_ATTRIBUTE]: placement.item.english,
      ...(placement.gloss ? { [WEAVE_GLOSS_ATTRIBUTE]: placement.item.quote } : {}),
      ...(placement.padStart || placement.padEnd
        ? { [WEAVE_PAD_ATTRIBUTE]: placement.padStart && placement.padEnd ? "both" : placement.padStart ? "start" : "end" }
        : {}),
    } as Record<string, string>,
    inner: {
      [PASSIVE_VOCAB_ROOT_ATTRIBUTE]: "",
      [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
      [WEAVE_HIDDEN_ATTRIBUTE]: "",
    } as Record<string, string>,
  };
}

/**
 * The English is the outer wrapper's `::before` (a thin space keeps it off a
 * neighbouring Hanzi, not off punctuation), in the book's own font and colour; the Chinese inside is shrunk to
 * nothing but stays in the page. The one-time hint is the outer `::after`,
 * drawn above the word exactly like a pregloss gloss.
 */
export function weaveCss() {
  return `
    span[${WEAVE_DATA_ATTRIBUTE}] {
      position: relative;
      cursor: pointer;
    }
    span[${WEAVE_DATA_ATTRIBUTE}]::before {
      content: attr(${WEAVE_TEXT_ATTRIBUTE});
      white-space: nowrap;
    }
    span[${WEAVE_PAD_ATTRIBUTE}="start"]::before {
      content: "\\2009" attr(${WEAVE_TEXT_ATTRIBUTE});
    }
    span[${WEAVE_PAD_ATTRIBUTE}="end"]::before {
      content: attr(${WEAVE_TEXT_ATTRIBUTE}) "\\2009";
    }
    span[${WEAVE_PAD_ATTRIBUTE}="both"]::before {
      content: "\\2009" attr(${WEAVE_TEXT_ATTRIBUTE}) "\\2009";
    }
    span[${WEAVE_HIDDEN_ATTRIBUTE}] {
      font-size: 0;
      letter-spacing: 0;
      word-spacing: 0;
    }
    span[${WEAVE_GLOSS_ATTRIBUTE}]::after {
      content: attr(${WEAVE_GLOSS_ATTRIBUTE});
      position: absolute;
      bottom: calc(100% + ${RUBY_GLOSS_GAP}em);
      left: 50%;
      transform: translateX(-50%);
      white-space: nowrap;
      text-indent: 0;
      color: inherit;
      opacity: .38;
      font: 400 max(${RUBY_GLOSS_MIN_PX}px, ${RUBY_GLOSS_SCALE}em)/${RUBY_GLOSS_LINE_HEIGHT} system-ui, sans-serif;
      pointer-events: none;
      -webkit-user-select: none;
      user-select: none;
    }
  `;
}

/** Offsets where the text moves into another block element: sentences end there. */
function blockBreaks(index: TextIndex) {
  const breaks: number[] = [];
  let previous: Element | null = null;
  index.nodes.forEach((node, i) => {
    const block = node.parentElement?.closest("p,div,li,dd,dt,h1,h2,h3,h4,h5,h6,blockquote,pre,td,th,figcaption,section,article,body") ?? null;
    if (i > 0 && block !== previous) breaks.push(index.starts[i]);
    previous = block;
  });
  return breaks;
}

/** Which text node holds `[start, end)` whole, or -1. */
function nodeHolding(index: TextIndex, start: number, end: number) {
  let low = 0;
  let high = index.nodes.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.starts[mid] > start) high = mid - 1;
    else if (index.starts[mid] + index.nodes[mid].data.length <= start) low = mid + 1;
    else return end <= index.starts[mid] + index.nodes[mid].data.length ? mid : -1;
  }
  return -1;
}

export interface WeaveInstallOptions {
  /** The reader's line height (unitless); every line is raised to fit a hint. */
  uniformLineHeight?: number;
  /** The reader's ceiling, in percent of the section's words. */
  percent?: number;
}

/**
 * Swap words in one section document. Call after the passive-vocab install,
 * whose cleanup also unwraps these wrappers and removes this sheet. A word
 * inside one of its glosses, or split across elements, is left alone.
 * Returns the hints placed here for the first time, to be claimed.
 */
export function installWeave(doc: Document, items: VisibleWeave[], options: WeaveInstallOptions = {}): WeaveAnchor[] {
  const index = indexText(doc);
  const plan = items.length === 0 ? { placements: [], anchors: [] } : planWeave(index.text, items, {
    breaks: blockBreaks(index),
    percent: options.percent,
    canPlace: (start, end) => {
      const node = nodeHolding(index, start, end);
      return node !== -1 && !index.nodes[node].parentElement?.closest(`[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}]`);
    },
  });
  // Last first: splitting a text node keeps its head as the original node, so
  // the offsets of everything earlier stay valid.
  for (const placement of [...plan.placements].reverse()) {
    const at = nodeHolding(index, placement.start, placement.end);
    const node = index.nodes[at];
    const local = placement.start - index.starts[at];
    const word = local > 0 ? node.splitText(local) : node;
    if (word.data.length > placement.end - placement.start) word.splitText(placement.end - placement.start);
    const { outer, inner } = weaveWrapperAttributes(placement);
    const outerSpan = doc.createElement("span");
    const innerSpan = doc.createElement("span");
    Object.entries(outer).forEach(([name, value]) => outerSpan.setAttribute(name, value));
    Object.entries(inner).forEach(([name, value]) => innerSpan.setAttribute(name, value));
    word.parentNode?.insertBefore(outerSpan, word);
    innerSpan.append(word);
    outerSpan.append(innerSpan);
  }
  const uniform = options.uniformLineHeight && (plan.placements.length > 0 || isMostlyHan(index.text));
  if (plan.placements.length > 0 || uniform) {
    const style = doc.createElement("style");
    style.setAttribute(PASSIVE_VOCAB_STYLE_ATTRIBUTE, "weave");
    // `html` in the selector outranks the reader stylesheet's bare `p` etc.,
    // as the passive-vocab uniform sheet does.
    style.textContent = weaveCss() + (uniform ? `
      html body, html :is(p, span, div, li, td, th, blockquote, h1, h2, h3, h4, h5, h6) {
        line-height: ${uniformGlossLineHeight(options.uniformLineHeight!)} !important;
      }
    ` : "");
    doc.head?.append(style);
  }
  return plan.anchors;
}
