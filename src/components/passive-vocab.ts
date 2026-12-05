import { clampGloss } from "./vocab/gloss.ts";

export type PassiveVocabStyle = "ruby" | "margin";

/**
 * How much of a word's annotation survives on the page. This is the reading
 * side of the mastery engine: a word the reader keeps meeting without looking
 * up climbs a tier, and its annotation quietly steps back one stage. The
 * annotation is the progress bar — nobody has to open a statistics screen.
 *
 * - `definition` — the gloss itself, hanging off the word (ruby or margin).
 * - `marker` — a hairline dotted underline. Tap it to see the gloss.
 * - `none` — nothing at all; the word is done.
 */
export type PassiveVocabStage = "definition" | "marker" | "none";

/** The two stages that actually draw something. */
export type PassiveVocabVisibleStage = Exclude<PassiveVocabStage, "none">;

export interface PassiveVocabSettings {
  enabled: boolean;
  style: PassiveVocabStyle;
  /**
   * How many *definitions* one screen may show. Markers are deliberately not
   * capped: a dotted underline on a word the reader nearly knows costs almost
   * nothing, and capping it would mean stage two disappears the moment a page
   * happens to carry a few freshly-looked-up words.
   */
  limit: number;
}

export const PASSIVE_VOCAB_MIN_LIMIT = 1;
export const PASSIVE_VOCAB_MAX_LIMIT = 10;
export const PASSIVE_VOCAB_DEFAULT_LIMIT = 3;

export interface PassiveVocabCandidate {
  cfi: string;
  definition?: string | null;
  mastery?: string | null;
  /**
   * Which screen of the book this word lands on, as a zero-based column index
   * within its section. The limit is *per screen*, so this is what buckets the
   * competition: without it, three words anywhere in a 400-page book would use
   * up the whole allowance and every later page would show nothing.
   *
   * Optional because the caller may not have measured yet — an unmeasured word
   * falls into bucket 0, which degrades to the old single global cap rather
   * than to nothing.
   */
  screen?: number | null;
}

export interface PassiveVocabDomAnnotation {
  cfi: string;
  label: string;
  /** The saved word used to narrow a legacy sentence/passage CFI. */
  word?: string;
  /** Defaults to `definition` so a caller that has no mastery data still works. */
  stage?: PassiveVocabVisibleStage;
  /**
   * Whose gloss this is. `saved` (the default) is a word the reader looked up
   * and kept; `pregloss` is one Lantern annotated ahead of time. The two share
   * a position and a size and differ only in ink: a saved word's gloss sits on
   * a hairline dotted rule, a pregloss is one shade fainter and has no rule.
   */
  kind?: PassiveVocabGlossKind;
  /** Written on the wrapper as `data-pregloss` for whoever handles its tap. */
  data?: string;
}

export type PassiveVocabGlossKind = "saved" | "pregloss";

export interface PassiveVocabDomInstallOptions {
  doc: Document;
  annotations: Iterable<PassiveVocabDomAnnotation>;
  /** Resolves a stable EPUB CFI in this already-loaded Foliate document. */
  resolveRange: (cfi: string, word?: string) => Range | null | undefined;
  style: PassiveVocabStyle;
  /** A margin rail needs room; compact windows deliberately use ruby instead. */
  narrowViewport?: boolean;
  /** In a spread, annotations use the outside edge of their physical page. */
  spread?: boolean;
  /**
   * The reader's body line height (unitless). When given, every line is raised
   * to fit a gloss in the gap above it and glosses stop reserving room of
   * their own, so lines with and without a gloss are the same height. Set
   * while pregloss is on, where glosses arrive a chapter at a time and an
   * uneven page would jump as they do. Ruby style only.
   */
  uniformLineHeight?: number;
}

/**
 * Below this viewport width there is no room for a margin rail, so the margin
 * style falls back to ruby. Shared with the reader's resize path so a window
 * that crosses the line re-installs in the other style instead of keeping
 * whatever it happened to open at.
 */
export const PASSIVE_VOCAB_NARROW_VIEWPORT_WIDTH = 760;

export function isNarrowPassiveVocabViewport(width: number) {
  return width < PASSIVE_VOCAB_NARROW_VIEWPORT_WIDTH;
}

export const PASSIVE_VOCAB_SETTING_KEYS = [
  "passive_vocab_enabled",
  "passive_vocab_style",
  "passive_vocab_limit",
] as const;

export const PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE = "data-cfi-transparent";

export const PASSIVE_VOCAB_ROOT_ATTRIBUTE = "data-passive-vocab-root";
const PASSIVE_VOCAB_RAIL_ATTRIBUTE = "data-passive-vocab-margin-rail";
const PASSIVE_VOCAB_LABEL_ATTRIBUTE = "data-passive-vocab-margin-label";
const PASSIVE_VOCAB_RUBY_TEXT_ATTRIBUTE = "data-passive-vocab-ruby-text";
/**
 * Fraction of the base font size the gloss is drawn at; shared by CSS and the
 * measurer. Deliberately small: the gloss is there to be *available*, not to
 * compete with the sentence for the reader's eye.
 */
export const RUBY_GLOSS_SCALE = 0.5;
/** Line height of the gloss, as a multiple of its own font size. */
export const RUBY_GLOSS_LINE_HEIGHT = 1.1;
/**
 * Room reserved above the line for the gloss, in ems of the *base* font. It
 * only has to clear the gloss itself (`SCALE × LINE_HEIGHT` ≈ 0.55em) plus a
 * hair of air; anything more shows up as a visible gap in the paragraph and
 * makes an annotated line look like a section break.
 */
const RUBY_GLOSS_RESERVE = 0.72;
/**
 * The air between the gloss and the word it belongs to, in ems of the *gloss*
 * font. Kept deliberately tiny: the gloss has to read as belonging to the word
 * below it rather than to the line above, and the two gaps are competing —
 * whatever is left of the reserved strip is the gap on the other side.
 */
