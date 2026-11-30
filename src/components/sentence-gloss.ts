/**
 * English-book sentence translations (中英参杂, step three): a line of small
 * Chinese above the few sentences well past the reader's level.
 *
 * The backend (`sentence_gloss_visible`) returns, per section, the sentences
 * to translate, each with its exact text from the chapter. A sentence is found
 * by that text (whitespace-insensitive: an EPUB's source line breaks and a
 * text book's own breaks both differ from the collapsed text the backend
 * split), in document order, and the line is inserted right before it.
 *
 * The inserted element is empty: the translation is drawn by `::before` from
 * an attribute, so it is not text in the book — not selectable, not read
 * aloud, not copied, and not counted by word placement (`pregloss.ts`). It
 * carries `data-cfi-transparent`, and an empty transparent element contributes
 * nothing to a CFI, so saved highlights and progress mean the same thing with
 * or without it. Being `display: block`, it breaks the line before the
 * sentence, which then starts on its own line under its translation.
 */

import { PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE, RUBY_GLOSS_MIN_PX } from "./passive-vocab.ts";
import type { PreglossTextBlock } from "./pregloss.ts";

export type SentenceGlossReason = "syntax" | "idiom" | "background";

export interface VisibleSentenceGloss {
  /** What "这句我懂" is remembered under. */
  key: string;
  sentence: string;
  translation: string;
  level: string;
  reason: SentenceGlossReason;
  chunkCharStart?: number | null;
}

/** What a tapped translation line carries (its card needs nothing else). */
export interface SentenceGlossCardItem {
  key: string;
  sentence: string;
  translation: string;
  level: string;
  reason: SentenceGlossReason;
}

/** Auto-analysis job id; its switch is `auto_analysis_enabled_<id>`. */
export const SENTENCE_GLOSS_JOB_ID = "sentence_gloss";
export const SENTENCE_GLOSS_ENABLED_SETTING_KEY = `auto_analysis_enabled_${SENTENCE_GLOSS_JOB_ID}`;
/** Fired when feedback changes which sentences should be translated. */
export const SENTENCE_GLOSS_CHANGED_EVENT = "sentence-gloss-changed";
/** On the inserted line: the card payload (JSON). */
export const SENTENCE_GLOSS_ATTRIBUTE = "data-sentence-gloss";
/** On the inserted line: the translation `::before` draws. */
export const SENTENCE_GLOSS_TEXT_ATTRIBUTE = "data-sentence-gloss-text";
const SENTENCE_GLOSS_STYLE_ATTRIBUTE = "data-sentence-gloss-style";
/** A hand translation shorter than this is a phrase, not a sentence. */
const MIN_LOOKUP_WORDS = 6;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sentencePattern(sentence: string) {
  const words = sentence.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return new RegExp(words.map(escapeRegExp).join("\\s+"), "gu");
}

export function sentenceGlossPayload(item: VisibleSentenceGloss) {
  const payload: SentenceGlossCardItem = {
    key: item.key,
    sentence: item.sentence,
    translation: item.translation,
    level: item.level,
    reason: item.reason,
  };
  return JSON.stringify(payload);
}

export interface PlacedSentence {
  item: VisibleSentenceGloss;
  /** Offsets into the text the sentence was looked for in. */
  start: number;
  end: number;
}

/**
 * Pin each sentence to its first occurrence after the previous one's end.
 * Sentences come back in reading order, so searching forward keeps two equal
 * sentences on their own occurrences. One that is not found (the chapter
 * changed, or the extract and the page disagree) is skipped without moving
 * the cursor, so it cannot push the rest off their places.
 */
export function placeSentencesInText(text: string, items: VisibleSentenceGloss[]): PlacedSentence[] {
  const placed: PlacedSentence[] = [];
  let cursor = 0;
  for (const item of items) {
    const pattern = sentencePattern(item.sentence);
    if (!pattern) continue;
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (!match) continue;
    const start = match.index;
    const end = start + match[0].length;
    placed.push({ item, start, end });
    cursor = end;
  }
  return placed;
}

/** Whether flat-text offset `at` falls inside any placed sentence. */
export function insideSentence(placed: ReadonlyArray<{ start: number; end: number }>, at: number) {
  return placed.some((entry) => entry.start <= at && at < entry.end);
}

/** A sentence pinned to one text-book block. */
export interface BlockSentence {
  item: VisibleSentenceGloss;
  /** The block's `source_start`. */
  block: number;
  /** Rendered offsets into the block's text. */
  start: number;
  end: number;
}

/**
 * The text-book twin of `placeSentencesInText`. A sentence never spans
 * paragraphs (the backend splits at them), so it is looked for block by
 * block, from its own chunk's first block onwards, after whatever an
 * earlier sentence already took in the same block.
 */
export function placeSentencesInBlocks(blocks: PreglossTextBlock[], items: VisibleSentenceGloss[]): BlockSentence[] {
  const placed: BlockSentence[] = [];
  let cursorBlock = 0;
  let cursorOffset = 0;
  for (const item of items) {
    const pattern = sentencePattern(item.sentence);
    if (!pattern) continue;
    const from = item.chunkCharStart ?? Number.NEGATIVE_INFINITY;
    let first = blocks.findIndex((block) => block.start >= from);
    if (first === -1) continue;
    if (first < cursorBlock) first = cursorBlock;
    for (let index = first; index < blocks.length; index += 1) {
      const block = blocks[index];
      pattern.lastIndex = index === cursorBlock ? cursorOffset : 0;
      const match = pattern.exec(block.text);
      if (!match) continue;
      const start = match.index;
      const end = start + match[0].length;
      placed.push({ item, block: block.start, start, end });
      cursorBlock = index;
      cursorOffset = end;
      break;
    }
  }
  return placed;
}

