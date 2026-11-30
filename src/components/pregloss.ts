/**
 * English-book pregloss (中英参杂, step one): placing the backend's chosen
 * candidates in a section document.
 *
 * The backend (`pregloss_visible`) returns, per section, the words this reader
 * probably does not know, each with the exact text the model quoted from the
 * chapter. There is no CFI: the model only saw plain text. So a candidate is
 * found by its quote, and remembered as "the n-th occurrence of this quote in
 * the section's text". That ordinal survives the gloss install, because every
 * gloss wrapper keeps the book's own text nodes and draws the gloss itself as
 * a pseudo-element (or on a margin rail, which is skipped here).
 */

export type PreglossKind = "new_word" | "rare_sense" | "idiom";

export interface VisiblePregloss {
  quote: string;
  lemma: string;
  kind: PreglossKind;
  level: string;
  gloss: string;
  key: boolean;
  /** Looked up through the card's 详细讲讲: drawn like a saved word. */
  lookedUp?: boolean;
  chunkCharStart?: number | null;
}

/** A candidate pinned to one occurrence of its quote in a section document. */
export interface PlacedPregloss {
  item: VisiblePregloss;
  /** Which occurrence of `item.quote` (0-based) in the document's text. */
  ordinal: number;
  /**
   * In the vocabulary book or looked up: drawn as a "查过的" gloss (dotted
   * line, full strength). Where the saved-word gloss already wraps the same
   * word, that one stays and this one is skipped at install.
   */
  saved: boolean;
}

/** Fired when pregloss feedback changes what should be drawn. */
export const PREGLOSS_CHANGED_EVENT = "pregloss-changed";

/** Attribute on a pregloss wrapper carrying what its card shows. */
export const PREGLOSS_DATA_ATTRIBUTE = "data-pregloss";

/** How many pregloss glosses one screen may carry at most. */
export const PREGLOSS_PER_SCREEN = 12;

/** Annotation ids for pregloss glosses; saved words use their CFI instead. */
export const PREGLOSS_ANNOTATION_PREFIX = "pregloss:";

// Text Lantern itself put in the document (margin rails, popovers, the
// chapter-end line) is not the book's and must not shift the ordinals.
const INJECTED_SELECTOR = [
  "[data-passive-vocab-margin-rail]",
  "[data-passive-vocab-popover]",
  "[data-lantern-chapter-end]",
  "[data-lantern-book-finished]",
  "script",
  "style",
  "noscript",
].join(",");

export interface TextIndex {
  text: string;
  nodes: Text[];
  starts: number[];
}

/** The section's book text flattened, with the text node each piece came from. */
export function indexText(doc: Document): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const root = doc.body;
  if (!root) return { text, nodes, starts };
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode(node) {
      const parent = node.parentElement;
      return parent && !parent.closest(INJECTED_SELECTOR) ? 1 : 2; // ACCEPT : REJECT
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = (node as Text).data;
    if (!value) continue;
    nodes.push(node as Text);
    starts.push(text.length);
    text += value;
  }
  return { text, nodes, starts };
}

function isWordChar(char: string | undefined) {
  return !!char && /[\p{L}\p{N}'’-]/u.test(char);
}

/** Start offsets of every whole-word occurrence of `quote` in `text`. */
export function quoteOccurrences(text: string, quote: string): number[] {
  const out: number[] = [];
  if (!quote) return out;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const before = text[at - 1];
    const after = text[at + quote.length];
    const wordStart = !isWordChar(quote[0]) || !isWordChar(before);
    const wordEnd = !isWordChar(quote[quote.length - 1]) || !isWordChar(after);
    if (wordStart && wordEnd) out.push(at);
  }
  return out;
}

/**
 * Pin each candidate to the first occurrence of its quote that no earlier
 * candidate took. Candidates come back per chunk and the chunk offsets are
 * not known for EPUB, so document order is the only order there is; two
 * candidates with the same quote land on its first two occurrences.
 * Words already in the vocabulary book are marked saved: a word that
 * qualifies for both is shown as "查过的".
 */
export function placePregloss(
  doc: Document,
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): PlacedPregloss[] {
  return placePreglossInText(indexText(doc).text, items, savedWords);
}

/** `placePregloss` over the document's text, already flattened. */
export function placePreglossInText(
  text: string,
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): PlacedPregloss[] {
  const saved = new Set([...savedWords].map((word) => word.toLowerCase()));
  const claimed = new Map<string, number>();
  const placed: PlacedPregloss[] = [];
  for (const item of items) {
    const isSaved = saved.has(item.lemma.toLowerCase()) || saved.has(item.quote.toLowerCase());
    const occurrences = quoteOccurrences(text, item.quote);
    const ordinal = claimed.get(item.quote) ?? 0;
    if (ordinal >= occurrences.length) continue;
    claimed.set(item.quote, ordinal + 1);
    placed.push({ item, ordinal, saved: isSaved || Boolean(item.lookedUp) });
  }
  return placed;
}

/**
 * Which text node (by position) and offset a flat-text offset falls in. The
 * start belongs to the node it begins in, the end to the node it finishes in,
 * so a quote ending exactly at a node boundary does not pull an empty piece of
 * the next node into the range.
 */
export function locateOffset(starts: number[], lengths: number[], offset: number, isEnd: boolean) {
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const stop = start + lengths[i];
    if (isEnd ? start < offset && offset <= stop : start <= offset && offset < stop) {
      return { node: i, offset: offset - start };
    }
  }
  return null;
}