export const RUBY_GLOSS_GAP = 0.1;
const PASSIVE_VOCAB_OVERFLOW_ATTRIBUTE = "data-passive-vocab-margin-overflow";
const PASSIVE_VOCAB_MARKER_ATTRIBUTE = "data-passive-vocab-marker";
const PASSIVE_VOCAB_MARKER_LABEL_ATTRIBUTE = "data-passive-vocab-marker-label";
const PASSIVE_VOCAB_POPOVER_ATTRIBUTE = "data-passive-vocab-popover";
export const PASSIVE_VOCAB_STYLE_ATTRIBUTE = "data-passive-vocab-style";
/** Opaque payload a caller hangs on the wrapper (pregloss: what its card shows). */
const PASSIVE_VOCAB_DATA_ATTRIBUTE = "data-pregloss";
const PASSIVE_VOCAB_KIND_ATTRIBUTE = "data-passive-vocab-kind";
/**
 * Smallest the gloss may get, in CSS px. Half of an 18px body is 9px, which a
 * Retina Mac renders cleanly and a 1080p Windows screen turns into a smudge —
 * Chinese glyphs need the extra pixels more than Latin ones do.
 */
export const RUBY_GLOSS_MIN_PX = 10.5;
/**
 * Room reserved above the word at the floor size: the floor gloss's own line
 * box plus its gap, rounded up. Below ~18px body text the em-based reserve
 * would be smaller than a floored gloss and the gloss would touch the line above.
 */
const RUBY_GLOSS_MIN_RESERVE_PX = 13;

/** Clamps a stored or stepped value into the range the settings screen offers. */
export function clampPassiveVocabLimit(value: number) {
  if (!Number.isFinite(value)) return PASSIVE_VOCAB_DEFAULT_LIMIT;
  return Math.min(PASSIVE_VOCAB_MAX_LIMIT, Math.max(PASSIVE_VOCAB_MIN_LIMIT, Math.round(value)));
}

export function parsePassiveVocabSettings(settings: Record<string, string>): PassiveVocabSettings {
  const stored = settings.passive_vocab_limit;
  return {
    // On unless it has been switched off. This is a study reader: a reader who
    // has never opened the settings should still see the help, and the row that
    // was never written is exactly that reader.
    enabled: settings.passive_vocab_enabled !== "false",
    style: settings.passive_vocab_style === "margin" ? "margin" : "ruby",
    limit: stored ? clampPassiveVocabLimit(Number(stored)) : PASSIVE_VOCAB_DEFAULT_LIMIT,
  };
}

/**
 * The text drawn above the word.
 *
 * The ceiling is the same one every save path clamps to, measured in display
 * columns rather than characters: a flat 16-character cut truncated "逐渐向某处
 * 移动" to nothing useful while letting a much wider Latin string through. Rows
 * written by the current save path arrive short and pass through untouched;
 * the clamp only ever fires on a legacy blob the backfill has not reached yet.
 */
export function passiveVocabLabel(definition: string | null | undefined) {
  return clampGloss((definition ?? "").replace(/\s+/g, " ").trim());
}

/**
 * Which of the three stages a word is in, read straight off its mastery tier.
 * A word with no tier yet is treated as new — it has just been saved, which is
 * exactly when its definition is worth the most.
 */
export function passiveVocabStage(mastery: string | null | undefined): PassiveVocabStage {
  if (mastery === "mastered") return "none";
  if (mastery === "familiar") return "marker";
  return "definition";
}

/**
 * A predictable teaching order within the definition stage: words in active
 * learning come first, then unseen words. CFI breaks ties so the same page
 * always annotates the same words instead of shuffling on every turn.
 */
export function passiveVocabLearningPriority(word: Pick<PassiveVocabCandidate, "mastery" | "cfi">) {
  if (word.mastery === "learning") return 0;
  if (word.mastery === "new" || !word.mastery) return 1;
  return 2;
}

/**
 * Works out what each saved word does on the page. Returns only the words that
 * draw something, keyed by CFI.
 *
 * The limit is a cap on definitions, and words past it show *nothing* rather
 * than falling back to a marker — a marker means "you nearly know this", so
 * hanging one on a word the reader just looked up would be a lie about their
 * own progress.
 *
 * The cap is applied **per screen**, not across the whole input. The setting
 * reads "how many definitions one screen may show", and it used to be handed
 * the entire book's vocabulary in one call — so the first three words in the
 * book took the whole allowance and nothing else was ever glossed again.
 * Words carrying no `screen` all share bucket 0, which is exactly the old
 * behaviour and is what the settings preview and the unit tests below rely on.
 */
export function selectPassiveVocab<T extends PassiveVocabCandidate>(
  words: Iterable<T>,
  limit: number,
) {
  const stages = new Map<string, PassiveVocabVisibleStage>();
  const byScreen = new Map<number, T[]>();
  for (const word of words) {
    if (!word.cfi || !passiveVocabLabel(word.definition)) continue;
    const stage = passiveVocabStage(word.mastery);
    if (stage === "none") continue;
    // Markers are uncapped, so they never need bucketing.
    if (stage === "marker") {
      stages.set(word.cfi, "marker");
      continue;
    }
    const screen = Number.isFinite(word.screen) ? Number(word.screen) : 0;
    const bucket = byScreen.get(screen);
    if (bucket) bucket.push(word);
    else byScreen.set(screen, [word]);
  }
  const perScreen = Math.max(0, clampPassiveVocabLimit(limit));
  for (const bucket of byScreen.values()) {
    bucket.sort((left, right) => (
      passiveVocabLearningPriority(left) - passiveVocabLearningPriority(right)
      || left.cfi.localeCompare(right.cfi)
    ));
    for (const word of bucket.slice(0, perScreen)) stages.set(word.cfi, "definition");
  }
  return stages;
}