/**
 * Whether a passage the reader translated by hand reads like a whole
 * sentence — the only kind that says anything about the sentence threshold.
 */
export function isSentenceLookup(text: string) {
  return text.trim().split(/\s+/).filter((word) => /\p{L}/u.test(word)).length >= MIN_LOOKUP_WORDS;
}

/**
 * The translation line's rules. Same small size floor and the same ink as
 * a looked-up word's gloss, so the two read as one family; block display is
 * what breaks the line before the sentence.
 */
export function sentenceGlossCss() {
  return `
    [${SENTENCE_GLOSS_ATTRIBUTE}] {
      display: block;
      text-indent: 0;
      margin: .35em 0 .05em;
      cursor: pointer;
    }
    [${SENTENCE_GLOSS_ATTRIBUTE}]::before {
      content: attr(${SENTENCE_GLOSS_TEXT_ATTRIBUTE});
      display: block;
      color: inherit;
      opacity: .55;
      font: 400 max(${RUBY_GLOSS_MIN_PX}px, .5em)/1.4 system-ui, sans-serif;
      letter-spacing: 0;
      text-align: start;
      -webkit-user-select: none;
      user-select: none;
    }
  `;
}

// Text Lantern put in the document is not the book's.
const INJECTED_SELECTOR = [
  "[data-passive-vocab-margin-rail]",
  "[data-passive-vocab-popover]",
  "script",
  "style",
  "noscript",
].join(",");

function textNodes(doc: Document) {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const root = doc.body;
  if (!root) return { nodes, starts, text };
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode(node) {
      const parent = node.parentElement;
      return parent && !parent.closest(INJECTED_SELECTOR) ? 1 : 2;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = (node as Text).data;
    if (!value) continue;
    nodes.push(node as Text);
    starts.push(text.length);
    text += value;
  }
  return { nodes, starts, text };
}

/** The document's text as sentence placement sees it (same as pregloss's). */
export function sentenceGlossDocumentText(doc: Document) {
  return textNodes(doc).text;
}

/**
 * Insert a translation line before each sentence found in `doc`. Returns the
 * placed sentences with their flat-text offsets, which the caller uses to keep
 * pregloss words out of a translated sentence. Inserted in reverse document
 * order, so splitting a text node never moves a position not yet handled.
 */
export function installSentenceGlosses(doc: Document, items: VisibleSentenceGloss[]): PlacedSentence[] {
  cleanupSentenceGlosses(doc);
  if (items.length === 0) return [];
  const { nodes, starts, text } = textNodes(doc);
  const placed = placeSentencesInText(text, items);
  if (placed.length === 0) return [];
  if (!doc.head?.querySelector(`[${SENTENCE_GLOSS_STYLE_ATTRIBUTE}]`)) {
    const style = doc.createElement("style");
    style.setAttribute(SENTENCE_GLOSS_STYLE_ATTRIBUTE, "");
    style.textContent = sentenceGlossCss();
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  for (const entry of [...placed].reverse()) {
    let index = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      if (starts[i] <= entry.start && entry.start < starts[i] + nodes[i].data.length) {
        index = i;
        break;
      }
    }
    if (index === -1) continue;
    const node = nodes[index];
    const offset = entry.start - starts[index];
    const line = doc.createElement("span");
    line.setAttribute(SENTENCE_GLOSS_ATTRIBUTE, sentenceGlossPayload(entry.item));
    line.setAttribute(SENTENCE_GLOSS_TEXT_ATTRIBUTE, entry.item.translation);
    line.setAttribute(PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE, "");
    line.setAttribute("lang", "zh-Hans");
    const parent = node.parentNode;
    if (!parent) continue;
    if (offset === 0) {
      parent.insertBefore(line, node);
    } else {
      const rest = node.splitText(offset);
      parent.insertBefore(line, rest);
    }
  }
  return placed;
}

/** Remove every translation line and re-join the text nodes they split. */
export function cleanupSentenceGlosses(doc: Document) {
  const parents = new Set<Node>();
  doc.querySelectorAll(`[${SENTENCE_GLOSS_ATTRIBUTE}]`).forEach((line) => {
    if (line.parentNode) parents.add(line.parentNode);
    line.remove();
  });
  parents.forEach((parent) => parent.normalize());
}

/**
 * The range of the sentence a translation line sits above: the text right
 * after the line, as long as the sentence is (whitespace aside). Used to give
 * the card's 详细讲讲 the sentence itself and a location for it.
 */
export function sentenceRangeAfter(line: Element, sentence: string): Range | null {
  const doc = line.ownerDocument;
  const want = sentence.replace(/\s+/g, "").length;
  if (!doc?.body || want === 0) return null;
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  walker.currentNode = line;
  let seen = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data;
    for (let i = 0; i < data.length; i += 1) {
      if (/\s/.test(data[i])) continue;
      if (!startNode) {
        startNode = node;
        startOffset = i;
      }
      seen += 1;
      if (seen === want) {
        const range = doc.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(node, i + 1);
        return range;
      }
    }
  }
  return null;
}