/** The DOM range of the `ordinal`-th occurrence of `quote`, or null. */
export function preglossRange(doc: Document, quote: string, ordinal: number): Range | null {
  const index = indexText(doc);
  const at = quoteOccurrences(index.text, quote)[ordinal];
  if (at === undefined) return null;
  const end = at + quote.length;
  const lengths = index.nodes.map((node) => node.data.length);
  const startPoint = locateOffset(index.starts, lengths, at, false);
  const endPoint = locateOffset(index.starts, lengths, end, true);
  if (!startPoint || !endPoint) return null;
  const range = doc.createRange();
  range.setStart(index.nodes[startPoint.node], startPoint.offset);
  range.setEnd(index.nodes[endPoint.node], endPoint.offset);
  return range;
}

/**
 * Cap pregloss glosses per screen. Key words (the ones the model flagged as
 * mattering for the passage) go first, then document order.
 */
export function capPreglossPerScreen<T extends { item: VisiblePregloss; screen: number }>(
  placed: T[],
  perScreen = PREGLOSS_PER_SCREEN,
): T[] {
  const byScreen = new Map<number, T[]>();
  placed.forEach((entry) => {
    const list = byScreen.get(entry.screen) ?? [];
    list.push(entry);
    byScreen.set(entry.screen, list);
  });
  const keep = new Set<T>();
  for (const list of byScreen.values()) {
    const ranked = list
      .map((entry, order) => ({ entry, order }))
      .sort((a, b) => Number(b.entry.item.key) - Number(a.entry.item.key) || a.order - b.order);
    ranked.slice(0, perScreen).forEach(({ entry }) => keep.add(entry));
  }
  return placed.filter((entry) => keep.has(entry));
}

/** One paragraph of a plain-text book, as the text-book reader renders it. */
export interface PreglossTextBlock {
  /** The block's `source_start`, which is also its chunk's `chunkCharStart`. */
  start: number;
  /** The text as rendered; offsets below are into this string. */
  text: string;
}

/** A candidate pinned to a span of one text-book block. */
export interface BlockPregloss {
  item: VisiblePregloss;
  /** The block's `source_start`. */
  block: number;
  /** Rendered offsets into the block's text. */
  start: number;
  end: number;
  /** As in `PlacedPregloss`: drawn as a "查过的" gloss. */
  saved: boolean;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word occurrences of `quote`, letting any run of whitespace in the
 * quote match any run in the text: the backend sent the model the paragraph
 * with its whitespace collapsed, while a text book renders its own line breaks.
 */
export function flexibleQuoteOccurrences(text: string, quote: string) {
  const out: Array<{ at: number; length: number }> = [];
  const trimmed = quote.trim();
  if (!trimmed) return out;
  const pattern = new RegExp(trimmed.split(/\s+/).map(escapeRegExp).join("\\s+"), "gu");
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    const length = match[0].length;
    const wordStart = !isWordChar(trimmed[0]) || !isWordChar(text[at - 1]);
    const wordEnd = !isWordChar(trimmed[trimmed.length - 1]) || !isWordChar(text[at + length]);
    if (wordStart && wordEnd) out.push({ at, length });
  }
  return out;
}

/**
 * The text-book twin of `placePregloss`. A plain-text book knows where each
 * chunk starts (`chunkCharStart` is its first block's `source_start`), so a
 * candidate is looked for from its own chunk onwards rather than from the top
 * of the section, and lands on the first occurrence no earlier candidate took.
 * A candidate that would overlap one already placed is dropped, as the EPUB
 * install drops a range inside an existing gloss.
 */
export function placePreglossInBlocks(
  blocks: PreglossTextBlock[],
  items: VisiblePregloss[],
  savedWords: Iterable<string> = [],
): BlockPregloss[] {
  const saved = new Set([...savedWords].map((word) => word.toLowerCase()));
  const taken = new Map<number, Array<[number, number]>>();
  const placed: BlockPregloss[] = [];
  const cache = new Map<string, Array<{ at: number; length: number }>>();
  const occurrences = (block: PreglossTextBlock, quote: string) => {
    const key = `${block.start}\u0000${quote}`;
    let found = cache.get(key);
    if (!found) {
      found = flexibleQuoteOccurrences(block.text, quote);
      cache.set(key, found);
    }
    return found;
  };
  for (const item of items) {
    const from = item.chunkCharStart ?? Number.NEGATIVE_INFINITY;
    const first = blocks.findIndex((block) => block.start >= from);
    if (first === -1) continue;
    let spot: BlockPregloss | null = null;
    for (let index = first; index < blocks.length && !spot; index += 1) {
      const block = blocks[index];
      const used = taken.get(block.start) ?? [];
      for (const { at, length } of occurrences(block, item.quote)) {
        const end = at + length;
        if (used.some(([start, stop]) => at < stop && end > start)) continue;
        spot = {
          item,
          block: block.start,
          start: at,
          end,
          saved: saved.has(item.lemma.toLowerCase())
            || saved.has(item.quote.toLowerCase())
            || Boolean(item.lookedUp),
        };
        used.push([at, end]);
        taken.set(block.start, used);
        break;
      }
    }
    if (spot) placed.push(spot);
  }
  return placed;
}