/** A gloss's measured box, in the content document's viewport coordinates. */
export interface PassiveVocabGlossBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * How far right each gloss has to move so it stops sitting on its neighbour.
 *
 * A gloss is centred on its word and allowed to be wider than it, so two
 * annotated words close together on the same line overlap. Boxes are grouped
 * into rows by vertical overlap — the only reliable way to tell "same line"
 * apart from "the line below" without knowing the line height — then each row
 * is swept left to right, nudging any box that starts before the previous one
 * ended.
 *
 * Pure and index-aligned with its input: `shifts[i]` belongs to `boxes[i]`. A
 * box with a non-finite coordinate (a document mid-teardown, a fake DOM that
 * does not measure) is skipped, gets a shift of 0, and does not push anything.
 */
export function passiveVocabGlossShifts(boxes: readonly PassiveVocabGlossBox[], gap = 4) {
  const shifts = new Array<number>(boxes.length).fill(0);
  const usable = boxes
    .map((box, index) => ({ box, index }))
    .filter(({ box }) => (
      Number.isFinite(box.left) && Number.isFinite(box.right)
      && Number.isFinite(box.top) && Number.isFinite(box.bottom)
    ));
  if (usable.length < 2) return shifts;

  usable.sort((left, right) => left.box.top - right.box.top || left.box.left - right.box.left);
  const rows: { top: number; bottom: number; items: typeof usable }[] = [];
  for (const entry of usable) {
    const row = rows[rows.length - 1];
    // Any vertical overlap at all means the same visual line: glosses on one
    // line share a baseline, and the next line's boxes start below this one's.
    if (row && entry.box.top < row.bottom && entry.box.bottom > row.top) {
      row.items.push(entry);
      row.top = Math.min(row.top, entry.box.top);
      row.bottom = Math.max(row.bottom, entry.box.bottom);
    } else {
      rows.push({ top: entry.box.top, bottom: entry.box.bottom, items: [entry] });
    }
  }

  for (const row of rows) {
    row.items.sort((left, right) => left.box.left - right.box.left);
    let occupiedRight = -Infinity;
    for (const { box, index } of row.items) {
      const shift = Math.max(0, occupiedRight + gap - box.left);
      shifts[index] = shift;
      occupiedRight = box.right + shift;
    }
  }
  return shifts;
}

export interface PassiveVocabSettingsMutation {
  previous: PassiveVocabSettings;
  next: PassiveVocabSettings;
  values: Record<(typeof PASSIVE_VOCAB_SETTING_KEYS)[number], string>;
}

/** Pure optimistic-save state transition; callers can safely roll back only their own failed write. */
export function updatePassiveVocabSettings(
  previous: PassiveVocabSettings,
  patch: Partial<PassiveVocabSettings>,
): PassiveVocabSettingsMutation {
  const next = { ...previous, ...patch };
  if (patch.limit !== undefined) next.limit = clampPassiveVocabLimit(patch.limit);
  return {
    previous,
    next,
    values: {
      passive_vocab_enabled: String(next.enabled),
      passive_vocab_style: next.style,
      passive_vocab_limit: String(next.limit),
    },
  };
}

/** One piece of the state summary; `count` is present only where a number is interpolated. */
export interface PassiveVocabSummaryPart {
  key: string;
  count?: number;
}

/**
 * The one-line state summary shown under the master switch, as the i18n parts
 * that make it up. Off is a single part on its own — a summary that still
 * listed a style and a limit would read as if the feature were running.
 */
export function passiveVocabSummaryParts(value: PassiveVocabSettings): PassiveVocabSummaryPart[] {
  if (!value.enabled) return [{ key: "settings.passiveVocab.summaryOff" }];
  return [
    { key: "settings.passiveVocab.summaryOn" },
    { key: value.style === "margin" ? "settings.passiveVocab.styleMargin" : "settings.passiveVocab.styleRuby" },
    { key: "settings.passiveVocab.summaryLimit", count: value.limit },
  ];
}

export function formatPassiveVocabSummary(
  value: PassiveVocabSettings,
  translate: (key: string, params?: { count: number }) => string,
) {
  return passiveVocabSummaryParts(value)
    .map((part) => (part.count === undefined ? translate(part.key) : translate(part.key, { count: part.count })))
    .join(" · ");
}

export function rollbackPassiveVocabSettings(
  current: PassiveVocabSettings,
  mutation: PassiveVocabSettingsMutation,
) {
  return current.enabled === mutation.next.enabled
    && current.style === mutation.next.style
    && current.limit === mutation.next.limit
    ? mutation.previous
    : current;
}

function idForAnnotation(index: number) {
  return `lantern-passive-vocab-${index}`;
}

function transparentWrapper(doc: Document, range: Range, tag: "ruby" | "span") {
  const wrapper = doc.createElement(tag);
  wrapper.setAttribute(PASSIVE_VOCAB_ROOT_ATTRIBUTE, "");
  wrapper.setAttribute(PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE, "");
  const contents = range.extractContents();
  wrapper.append(contents);
  range.insertNode(wrapper);
  return wrapper;
}

/**
 * The gloss is a `::before` fed by an attribute, not a child node.
 *
 * It used to be a real `<rt>`, and that is what painted a stray rule above
 * every annotated word: the正文 markers are drawn from the CFI range's
 * `getClientRects()`, and an `<rt>` inside the wrapper is inside that range —
 * one word came back as three rectangles (the word, plus two for the gloss),
 * so the marker was stroked under the gloss as well. Measured in Chromium: 3
 * rects with the node, 1 without it. A pseudo-element generates a box but no
 * node, so the range sees the word and nothing else.
 *
 * Returns the wrapper (not the gloss) because that is now the only element
 * there is — `spreadGlosses` measures the pseudo through it.
 */
function installRuby(doc: Document, range: Range, label: string, kind: PassiveVocabGlossKind, data?: string) {
  const ruby = transparentWrapper(doc, range, "ruby");
  if (data) ruby.setAttribute(PASSIVE_VOCAB_DATA_ATTRIBUTE, data);
  ruby.className = "lantern-passive-vocab-ruby";
  ruby.setAttribute(PASSIVE_VOCAB_RUBY_TEXT_ATTRIBUTE, label);
  ruby.setAttribute(PASSIVE_VOCAB_KIND_ATTRIBUTE, kind);
  return ruby;
}

/** The gloss's font size in px for a given body size, floor included. */
export function passiveVocabGlossFontPx(basePx: number) {
  return Math.max(RUBY_GLOSS_MIN_PX, basePx * RUBY_GLOSS_SCALE);
}

/**
 * Takes the gloss out of ruby layout altogether.
 *
 * Native `<rt>` is sized and clipped to its base, so "逐渐向某处移动" over a
 * five-letter word was cut off mid-character — and the exact behaviour differs
 * between WebKit and Chromium, which this app ships on both of. Absolutely
 * positioning the annotation inside a relatively-positioned inline-block base
 * makes it free of the base's width in every engine.
 *
 * Two details are load-bearing and were both wrong before:
 *
 *  - **`margin-top`, not `padding-top`.** Either one reserves the line-box room
 *    that native ruby would have taken (an atomic inline box contributes its
 *    *margin* box to line height, CSS 2.1 §10.8) — measured, a paragraph is
 *    131px tall with either. But padding is inside the border box, so the word's
 *    own rectangle grew by the reserved strip upwards, and every marker drawn from that
 *    rectangle floated a line above the word it belonged to.
 *  - **`bottom: 100%`, not `top: 0`.** With `top: 0` the gloss pinned itself to
 *    the top of the reserved strip, i.e. against the *previous* line; anchoring
 *    it to the bottom of the strip puts it just above its own word, which is
 *    where a reader looks for it.
 *  - **`line-height: 1` on the wrapper.** An inline-block's border box is its
 *    own line box, so at the reader's line height (1.6–1.7) it stood ~0.3em
 *    taller than the word on each side — and `bottom: 100%` anchors to that
 *    box, not to the letters. The gloss ended up further from its own word
 *    than from the line above it, which reads as belonging to the wrong line.
 *    Measured at 19px/1.6: the box shrinks 30px → 19px, pulling the gloss 5.7px
 *    down onto its word. The word itself does not move — an inline-block sits
 *    on the baseline, and only the empty half-leading around it goes away.
 *
 * `--lantern-passive-vocab-shift` is the horizontal nudge that keeps two
 * glosses on the same line off each other; it defaults to zero, so a document
 * that is never measured still renders centred.
 */
function rubyStyleSheet(doc: Document) {
  const style = doc.createElement("style");
  style.setAttribute(PASSIVE_VOCAB_STYLE_ATTRIBUTE, "");
  style.setAttribute("data-passive-vocab-sheet", "ruby");
  style.textContent = passiveVocabRubyCss();
  return style;
}

/**
 * The ruby gloss rules on their own, for a reader that renders its glosses
 * itself (the plain-text book renders them with React rather than wrapping
 * the DOM afterwards). Every rule is keyed on the wrapper's own attributes,
 * so it touches nothing else on the page it lands in.
 */
export function passiveVocabRubyCss() {
  return `
    ruby[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}] {
      display: inline-block;
      position: relative;
      margin-top: max(${RUBY_GLOSS_RESERVE}em, ${RUBY_GLOSS_MIN_RESERVE_PX}px);
      line-height: 1;
      text-indent: 0;
      ruby-position: over;
    }
    ruby[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}]::before {
      content: attr(${PASSIVE_VOCAB_RUBY_TEXT_ATTRIBUTE});
      position: absolute;
      bottom: calc(100% + ${RUBY_GLOSS_GAP}em);
      left: 50%;
      transform: translateX(calc(-50% + var(--lantern-passive-vocab-shift, 0px)));
      white-space: nowrap;
      text-indent: 0;
      color: inherit;
      opacity: .55;
      font: 400 max(${RUBY_GLOSS_MIN_PX}px, ${RUBY_GLOSS_SCALE}em)/${RUBY_GLOSS_LINE_HEIGHT} system-ui, sans-serif;
      pointer-events: none;
      -webkit-user-select: none;
      user-select: none;
    }
    ruby[${PASSIVE_VOCAB_KIND_ATTRIBUTE}="saved"] {
      border-bottom: 1px dotted currentColor;
      border-bottom-color: color-mix(in srgb, currentColor 45%, transparent);
    }
    ruby[${PASSIVE_VOCAB_KIND_ATTRIBUTE}="pregloss"]::before {
      opacity: .38;
    }
  `;
}

/**
 * Nudge glosses that would sit on top of each other. Measured once, after every
 * annotation in the document is in place — measuring as each one is inserted
 * would read positions that the next insertion invalidates.
 */
export function spreadGlosses(wrappers: HTMLElement[]) {
  if (wrappers.length < 2) {
    // Nothing left to keep apart: a gloss that lost its neighbour re-centres.
    for (const wrapper of wrappers) {
      if (wrapper.style.getPropertyValue("--lantern-passive-vocab-shift")) {
        wrapper.style.removeProperty("--lantern-passive-vocab-shift");
      }
    }
    return;
  }
  let boxes: PassiveVocabGlossBox[];
  try {
    boxes = glossBoxes(wrappers);
  } catch {
    // Nothing to measure against (a torn-down document); centred is fine.
    return;
  }
  const shifts = passiveVocabGlossShifts(boxes);
  // The only write after the measurement, and it feeds a transform: it needs
  // no new layout. A gloss whose nudge did not change is not touched, so a
  // lookup restyles only the line it changed.
  shifts.forEach((shift, index) => {
    const value = shift > 0 ? `${Math.round(shift)}px` : "";
    const style = wrappers[index].style;
    if (style.getPropertyValue("--lantern-passive-vocab-shift") === value) return;
    if (value) style.setProperty("--lantern-passive-vocab-shift", value);
    else style.removeProperty("--lantern-passive-vocab-shift");
  });
}

/**
 * Where each gloss lands, without a node to ask.
 *
 * The gloss is a pseudo-element, so it has no `getBoundingClientRect`. Its
 * width is still readable through `getComputedStyle(el, "::before")` in both
 * engines this app ships on; when that returns something unusable (`auto`, or
 * a DOM that does not lay out at all), the text is measured in a throwaway span
 * carrying the same font instead — a wrong width here would silently stop
 * `passiveVocabGlossShifts` from separating neighbours, and glosses drawn on
 * top of each other are worse than one extra reflow.
 *
 * Every throwaway span goes in before anything is measured and comes out after:
 * adding one, measuring it and taking it out again for each gloss made the
 * browser lay the whole chapter out once per gloss.
 *
 * Vertically the box is the strip directly above the word, which is all the
 * row-grouping in `passiveVocabGlossShifts` needs: two glosses on one line
 * share a wrapper top, and the next line's is a full line lower.
 */
function glossBoxes(wrappers: HTMLElement[]): PassiveVocabGlossBox[] {
  // Styles are all read before the first span goes in: a span added between
  // two style reads makes the second one recompute the chapter's styles.
  const styles = wrappers.map((wrapper) => {
    const view = wrapper.ownerDocument.defaultView;
    const base = view ? parseFloat(view.getComputedStyle(wrapper).fontSize) : NaN;
    const fontSize = Number.isFinite(base) ? passiveVocabGlossFontPx(base) : 0;
    const width = view ? parseFloat(view.getComputedStyle(wrapper, "::before").width) : NaN;
    return { fontSize, width, probe: null as HTMLElement | null };
  });
  styles.forEach((style, index) => {
    if (Number.isFinite(style.width)) return;
    const label = wrappers[index].getAttribute(PASSIVE_VOCAB_RUBY_TEXT_ATTRIBUTE) ?? "";
    style.probe = glossTextProbe(wrappers[index].ownerDocument, label, style.fontSize);
  });
  try {
    return wrappers.map((wrapper, index) => {
      const { fontSize, probe } = styles[index];
      const rect = wrapper.getBoundingClientRect();
      const centre = (rect.left + rect.right) / 2;
      const width = probe ? probe.getBoundingClientRect().width : styles[index].width;
      const height = fontSize * RUBY_GLOSS_LINE_HEIGHT;
      return {
        left: centre - width / 2,
        right: centre + width / 2,
        top: rect.top - height,
        bottom: rect.top,
      };
    });
  } finally {
    for (const { probe } of styles) probe?.remove();
  }
}

/** Last-resort width for a gloss, in the same font the `::before` rule sets. */
function glossTextProbe(doc: Document, label: string, fontSize: number) {
  const probe = doc.createElement("span");
  probe.textContent = label;
  Object.assign(probe.style, {
    position: "absolute",
    visibility: "hidden",
    whiteSpace: "nowrap",
    font: `400 ${fontSize}px/${RUBY_GLOSS_LINE_HEIGHT} system-ui, sans-serif`,
  });
  doc.body.append(probe);
  return probe;
}

/**
 * Stage two: the word keeps its own ink and gains a hairline dotted rule. The
 * gloss rides along in an attribute rather than in the DOM, so the paragraph's
 * text — and therefore every CFI resolved against it — is byte-for-byte what
 * the book shipped.
 */
function installMarker(doc: Document, range: Range, label: string) {
  const marker = transparentWrapper(doc, range, "span");
  marker.setAttribute(PASSIVE_VOCAB_MARKER_ATTRIBUTE, "");
  marker.setAttribute(PASSIVE_VOCAB_MARKER_LABEL_ATTRIBUTE, label);
  marker.setAttribute("role", "button");
  marker.setAttribute("tabindex", "0");
  marker.setAttribute("aria-expanded", "false");
  // The word itself is inside the wrapper, and `role="button"` would otherwise
  // hide it from assistive tech; naming the button "<word> — <gloss>" keeps
  // both readable without adding a node to the paragraph.
  const text = (marker.textContent ?? "").trim();
  marker.setAttribute("aria-label", text ? `${text} — ${label}` : label);
  return marker;
}

function markerStyleSheet(doc: Document) {
  const style = doc.createElement("style");
  style.setAttribute(PASSIVE_VOCAB_STYLE_ATTRIBUTE, "");
  style.setAttribute("data-passive-vocab-sheet", "marker");
  // Host CSS cannot reach inside a section document's iframe, so the rules ship
  // as a sheet in the document they target. `currentColor` throughout: the
  // reader has five paper themes, and a fixed grey is wrong in at least three.
  style.textContent = `
    [${PASSIVE_VOCAB_MARKER_ATTRIBUTE}] {
      border-bottom: 1px dotted currentColor;
      border-bottom-color: color-mix(in srgb, currentColor 45%, transparent);
      cursor: pointer;
    }
    [${PASSIVE_VOCAB_MARKER_ATTRIBUTE}]:focus-visible {
      outline: 1px dotted currentColor;
      outline-offset: 2px;
    }
    [${PASSIVE_VOCAB_POPOVER_ATTRIBUTE}] {
      position: fixed;
      /* design-exempt: inside the book's own page (an iframe), not an app layer */
      z-index: 4;
      max-width: 15em;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
      background: var(--lantern-passive-vocab-paper, #fff);
      color: currentColor;
      font: 500 0.72em/1.3 system-ui, sans-serif;
      box-shadow: 0 6px 18px rgba(0, 0, 0, .16);
      overflow-wrap: anywhere;
      pointer-events: none;
    }
  `;
  return style;
}

/** The theme's actual paper colour, so the popover never floats on transparent. */
function paperColor(doc: Document) {
  try {
    const view = doc.defaultView;
    if (!view?.getComputedStyle) return "#fff";
    for (const element of [doc.body, doc.documentElement]) {
      const background = element && view.getComputedStyle(element).backgroundColor;
      if (background && background !== "transparent" && !/,\s*0\)$/.test(background)) return background;
    }
  } catch {
    // A document torn down mid-click; the fallback is still a readable chip.
  }
  return "#fff";
}

function closeMarkerPopover(doc: Document) {
  doc.querySelectorAll(`[${PASSIVE_VOCAB_POPOVER_ATTRIBUTE}]`).forEach((node) => node.remove());
  doc.querySelectorAll(`[${PASSIVE_VOCAB_MARKER_ATTRIBUTE}][aria-expanded="true"]`)
    .forEach((node) => node.setAttribute("aria-expanded", "false"));
}

function openMarkerPopover(doc: Document, marker: Element) {
  const label = marker.getAttribute(PASSIVE_VOCAB_MARKER_LABEL_ATTRIBUTE);
  if (!label) return;
  const rect = marker.getBoundingClientRect();
  const popover = doc.createElement("span");
  popover.setAttribute(PASSIVE_VOCAB_POPOVER_ATTRIBUTE, "");
  popover.setAttribute("role", "tooltip");
  popover.textContent = label;
  popover.style.setProperty("--lantern-passive-vocab-paper", paperColor(doc));
  doc.body.append(popover);
  const height = popover.getBoundingClientRect().height || 22;
  // Above the word by default, below it when the word sits at the very top of
  // the page and there is no room left over it.
  const above = rect.top - height - 6;
  popover.style.top = `${Math.round(above >= 4 ? above : rect.bottom + 6)}px`;
  popover.style.left = `${Math.round(Math.max(4, rect.left))}px`;
  marker.setAttribute("aria-expanded", "true");
}

function toggleMarkerPopover(doc: Document, marker: Element) {
  const wasOpen = marker.getAttribute("aria-expanded") === "true";
  // Always close first: only one gloss is ever on screen, so opening a second
  // marker puts the first one away rather than stacking two chips.
  closeMarkerPopover(doc);
  if (!wasOpen) openMarkerPopover(doc, marker);
}

/**
 * Per-document teardown for the marker listeners. Kept in a WeakMap rather than
 * on the returned cleanup closure because the reader also calls
 * `cleanupPassiveVocabAnnotations(doc)` directly, and that path has to unhook
 * the listeners too or every re-install would leave another pair behind.
 */
const markerTeardowns = new WeakMap<Document, () => void>();

function installMarkerBehaviour(doc: Document) {
  markerTeardowns.get(doc)?.();
  doc.head?.append(markerStyleSheet(doc));

  const findMarker = (target: EventTarget | null) => {
    const node = target as Element | null;
    return typeof node?.closest === "function"
      ? node.closest(`[${PASSIVE_VOCAB_MARKER_ATTRIBUTE}]`)
      : null;
  };

  // Capture phase, so a tap on a marker is consumed before Foliate's own
  // click handling turns the page out from under the gloss.
  const onClick = (event: Event) => {
    const marker = findMarker(event.target);
    if (!marker) {
      closeMarkerPopover(doc);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    toggleMarkerPopover(doc, marker);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      closeMarkerPopover(doc);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    const marker = findMarker(event.target);
    if (!marker) return;
    event.preventDefault();
    event.stopPropagation();
    toggleMarkerPopover(doc, marker);
  };

  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKeyDown, true);
  markerTeardowns.set(doc, () => {
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    markerTeardowns.delete(doc);
  });
}

function railSide(
  rect: DOMRect,
  doc: Document,
  spread: boolean,
  occupiedBottom: Map<"left" | "right", number>,
) {
  if (spread) {
    // The two physical pages in Foliate's spread share one viewport, side by
    // side. Whichever half the word's rect falls in is its physical page;
    // the far edge of that half is the page's outside rail.
    const viewport = doc.defaultView?.innerWidth ?? doc.documentElement.clientWidth;
    return rect.left + rect.width / 2 < viewport / 2 ? "left" : "right";
  }
  // A single page has only one outside edge, so there is no page geometry to
  // split on. Instead balance load: send each new note to whichever rail has
  // accumulated less content so far, keeping both margins evenly filled.
  const left = occupiedBottom.get("left") ?? 0;
  const right = occupiedBottom.get("right") ?? 0;
  return left <= right ? "left" : "right";
}

function styleMarginRail(rail: HTMLElement, side: "left" | "right") {
  Object.assign(rail.style, {
    position: "fixed",
    top: "0",
    bottom: "0",
    width: "min(18vw, 176px)",
    pointerEvents: "none",
    zIndex: "2",
  });
  rail.style.left = side === "left" ? "0" : "";
  rail.style.right = side === "right" ? "0" : "";
}

function installMargin(
  doc: Document,
  range: Range,
  label: string,
  kind: PassiveVocabGlossKind,
  id: string,
  rails: Map<"left" | "right", HTMLElement>,
  occupiedBottom: Map<"left" | "right", number>,
  overflow: Map<"left" | "right", number>,
  spread: boolean,
  data?: string,
) {
  const rect = range.getBoundingClientRect();
  const side = railSide(rect, doc, spread, occupiedBottom);
  const viewportHeight = doc.defaultView?.innerHeight ?? doc.documentElement.clientHeight;
  const top = Math.max(rect.top, occupiedBottom.get(side) ?? 4);
  // A note placed at or past the bottom edge would be invisible; count it as
  // dropped instead of silently rendering off-page.
  if (top >= viewportHeight - 4) {
    overflow.set(side, (overflow.get(side) ?? 0) + 1);
    return;
  }
  let rail = rails.get(side);
  if (!rail) {
    rail = doc.createElement("aside");
    rail.setAttribute(PASSIVE_VOCAB_RAIL_ATTRIBUTE, side);
    styleMarginRail(rail, side);
    doc.body.append(rail);
    rails.set(side, rail);
  }
  const wrapper = transparentWrapper(doc, range, "span");
  wrapper.className = "lantern-passive-vocab-anchor";
  wrapper.setAttribute(PASSIVE_VOCAB_KIND_ATTRIBUTE, kind);
  if (data) wrapper.setAttribute(PASSIVE_VOCAB_DATA_ATTRIBUTE, data);
  wrapper.setAttribute("aria-describedby", id);
  if (kind === "saved") {
    wrapper.style.borderBottom = "1px dotted color-mix(in srgb, currentColor 45%, transparent)";
  }
  const note = doc.createElement("span");
  note.id = id;
  note.setAttribute(PASSIVE_VOCAB_LABEL_ATTRIBUTE, "");
  note.setAttribute(PASSIVE_VOCAB_KIND_ATTRIBUTE, kind);
  note.setAttribute("role", "note");
  note.textContent = label;
  Object.assign(note.style, {
    position: "absolute",
    top: `${Math.round(top)}px`,
    left: "6px",
    right: "6px",
    // Inherits the reader theme's text colour, same as the ruby branch,
    // instead of a colour fixed to the light "paper" theme.
    color: "inherit",
    opacity: kind === "pregloss" ? "0.6" : "",
    font: "500 0.72em/1.25 system-ui, sans-serif",
    overflowWrap: "anywhere",
  });
  rail.append(note);
  // ScrollHeight reflects a wrapped definition, avoiding overlap on the rail.
  occupiedBottom.set(side, top + Math.max(note.getBoundingClientRect().height, note.scrollHeight, 16) + 5);
}

function installMarginOverflowBadges(
  doc: Document,
  rails: Map<"left" | "right", HTMLElement>,
  overflow: Map<"left" | "right", number>,
) {
  for (const [side, count] of overflow) {
    if (count <= 0) continue;
    let rail = rails.get(side);
    if (!rail) {
      rail = doc.createElement("aside");
      rail.setAttribute(PASSIVE_VOCAB_RAIL_ATTRIBUTE, side);
      styleMarginRail(rail, side);
      doc.body.append(rail);
      rails.set(side, rail);
    }
    const badge = doc.createElement("span");
    badge.setAttribute(PASSIVE_VOCAB_OVERFLOW_ATTRIBUTE, "");
    badge.setAttribute("aria-hidden", "true");
    badge.textContent = `+${count}`;
    Object.assign(badge.style, {
      position: "absolute",
      bottom: "6px",
      left: side === "left" ? "6px" : "",
      right: side === "right" ? "6px" : "",
      color: "inherit",
      opacity: "0.7",
      font: "600 0.72em/1 system-ui, sans-serif",
    });
    rail.append(badge);
  }
}

/**
 * Installs real, layout-participating vocabulary annotations into one Foliate
 * content document. All wrappers are CFI-transparent, so saved locations keep
 * resolving after annotations are added or removed. Call the returned cleanup
 * before the document is discarded or before reapplying a changed selection.
 */
/**
 * What an in-text install put where, per document, for `updatePassiveVocabAnnotations`.
 * Margin installs are not recorded: a rail note's place depends on every note
 * above it, so they are only ever installed whole.
 */
const installedAnnotations = new WeakMap<Document, Map<string, { key: string; wrapper: HTMLElement }>>();

function annotationKey(annotation: PassiveVocabDomAnnotation) {
  return JSON.stringify([
    annotation.stage ?? "definition",
    annotation.kind ?? "saved",
    annotation.label,
    annotation.word ?? "",
    annotation.data ?? "",
  ]);
}

export function installPassiveVocabAnnotations(options: PassiveVocabDomInstallOptions) {
  const { doc, annotations, resolveRange, spread = false } = options;
  cleanupPassiveVocabAnnotations(doc);
  const useMargin = options.style === "margin" && !options.narrowViewport;
  const record = new Map<string, { key: string; wrapper: HTMLElement }>();
  const rails = new Map<"left" | "right", HTMLElement>();
  const occupiedBottom = new Map<"left" | "right", number>();
  const overflow = new Map<"left" | "right", number>();
  let index = 0;
  let markers = 0;
  const rubies: HTMLElement[] = [];
  for (const annotation of annotations) {
    const range = resolveRange(annotation.cfi, annotation.word);
    if (!range || range.collapsed || !annotation.label) continue;
    const kind = annotation.kind ?? "saved";
    try {
      if (annotation.stage === "marker") {
        record.set(annotation.cfi, { key: annotationKey(annotation), wrapper: installMarker(doc, range, annotation.label) });
        markers += 1;
      } else if (useMargin) {
        installMargin(doc, range, annotation.label, kind, idForAnnotation(index), rails, occupiedBottom, overflow, spread, annotation.data);
        index += 1;
      } else {
        const ruby = installRuby(doc, range, annotation.label, kind, annotation.data);
        record.set(annotation.cfi, { key: annotationKey(annotation), wrapper: ruby });
        rubies.push(ruby);
        index += 1;
      }
    } catch {
      // A malformed CFI or a partially-unwrappable range must never block the
      // rest of the reader's document from loading.
    }
  }
  if (useMargin) installMarginOverflowBadges(doc, rails, overflow);
  if (!useMargin && options.uniformLineHeight) {
    doc.head?.append(uniformLineHeightSheet(doc, options.uniformLineHeight));
  }
  // Same deal as the marker sheet: only pages that actually hang a gloss pay
  // for the rules.
  if (rubies.length > 0) {
    doc.head?.append(rubyStyleSheet(doc));
    spreadGlosses(rubies);
  }
  // Only pay for the stylesheet and the two listeners on pages that actually
  // carry a marker.
  if (markers > 0) installMarkerBehaviour(doc);
  if (!useMargin && !options.uniformLineHeight) installedAnnotations.set(doc, record);
  return () => cleanupPassiveVocabAnnotations(doc);
}

/**
 * Brings an in-text install to `annotations` by unwrapping only the glosses
 * that went or changed and wrapping only the ones that came, then spacing the
 * glosses out again. What it leaves is what `installPassiveVocabAnnotations`
 * would leave for the same list. Returns false, having touched nothing, when
 * the document's current install cannot be updated in place (none recorded, a
 * margin install, uniform line height): the caller installs whole instead.
 */
export function updatePassiveVocabAnnotations(options: PassiveVocabDomInstallOptions): boolean {
  const { doc, annotations, resolveRange } = options;
  const record = installedAnnotations.get(doc);
  const useMargin = options.style === "margin" && !options.narrowViewport;
  if (!record || useMargin || options.uniformLineHeight) return false;
  const wanted = new Map<string, PassiveVocabDomAnnotation>();
  for (const annotation of annotations) {
    if (annotation.label && !wanted.has(annotation.cfi)) wanted.set(annotation.cfi, annotation);
  }
  const gone: HTMLElement[] = [];
  for (const [cfi, installed] of record) {
    const next = wanted.get(cfi);
    if (next && annotationKey(next) === installed.key && installed.wrapper.isConnected) continue;
    gone.push(installed.wrapper);
    record.delete(cfi);
  }
  if (gone.length > 0) closeMarkerPopover(doc);
  for (const wrapper of gone) {
    const content = doc.createDocumentFragment();
    content.append(...wrapper.childNodes);
    wrapper.replaceWith(content);
  }
  let added = false;
  for (const [cfi, annotation] of wanted) {
    if (record.has(cfi)) continue;
    const range = resolveRange(annotation.cfi, annotation.word);
    if (!range || range.collapsed) continue;
    try {
      const wrapper = annotation.stage === "marker"
        ? installMarker(doc, range, annotation.label)
        : installRuby(doc, range, annotation.label, annotation.kind ?? "saved", annotation.data);
      record.set(cfi, { key: annotationKey(annotation), wrapper });
      added = true;
    } catch {
      // Same as a whole install: one bad range never blocks the rest.
    }
  }
  if (gone.length === 0 && !added) return true;
  const rubies = [...record.values()].map((entry) => entry.wrapper).filter((wrapper) => wrapper.localName === "ruby");
  const markers = record.size - rubies.length;
  const rubySheet = doc.querySelector(`style[${PASSIVE_VOCAB_STYLE_ATTRIBUTE}=""][data-passive-vocab-sheet="ruby"]`);
  if (rubies.length > 0 && !rubySheet) doc.head?.append(rubyStyleSheet(doc));
  if (rubies.length === 0) rubySheet?.remove();
  if (markers > 0 && !markerTeardowns.has(doc)) installMarkerBehaviour(doc);
  if (markers === 0 && markerTeardowns.has(doc)) {
    markerTeardowns.get(doc)?.();
    doc.querySelector(`style[data-passive-vocab-sheet="marker"]`)?.remove();
  }
  // A neighbour that came or went changes every shift on its line;
  // `spreadGlosses` measures without the shifts (they only move the gloss
  // sideways) and rewrites just the ones that changed.
  spreadGlosses(rubies);
  return true;
}

/**
 * The line height that fits a gloss between two lines: the gloss
 * (`max(10.5px, .5em)` at line height 1.1) plus its gap needs about
 * `0.65em + 12.5px` over the ~1.15em glyph box, i.e. `1.35em + 13px` with a
 * little air — 2.03 at 19px, 2.28 at 14px. Never lower than the reader's own.
 */
export function uniformGlossLineHeight(baseLineHeight: number) {
  return `max(${baseLineHeight}em, calc(1.35em + 13px))`;
}

function uniformLineHeightSheet(doc: Document, baseLineHeight: number) {
  const style = doc.createElement("style");
  style.setAttribute(PASSIVE_VOCAB_STYLE_ATTRIBUTE, "uniform");
  const lineHeight = uniformGlossLineHeight(baseLineHeight);
  // `html` in the selector outranks the reader stylesheet's bare `p` etc.,
  // which also use !important.
  style.textContent = `
    html body, html :is(p, span, div, li, td, th, blockquote, h1, h2, h3, h4, h5, h6) {
      line-height: ${lineHeight} !important;
    }
    html ruby[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}] {
      margin-top: 0;
    }
  `;
  return style;
}

/** Remove all injected notes and restore each annotation's original content. */
export function cleanupPassiveVocabAnnotations(doc: Document) {
  installedAnnotations.delete(doc);
  markerTeardowns.get(doc)?.();
  doc.querySelectorAll<HTMLElement>(`[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}]`).forEach((wrapper) => {
    // Every wrapper holds nothing but the book's own nodes — the ruby gloss is
    // a pseudo-element and the margin note lives on a rail — so unwrapping is
    // enough to put the paragraph back exactly as the book shipped it.
    const content = doc.createDocumentFragment();
    content.append(...wrapper.childNodes);
    wrapper.replaceWith(content);
  });
  doc.querySelectorAll(`[${PASSIVE_VOCAB_RAIL_ATTRIBUTE}]`).forEach((rail) => rail.remove());
  doc.querySelectorAll(`[${PASSIVE_VOCAB_POPOVER_ATTRIBUTE}]`).forEach((node) => node.remove());
  doc.querySelectorAll(`[${PASSIVE_VOCAB_STYLE_ATTRIBUTE}]`).forEach((node) => node.remove());
}
