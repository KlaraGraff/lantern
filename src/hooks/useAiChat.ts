import { useState, useCallback, useRef, useEffect, useLayoutEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getAiErrorCode, isAiErrorCode } from "../utils/aiError";
import { createUuid } from "../utils/randomUuid";
import { useSettings } from "./useSettings";
import { bookSummaryAutoEnabled } from "../components/settings/book-summary-auto";
import { previousAssistantBeforeLatestUser } from "./aiChatRouting";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  context?: string;
  /** What `context` quotes. Absent means a book passage, so rows written
   *  before quoting a reply existed keep their meaning. */
  contextKind?: ContextKind;
  contextCfi?: string;
  /** Every quote attached to this turn, when the reader stacked more than
   *  one. `context` stays the first of them so a single quote reads the same
   *  everywhere. Each keeps its own kind: a quoted reply must never reach the
   *  provider labelled as book text. */
  contexts?: QuotedContext[];
  contextAnalysis?: string;
  reasoning?: string;
  sources?: CitedSource[];
  quotes?: QuotedSource[];
  spoilerGuard?: SpoilerGuardMetadata;
  route?: AiChatRoute;
  sectionIndex?: number;
  sectionEndIndex?: number;
  sectionContext?: SectionContextMetadata;
  sourceHash?: string;
  contextBudget?: ContextBudgetMetadata;
  aliasResolution?: AliasResolutionMetadata;
  /** The book this turn belongs to. Set at construction time from the hook's
   *  own `bookId` argument, not persisted in `metadata` — it lets alias-teaching
   *  UI in MessageBubble call `add_person_alias`/`list_person_aliases` without
   *  the two chat-hosting screens needing to prop-drill a book id they already
   *  have some other way. */
  bookId?: string;
  dbId?: string;
}

export type ContextKind = "passage" | "reply";

export interface QuotedContext {
  text: string;
  kind?: ContextKind;
  cfi?: string;
}

export interface SpoilerGuardMetadata {
  active: boolean;
  wholeBookIntent: boolean;
  progress: number;
}

export type AiChatRoute =
  | "selected_context"
  | "selected_context_vocabulary"
  | "viewport_context"
  | "viewport_context_vocabulary"
  | "current_section_vocabulary"
  | "current_section"
  | "current_section_unavailable"
  | "whole_book_unavailable"
  | "whole_book_vocabulary_unavailable"
  | "whole_book_vocabulary"
  | "whole_book"
  | "generic_retrieval";

/** What the request budget had to leave out. Surfaced in the UI: a silently
 *  shortened conversation reads as the assistant losing the thread. */
export interface ContextBudgetMetadata {
  historyOmitted: number;
  excerptsOmitted: number;
}

export interface SectionContextMetadata {
  totalChunks: number;
  totalTokens: number;
  visibleChunks: number;
  visibleTokens: number;
  selectedChunks: number;
  selectedTokens: number;
  truncated: boolean;
  spoilerLimited: boolean;
  coverage: "complete" | "partial_budget" | "partial_reading_protection" | "partial_budget_and_reading_protection" | "unavailable";
}

/** The routing layer's confidence when an alias in the query could mean more
 *  than one person, or matched no one at all — see docs/impls/archive/person-aliases.md's
 *  confidence table. Never "high"/"none": the backend only emits
 *  `ai-alias-resolution-*` for medium and low (chat.rs's
 *  `alias_disclosure_payload`), so a cleanly-resolved query carries no
 *  resolution field rather than one that says so. */
export type AliasConfidence = "medium" | "low";

/** One alias the query contained, and the book's canonical names it could
 *  mean. `canonicals.length > 1` is what makes a match ambiguous (medium). */
export interface AliasMatch {
  alias: string;
  canonicals: string[];
  /** This match came from a `kind = "description"` row the reader taught by
   *  hand ("那个爱占小便宜的牧师"), found by embedding similarity rather than
   *  by any character in the question. It renders its own line even with a
   *  single canonical — the meaning-based guess is the thing worth
   *  disclosing — so the UI cannot infer it from `canonicals.length`.
   *  Optional because a resolution persisted before this existed has no flag. */
  description?: boolean;
}

/** What the reader told Lantern in response to the low-confidence buttons.
 *  Persisted on the message so reopening the chat shows the receipt in
 *  place of the buttons, not the buttons again. */
export interface AliasDecision {
  canonical: string;
  /** The row `add_person_alias` wrote, so the receipt's undo can delete
   *  exactly that row. Optional because a receipt persisted before undo
   *  existed has no id — those simply render without the undo link rather
   *  than deleting something guessed at by name. */
  aliasId?: string;
}

export interface AliasResolutionMetadata {
  confidence: AliasConfidence;
  /** Ambiguous (>1 canonical) matches for medium confidence. Always empty
   *  for low — a low-confidence turn matched no alias at all. */
  matched: AliasMatch[];
  /** The canonical the router picked when it had to guess — `mentions`
   *  breaks ties. `null` unless `confidence` is "medium". */
  defaultCanonical: string | null;
  decision?: AliasDecision;
}

interface AiChatResult {
  sources: CitedSource[];
  quotes: QuotedSource[];
  spoilerGuard: SpoilerGuardMetadata;
  route?: AiChatRoute;
  sectionIndex?: number;
  sectionEndIndex?: number;
  sectionContext?: SectionContextMetadata;
  sourceHash?: string;
  contextBudget?: ContextBudgetMetadata;
}

export interface CitedSource {
  marker: string;
  chunkId: string;
  sectionIndex: number;
  sectionHref?: string;
  sectionTitle?: string;
  snippet: string;
  fallbackSnippet?: string;
  charStart?: number;
  charEnd?: number;
}

/**
 * A `[Q1]` example sentence — a real line from a book the reader has already
 * finished, showing the word they just asked about in use.
 *
 * Deliberately not a `CitedSource`. A `[S1]` is evidence from the book on
 * screen and clicking it scrolls; a `[Q1]` is an illustration from somewhere
 * else in the library and clicking it leaves the book. The two look alike in
 * the payload and promise different things, so they stay apart in the types.
 * See `QuotedSource` in `commands/ai/chat.rs`.
 */
export interface QuotedSource {
  marker: string;
  bookId: string;
  bookTitle: string;
  sectionIndex: number;
  sectionHref?: string;
  text: string;
  /** Anchoring context — never shown, only used to find the sentence again. */
  prefix: string;
  suffix: string;
  charStart?: number;
}

interface ChatRecord {
  id: string;
  book_id: string;
  title: string;
  model: string | null;
  pinned: boolean;
  metadata: string | null;
  created_at: number;
  updated_at: number;
}

interface ChatMsgRecord {
  id: string;
  chat_id: string;
  role: string;
  content: string;
  context: string | null;
  metadata: string | null;
  created_at: number;
  updated_at: number;
}

interface AiStreamChunk {
  delta: string;
  reasoning_delta?: string;
  sources?: CitedSource[];
  done: boolean;
  error?: string;
}

interface GroundingStatusEvent {
  status: "building" | "unavailable";
}

interface SummaryProgressEvent {
  done: number;
  total: number;
  phase: "sections" | "book" | "done" | "error";
}

interface BookAiState {
  indexStatus: "ready" | "building" | "failed" | "unsupported" | "missing";
  hasSummaries: boolean;
  summariesStale: boolean;
}

interface ChatMessageMetadata {
  cfi?: string;
  contextKind?: ContextKind;
  contexts?: QuotedContext[];
  analysis?: string;
  reasoning?: string;
  sources?: CitedSource[];
  quotes?: QuotedSource[];
  spoilerGuard?: SpoilerGuardMetadata;
  route?: AiChatRoute;
  sectionIndex?: number;
  sectionEndIndex?: number;
  sectionContext?: SectionContextMetadata;
  sourceHash?: string;
  contextBudget?: ContextBudgetMetadata;
  aliasResolution?: AliasResolutionMetadata;
}

function parseAiChatRoute(value: unknown): AiChatRoute | undefined {
  if (typeof value !== "string") return undefined;
  switch (value) {
    case "selected_context":
    case "selected_context_vocabulary":
    case "viewport_context":
    case "viewport_context_vocabulary":
    case "current_section_vocabulary":
    case "current_section":
    case "current_section_unavailable":
    case "whole_book_unavailable":
    case "whole_book_vocabulary_unavailable":
    case "whole_book_vocabulary":
    case "whole_book":
    case "generic_retrieval":
      return value;
    default:
      return undefined;
  }
}

function parseNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    ? value
    : undefined;
}

function parseSectionContext(value: unknown): SectionContextMetadata | undefined {
  if (!value || typeof value !== "object") return undefined;
  const context = value as Record<string, unknown>;
  const totalChunks = parseNonNegativeInteger(context.totalChunks);
  const totalTokens = parseNonNegativeInteger(context.totalTokens);
  const visibleChunks = parseNonNegativeInteger(context.visibleChunks);
  const visibleTokens = parseNonNegativeInteger(context.visibleTokens);
  const selectedChunks = parseNonNegativeInteger(context.selectedChunks);
  const selectedTokens = parseNonNegativeInteger(context.selectedTokens);
  if (totalChunks === undefined
    || totalTokens === undefined
    || visibleChunks === undefined
    || visibleTokens === undefined
    || selectedChunks === undefined
    || selectedTokens === undefined
    || typeof context.truncated !== "boolean"
    || typeof context.spoilerLimited !== "boolean") {
    return undefined;
  }
  const coverage = context.coverage;
  const parsedCoverage = coverage === "complete"
    || coverage === "partial_budget"
    || coverage === "partial_reading_protection"
    || coverage === "partial_budget_and_reading_protection"
    || coverage === "unavailable"
    ? coverage
    : (context.truncated && context.spoilerLimited
      ? "partial_budget_and_reading_protection"
      : context.truncated
        ? "partial_budget"
        : context.spoilerLimited
          ? "partial_reading_protection"
          : "complete");
  return {
    totalChunks,
    totalTokens,
    visibleChunks,
    visibleTokens,
    selectedChunks,
    selectedTokens,
    truncated: context.truncated,
    spoilerLimited: context.spoilerLimited,
    coverage: parsedCoverage,
  };
}

function parseSpoilerGuard(value: unknown): SpoilerGuardMetadata | undefined {
  if (!value || typeof value !== "object") return undefined;
  const guard = value as Record<string, unknown>;
  if (typeof guard.active !== "boolean" || typeof guard.wholeBookIntent !== "boolean") {
    return undefined;
  }
  return {
    active: guard.active,
    wholeBookIntent: guard.wholeBookIntent,
    progress: typeof guard.progress === "number" ? guard.progress : 0,
  };
}

/** Only a shortfall is worth carrying: zeroes would write noise into every
 *  stored message row. */
function parseContextBudget(value: unknown): ContextBudgetMetadata | undefined {
  if (!value || typeof value !== "object") return undefined;
  const budget = value as Record<string, unknown>;
  const historyOmitted = parseNonNegativeInteger(budget.historyOmitted) ?? 0;
  const excerptsOmitted = parseNonNegativeInteger(budget.excerptsOmitted) ?? 0;
  if (historyOmitted === 0 && excerptsOmitted === 0) return undefined;
  return { historyOmitted, excerptsOmitted };
}

function parseAliasMatches(value: unknown): AliasMatch[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const match = item as Record<string, unknown>;
    if (typeof match.alias !== "string" || !Array.isArray(match.canonicals)) return [];
    const canonicals = match.canonicals.filter((c): c is string => typeof c === "string" && c.length > 0);
    if (canonicals.length === 0) return [];
    // Only carried when true, so a name match serializes exactly as it did
    // before this field existed and stored history stays byte-comparable.
    return match.description === true
      ? [{ alias: match.alias, canonicals, description: true }]
      : [{ alias: match.alias, canonicals }];
  });
}

function parseAliasDecision(value: unknown): AliasDecision | undefined {
  if (!value || typeof value !== "object") return undefined;
  const decision = value as Record<string, unknown>;
  if (typeof decision.canonical !== "string" || !decision.canonical) return undefined;
  return {
    canonical: decision.canonical,
    aliasId: typeof decision.aliasId === "string" && decision.aliasId ? decision.aliasId : undefined,
  };
}

function parseAliasResolution(value: unknown): AliasResolutionMetadata | undefined {
  if (!value || typeof value !== "object") return undefined;
  const resolution = value as Record<string, unknown>;
  if (resolution.confidence !== "medium" && resolution.confidence !== "low") return undefined;
  return {
    confidence: resolution.confidence,
    matched: parseAliasMatches(resolution.matched),
    defaultCanonical: typeof resolution.defaultCanonical === "string" ? resolution.defaultCanonical : null,
    decision: parseAliasDecision(resolution.decision),
  };
}

function parseAiChatResult(value: unknown): AiChatResult {
  if (!value || typeof value !== "object") {
    return {
      sources: [],
      quotes: [],
      spoilerGuard: { active: false, wholeBookIntent: false, progress: 0 },
    };
  }
  const result = value as Record<string, unknown>;
  return {
    sources: parseCitedSources(result.sources) ?? [],
    quotes: parseQuotedSources(result.quotes) ?? [],
    spoilerGuard: parseSpoilerGuard(result.spoilerGuard)
      ?? { active: false, wholeBookIntent: false, progress: 0 },
    route: parseAiChatRoute(result.route),
    sectionIndex: parseNonNegativeInteger(result.sectionIndex),
    sectionEndIndex: parseNonNegativeInteger(result.sectionEndIndex),
    sectionContext: parseSectionContext(result.sectionContext),
    sourceHash: typeof result.sourceHash === "string" ? result.sourceHash : undefined,
    contextBudget: parseContextBudget(result.contextBudget),
  };
}

function parseCitedSources(value: unknown): CitedSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources = value.filter((item): item is CitedSource => {
    if (!item || typeof item !== "object") return false;
    const source = item as Record<string, unknown>;
    return typeof source.marker === "string"
      && typeof source.chunkId === "string"
      && typeof source.sectionIndex === "number"
      && typeof source.snippet === "string";
  });
  return sources.length > 0 ? sources : undefined;
}

function parseQuotedSources(value: unknown): QuotedSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const quotes = value.filter((item): item is QuotedSource => {
    if (!item || typeof item !== "object") return false;
    const quote = item as Record<string, unknown>;
    return typeof quote.marker === "string"
      && typeof quote.bookId === "string"
      && typeof quote.bookTitle === "string"
      && typeof quote.sectionIndex === "number"
      && typeof quote.text === "string";
  });
  return quotes.length > 0 ? quotes : undefined;
}

function parseQuotedContexts(value: unknown): QuotedContext[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const quotes = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const quote = item as Record<string, unknown>;
    if (typeof quote.text !== "string" || !quote.text) return [];
    return [{
      text: quote.text,
      kind: quote.kind === "reply" ? "reply" as const : undefined,
      cfi: typeof quote.cfi === "string" ? quote.cfi : undefined,
    }];
  });
  return quotes.length > 0 ? quotes : undefined;
}

function parseMessageMetadata(metadata: string | null): ChatMessageMetadata {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object") return {};
    const value = parsed as Record<string, unknown>;
    return {
      cfi: typeof value.cfi === "string" ? value.cfi : undefined,
      contextKind: value.contextKind === "reply" ? "reply" : undefined,
      contexts: parseQuotedContexts(value.contexts),
      analysis: typeof value.analysis === "string" ? value.analysis : undefined,
      reasoning: typeof value.reasoning === "string" ? value.reasoning : undefined,
      sources: parseCitedSources(value.sources),
      quotes: parseQuotedSources(value.quotes),
      spoilerGuard: parseSpoilerGuard(value.spoilerGuard),
      route: parseAiChatRoute(value.route),
      sectionIndex: parseNonNegativeInteger(value.sectionIndex),
      sectionEndIndex: parseNonNegativeInteger(value.sectionEndIndex),
      sectionContext: parseSectionContext(value.sectionContext),
      sourceHash: typeof value.sourceHash === "string" ? value.sourceHash : undefined,
      contextBudget: parseContextBudget(value.contextBudget),
      aliasResolution: parseAliasResolution(value.aliasResolution),
    };
  } catch {
    return {};
  }
}

export function serializeMessageMetadata(metadata: ChatMessageMetadata): string | null {
  const compact: ChatMessageMetadata = {};
  if (metadata.cfi) compact.cfi = metadata.cfi;
  // Only the non-default kind is written, so passage rows stay byte-identical.
  if (metadata.contextKind === "reply") compact.contextKind = "reply";
  // A lone quote is fully described by context/contextKind/cfi already.
  if ((metadata.contexts?.length ?? 0) > 1) compact.contexts = metadata.contexts;
  if (metadata.analysis) compact.analysis = metadata.analysis;
  if (metadata.reasoning) compact.reasoning = metadata.reasoning;
  if (metadata.sources?.length) compact.sources = metadata.sources;
  if (metadata.quotes?.length) compact.quotes = metadata.quotes;
  if (metadata.spoilerGuard) compact.spoilerGuard = metadata.spoilerGuard;
  if (metadata.route) compact.route = metadata.route;
  if (metadata.sectionIndex !== undefined) compact.sectionIndex = metadata.sectionIndex;
  if (metadata.sectionEndIndex !== undefined) compact.sectionEndIndex = metadata.sectionEndIndex;
  if (metadata.sectionContext) compact.sectionContext = metadata.sectionContext;
  if (metadata.sourceHash) compact.sourceHash = metadata.sourceHash;
  if (metadata.contextBudget) compact.contextBudget = metadata.contextBudget;
  if (metadata.aliasResolution) compact.aliasResolution = metadata.aliasResolution;
  return Object.keys(compact).length > 0 ? JSON.stringify(compact) : null;
}

// A quoted reply must not carry the passage marker: the backend routes on
// that literal string, and the selected-context route would present the
// assistant's own earlier words as the book's source text for this turn.
function quotedContextBlock(quote: QuotedContext): string {
  return quote.kind === "reply"
    ? `[Quoted from your earlier reply]\n${quote.text}\n[/Quoted from your earlier reply]`
    : `[Selected passage]\n${quote.text}\n[/Selected passage]`;
}

function messageQuotes(message: ChatMessage): QuotedContext[] {
  if (message.contexts?.length) return message.contexts;
  return message.context
    ? [{ text: message.context, kind: message.contextKind, cfi: message.contextCfi }]
    : [];
}

function messageContentForApi(message: ChatMessage): string {
  const context: string[] = messageQuotes(message).map(quotedContextBlock);
  if (message.contextAnalysis) {
    context.push(
      `[Existing learning-card analysis]\n${message.contextAnalysis}\n[/Existing learning-card analysis]`,
    );
  }
  return context.length > 0
    // Keep the actual question first so a bounded history window never drops
    // the instruction just because an attached quote is long.
    ? `${message.content}\n\n${context.join("\n\n")}`
    : message.content;
}

/** Fallback when the AI title fails: the reader's own question, or the start of
 *  the passage when the question is too short to tell one chat from another. */
function deriveTitle(question: string, passage?: string): string {
  let title = question.trim();
  const source = passage?.trim().replace(/\s+/g, " ");
  if (source && [...title].length < 8) {
    title = title ? `${title}：${source}` : source;
  }
  if (title.length > 40) {
    const cut = title.lastIndexOf(" ", 40);
    title = title.substring(0, cut > 10 ? cut : 40) + "...";
  }
  return title;
}

/** Generate a chat title using a dedicated AI call with per-request event channel.
 *  Titles from the first question (with its passage and chapter, which is
 *  where a short question's subject lives) so it can run concurrently with the
 *  response stream instead of waiting for it to finish. */
async function generateAiTitle(
  question: string,
  passage?: string,
  chapter?: string,
): Promise<string | null> {
  const requestId = `title-${createUuid()}`;
  const eventName = `ai-title-chunk-${requestId}`;
  let title = "";
  let finished = false;
  let serverDone = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let unlisten: UnlistenFn | undefined;
  try {
    let resolveResult: (value: string | null) => void = () => {};
    const resultPromise = new Promise<string | null>((resolve) => { resolveResult = resolve; });
    const finish = (value: string | null) => {
      if (finished) return;
      finished = true;
      resolveResult(value);
    };
    unlisten = await listen<AiStreamChunk>(eventName, (event) => {
      if (finished) return;
      if (!event.payload.done) {
        title += event.payload.delta;
        return;
      }
      serverDone = true;
      if (event.payload.error) return finish(null);
      // Models still wrap or label the title now and then despite the prompt.
      title = (title.trim().split("\n")[0] ?? "")
        .replace(/^(title|标题)\s*[:：]\s*/i, "")
        .replace(/[.!。！]+$/, "")
        .replace(/^["'“‘「『](.*)["'”’」』]$/, "$1")
        .replace(/[.!。！]+$/, "")
        .trim();
      if (title.length > 50) title = title.substring(0, 50).trim() + "...";
      finish(title || null);
    });
    timeoutId = setTimeout(() => finish(null), 15000);
    invoke("ai_generate_title", {
      question,
      passage: passage ?? null,
      chapter: chapter ?? null,
      requestId,
    }).catch(() => finish(null));
    const result = await resultPromise;
    return result;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    unlisten?.();
    if (!serverDone) invoke("ai_cancel", { requestId }).catch(() => {});
  }
}

let msgIdCounter = 0;
function nextMsgId() {
  return `local-${Date.now()}-${++msgIdCounter}`;
}

/** Manual scope selection from the composer chips. "auto" = smart routing. */
export type AiChatScope = "auto" | "selection" | "section" | "book";

const VIEWPORT_TEXT_MAX_CHARS = 6_000;

interface BookContext {
  title?: string;
  author?: string;
  chapter?: string;
  sectionIndex?: number;
  scopeStartIndex?: number;
  scopeEndIndex?: number;
  scopeAmbiguous?: boolean;
  /** Text currently visible in the reader, captured at send time. */
  getViewportText?: () => string | undefined;
}

export function useAiChat(bookId?: string, bookContext?: BookContext) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [titling, setTitling] = useState(false);
  // True from mount until the first initialize() resolves. Consumers gate
  // sending on this so a message can't be sent (and lazily create a *new*
  // chat) before the existing session chat has loaded.
  const [initializing, setInitializing] = useState(true);
  const [loadingChat, setLoadingChat] = useState(false);
  const [chatId, setChatId] = useState<string | null>(null);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [groundingStatus, setGroundingStatus] = useState<GroundingStatusEvent["status"] | null>(null);
  const [summaryProgress, setSummaryProgress] = useState<SummaryProgressEvent | null>(null);
  const [bookAiState, setBookAiState] = useState<BookAiState | null>(null);
  const { settings, save: saveSetting } = useSettings();
  const summariesAuto = bookSummaryAutoEnabled(settings);
  const getViewportText = bookContext?.getViewportText;
  const spoilerSettingKey = bookId ? `book_spoiler_guard_${bookId}` : null;
  const spoilerGuardEnabled = spoilerSettingKey
    ? settings[spoilerSettingKey] === "on"
      || (settings[spoilerSettingKey] !== "off" && settings.ai_spoiler_guard !== "false")
    : settings.ai_spoiler_guard !== "false";

  const unlistenRef = useRef<UnlistenFn | null>(null);
  const groundingUnlistenRef = useRef<UnlistenFn | null>(null);
  const aliasResolutionUnlistenRef = useRef<UnlistenFn | null>(null);
  const summaryRequestIdRef = useRef<string | null>(null);
  const initializedBookRef = useRef<string | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const chatIdRef = useRef<string | null>(null);
  const streamingRef = useRef(false);
  const activeRequestIdRef = useRef<string | null>(null);
  const activeAssistantIdRef = useRef<string | null>(null);
  const activeReplacementRef = useRef<ChatMessage | null>(null);
  const initializingRef = useRef(true);
  const loadingChatRef = useRef(false);
  const chatLoadGenerationRef = useRef(0);
  const streamGenerationRef = useRef(0);
  const streamFrameCleanupRef = useRef<(() => void) | null>(null);
  const initializationGenerationRef = useRef(0);
  const initializationPromiseRef = useRef<Promise<void> | null>(null);
  const titleGenerationRef = useRef(0);
  const bookIdRef = useRef(bookId);
  const mountedRef = useRef(false);

  useLayoutEffect(() => {
    bookIdRef.current = bookId;
  }, [bookId]);

  const stopActiveStream = useCallback((cancelBackend = true) => {
    const requestId = activeRequestIdRef.current;
    streamGenerationRef.current += 1;
    streamFrameCleanupRef.current?.();
    streamFrameCleanupRef.current = null;
    unlistenRef.current?.();
    unlistenRef.current = null;
    groundingUnlistenRef.current?.();
    groundingUnlistenRef.current = null;
    aliasResolutionUnlistenRef.current?.();
    aliasResolutionUnlistenRef.current = null;
    activeRequestIdRef.current = null;
    activeAssistantIdRef.current = null;
    streamingRef.current = false;
    if (mountedRef.current) {
      setStreaming(false);
      setGroundingStatus(null);
    }
    if (cancelBackend && requestId) {
      invoke("ai_cancel", { requestId }).catch(() => {});
    }
  }, []);

  // Keep the ref in lockstep with the state so send() (which reads refs to
  // avoid stale closures) can refuse while initialization is in flight.
  const setInitializingSynced = (v: boolean) => {
    initializingRef.current = v;
    if (mountedRef.current) setInitializing(v);
  };

  // Cleanup stream listener on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopActiveStream();
    };
  }, [stopActiveStream]);

  // Reset initialization when bookId changes
  useEffect(() => {
    initializationGenerationRef.current += 1;
    chatLoadGenerationRef.current += 1;
    loadingChatRef.current = false;
    setLoadingChat(false);
    titleGenerationRef.current += 1;
    if (bookId && initializedBookRef.current && initializedBookRef.current !== bookId) {
      stopActiveStream();
      activeReplacementRef.current = null;
      initializedBookRef.current = null;
      chatIdRef.current = null;
      setChatId(null);
      messagesRef.current = [];
      setMessages([]);
      setInitializingSynced(true);
      setTitling(false);
    }
  }, [bookId, stopActiveStream]);

  const refreshBookAiState = useCallback(async () => {
    if (!bookId) {
      setBookAiState(null);
      return null;
    }
    try {
      const next = await invoke<BookAiState>("get_book_ai_state", { bookId });
      if (bookIdRef.current === bookId) setBookAiState(next);
      return next;
    } catch {
      return null;
    }
  }, [bookId]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void refreshBookAiState();
    if (!bookId) return () => { disposed = true; };
    listen<SummaryProgressEvent>(`ai-summary-progress-${bookId}`, (event) => {
      if (disposed) return;
      setSummaryProgress(event.payload);
      if (event.payload.phase === "done" || event.payload.phase === "error") {
        summaryRequestIdRef.current = null;
        void refreshBookAiState();
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bookId, refreshBookAiState]);

  /**
   * Writes the book's overview and section summaries. `automatic` is the
   * first discussion asking on its own: the backend runs it only while the
   * `book_summary` automatic-analysis switch is on, and bills it as automatic.
   */
  const prepareBookOverview = useCallback(async (automatic = false) => {
    if (!bookId || summaryRequestIdRef.current) return;
    const state = await refreshBookAiState();
    if (!state || state.indexStatus !== "ready" || (state.hasSummaries && !state.summariesStale)) return;
    const requestId = `summary-${createUuid()}`;
    summaryRequestIdRef.current = requestId;
    setSummaryProgress({ done: 0, total: 0, phase: "sections" });
    try {
      await invoke("ai_prepare_book", { bookId, requestId, automatic });
    } catch (error) {
      summaryRequestIdRef.current = null;
      // Switched off since the snapshot was taken: nothing ran, nothing failed.
      if (String(error).includes("BOOK_SUMMARY_AUTO_DISABLED")) setSummaryProgress(null);
      else setSummaryProgress({ done: 0, total: 0, phase: "error" });
    }
  }, [bookId, refreshBookAiState]);

  const updateMessages = (updater: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
    if (!mountedRef.current) return;
    // Async callers may send again before React renders the new transcript.
    const next = typeof updater === "function" ? updater(messagesRef.current) : updater;
    messagesRef.current = next;
    setMessages(next);
  };

  const refreshChats = useCallback(async (bid: string) => {
    try {
      const result = await invoke<ChatRecord[]>("list_chats", { bookId: bid });
      if (mountedRef.current && bookIdRef.current === bid) setChats(result);
      return result;
    } catch {
      return [];
    }
  }, []);

  const findChatIdByContextCfi = useCallback(async (contextCfi: string) => {
    const currentBookId = bookIdRef.current;
    if (!currentBookId || !contextCfi) return undefined;
    try {
      const chat = await invoke<ChatRecord | null>("find_chat_by_context_cfi", {
        bookId: currentBookId,
        contextCfi,
      });
      return chat?.id;
    } catch (err) {
      console.error("Failed to find chat for selection:", err);
      return undefined;
    }
  }, []);

  const loadChat = useCallback(async (id: string) => {
    const generation = ++chatLoadGenerationRef.current;
    loadingChatRef.current = true;
    setLoadingChat(true);
    // A cancelled replacement must not leave the old chat showing half an answer
    // if loading the next chat fails.
    const replacement = activeReplacementRef.current;
    activeReplacementRef.current = null;
    if (replacement) {
      updateMessages((previous) => previous.map((message) => (
        message.id === replacement.id ? replacement : message
      )));
    }
    // Stop any active stream
    if (streamingRef.current || activeRequestIdRef.current) stopActiveStream();
    titleGenerationRef.current += 1;
    setTitling(false);
    const targetBookId = bookIdRef.current;

    try {
      const msgs = await invoke<ChatMsgRecord[]>("list_chat_messages", { chatId: id });

      // Stale check: if user switched to another chat while we were loading, bail
      if (
        !mountedRef.current
        || chatLoadGenerationRef.current !== generation
        || bookIdRef.current !== targetBookId
      ) return;

      const mapped: ChatMessage[] = msgs.map((m) => {
        const metadata = parseMessageMetadata(m.metadata);
        return {
          id: m.id,
          role: m.role as "user" | "assistant",
          content: m.content,
          context: m.context ?? undefined,
          contextKind: metadata.contextKind,
          contextCfi: metadata.cfi,
          contexts: metadata.contexts,
          contextAnalysis: metadata.analysis,
          reasoning: metadata.reasoning,
          sources: metadata.sources,
          quotes: metadata.quotes,
          spoilerGuard: metadata.spoilerGuard,
          route: metadata.route,
          sectionIndex: metadata.sectionIndex,
          sectionEndIndex: metadata.sectionEndIndex,
          sectionContext: metadata.sectionContext,
          sourceHash: metadata.sourceHash,
          contextBudget: metadata.contextBudget,
          aliasResolution: metadata.aliasResolution,
          bookId: bookIdRef.current ?? undefined,
          dbId: m.id,
        };
      });
      // Publish the identity and its transcript together. Until then the
      // previous chat remains selected, with sending blocked by loadingChat.
      setChatId(id);
      chatIdRef.current = id;
      updateMessages(mapped);
    } catch (err) {
      console.error("Failed to load chat messages:", err);
    } finally {
      if (mountedRef.current && chatLoadGenerationRef.current === generation) {
        loadingChatRef.current = false;
        setLoadingChat(false);
      }
    }
  }, [stopActiveStream]);

  const createChat = useCallback(async (bid: string) => {
    const generation = chatLoadGenerationRef.current;
    try {
      const chat = await invoke<ChatRecord>("create_chat", { bookId: bid, title: null, model: null });
      if (!mountedRef.current || bookIdRef.current !== bid || chatLoadGenerationRef.current !== generation) return chat;
      setChatId(chat.id);
      chatIdRef.current = chat.id;
      updateMessages([]);
      // Mark book as initialized so a later initialize() call won't reload a stale chat.
      initializedBookRef.current = bid;
      await refreshChats(bid);
      return chat;
    } catch (err) {
      console.error("Failed to create chat:", err);
      return null;
    }
  }, [refreshChats]);

  const initialize = useCallback(async (bid?: string) => {
    const targetBook = bid || bookId;
    if (!targetBook) { setInitializingSynced(false); return; }
    if (initializedBookRef.current === targetBook) {
      // A concurrent initialize for this book may still be loading its chat.
      // Wait for it before clearing the gate — otherwise send() could run
      // before the existing chat loads and lazily create a duplicate chat.
      const generation = initializationGenerationRef.current;
      try { await initializationPromiseRef.current; } catch { /* ignore */ }
      if (initializationGenerationRef.current === generation) {
        setInitializingSynced(false);
      }
      return;
    }
    const generation = initializationGenerationRef.current + 1;
    initializationGenerationRef.current = generation;
    initializedBookRef.current = targetBook;
    setInitializingSynced(true);
    const chatLoadGeneration = chatLoadGenerationRef.current;

    const run = (async () => {
      try {
        const chatList = await refreshChats(targetBook);
        if (
          !mountedRef.current
          || initializationGenerationRef.current !== generation
          || chatLoadGenerationRef.current !== chatLoadGeneration
          || bookIdRef.current !== targetBook
        ) return;
        if (chatList.length > 0) {
          await loadChat(chatList[0].id);
        } else {
          // No chats yet — show empty state without creating a DB record.
          // A chat will be created lazily on first send.
          setChatId(null);
          chatIdRef.current = null;
          updateMessages([]);
        }
      } finally {
        // A matching generation means no newer initialize() has started, so
        // the in-flight promise in the ref is still ours to clear.
        if (initializationGenerationRef.current === generation) {
          setInitializingSynced(false);
          initializationPromiseRef.current = null;
        }
      }
    })();
    initializationPromiseRef.current = run;
    await run;
  }, [bookId, refreshChats, loadChat]);

  const send = useCallback(
    async (
      content: string,
      context?: string,
      contextCfi?: string,
      contextAnalysis?: string,
      options?: {
        spoilerOverride?: boolean;
        replaceAssistantId?: string;
        scope?: AiChatScope;
        contextKind?: ContextKind;
        /** Every quote attached to this turn, first one first. */
        contexts?: QuotedContext[];
        /**
         * The user asked again after a failure. Lets the router look past a
         * cooldown it recorded itself, so the model they put first gets
         * another chance instead of the request going straight to a fallback.
         */
        retry?: boolean;
        /**
         * The single word this turn is about, when the reader got here by
         * tapping 追问 on a lookup, a translation, or a word explanation. It is
         * what the backend searches the rest of the library for, to answer with
         * sentences the reader has already met rather than invented ones.
         */
        focusWord?: string;
      },
    ) => {
      // Refuse while the session chat is still loading — otherwise the lazy
      // chat-creation path below would spawn a *new* chat and miss the
      // existing one. Belt-and-suspenders alongside the UI gate.
      if (initializingRef.current || loadingChatRef.current || streamingRef.current) return;

      setGroundingStatus(null);
      if (summariesAuto) void prepareBookOverview(true);

      const requestId = createUuid();
      const requestGeneration = streamGenerationRef.current + 1;
      streamGenerationRef.current = requestGeneration;
      activeRequestIdRef.current = requestId;
      streamingRef.current = true;
      setStreaming(true);
      const isRequestActive = () => (
        mountedRef.current
        && activeRequestIdRef.current === requestId
        && streamGenerationRef.current === requestGeneration
      );

      let currentChatId = chatIdRef.current;
      const currentBookId = bookId;

      // Lazy chat creation: if no chat exists yet, create one now
      const isNewChat = !currentChatId;
      if (!currentChatId && currentBookId) {
        const chat = await createChat(currentBookId);
        if (!isRequestActive()) return;
        if (!chat) {
          stopActiveStream(false);
          return;
        }
        currentChatId = chat.id;
      }
      if (!currentChatId) {
        stopActiveStream(false);
        return;
      }

      const replacingAssistant = options?.replaceAssistantId
        ? messagesRef.current.find((message) => message.id === options.replaceAssistantId && message.role === "assistant")
        : undefined;
      const replacementIndex = replacingAssistant
        ? messagesRef.current.findIndex((message) => message.id === replacingAssistant.id)
        : -1;
      const previousUser = replacementIndex > 0 && messagesRef.current[replacementIndex - 1]?.role === "user"
        ? messagesRef.current[replacementIndex - 1]
        : undefined;
      if (options?.replaceAssistantId && (!replacingAssistant || !previousUser)) {
        stopActiveStream(false);
        return;
      }
      activeReplacementRef.current = replacingAssistant ?? null;

      // New chat: generate the title from the user's message, concurrently with
      // the response stream (not after it), showing a loading state until it
      // lands. Falls back to a truncated title if the AI call fails.
      if (isNewChat && currentBookId) {
        const titleChapter = bookContext?.chapter;
        const titleGeneration = titleGenerationRef.current + 1;
        titleGenerationRef.current = titleGeneration;
        setTitling(true);
        generateAiTitle(content, context, titleChapter).then(async (aiTitle) => {
          try {
            // Only auto-title if the chat is still untitled — the user (or a
            // synced rename) may have renamed it while generation was pending.
            const chat = await invoke<ChatRecord>("get_chat", { chatId: currentChatId });
            if (chat.title === "New chat") {
              const title = aiTitle || deriveTitle(content, context);
              if (title) {
                await invoke("rename_chat", { chatId: currentChatId, title });
                await refreshChats(currentBookId);
              }
            }
          } catch { /* ignore */ } finally {
            if (mountedRef.current && titleGenerationRef.current === titleGeneration) {
              setTitling(false);
            }
          }
        });
      }

      const userMessage: ChatMessage = previousUser ?? {
        id: nextMsgId(),
        role: "user",
        content,
        context,
        contextKind: options?.contextKind,
        contextCfi,
        contexts: (options?.contexts?.length ?? 0) > 1 ? options?.contexts : undefined,
        contextAnalysis,
        sectionIndex: bookContext?.scopeStartIndex ?? bookContext?.sectionIndex,
        sectionEndIndex: bookContext?.scopeEndIndex,
        bookId: bookId ?? undefined,
      };

      const assistantId = replacingAssistant?.id ?? nextMsgId();
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        dbId: replacingAssistant?.dbId,
        bookId: bookId ?? undefined,
      };
      activeAssistantIdRef.current = assistantId;

      const apiHistory = replacingAssistant
        ? messagesRef.current.slice(0, replacementIndex).map((message) => (
            message.id === previousUser?.id ? { ...message, content } : message
          ))
        : [...messagesRef.current, userMessage];
      updateMessages((prev) => replacingAssistant
        ? prev.map((message) => message.id === assistantId ? assistantMessage : message)
        : [...prev, userMessage, assistantMessage]);

      // Persist user message
      if (!replacingAssistant) {
        try {
          const meta = serializeMessageMetadata({
            cfi: contextCfi,
            contextKind: userMessage.contextKind,
            contexts: userMessage.contexts,
            analysis: contextAnalysis,
            sectionIndex: userMessage.sectionIndex,
            sectionEndIndex: userMessage.sectionEndIndex,
          });
          const saved = await invoke<ChatMsgRecord>("save_chat_message", {
            chatId: currentChatId,
            role: "user",
            content,
            context: context || null,
            metadata: meta,
          });
          const savedId = saved.id;
          updateMessages((prev) => prev.map((message) => (
            message.id === userMessage.id ? { ...message, dbId: savedId } : message
          )));
        } catch (err) {
          console.error("Failed to save user message:", err);
        }
      }
      if (!isRequestActive()) return;

      // Accumulate full assistant content for persistence
      let fullContent = "";
      let fullReasoning = "";
      let citedSources: CitedSource[] = [];
      let quotedSources: QuotedSource[] = [];
      let spoilerGuard: SpoilerGuardMetadata | undefined;
      let route: AiChatRoute | undefined;
      let sectionIndex: number | undefined;
      let sectionEndIndex: number | undefined;
      let sectionContext: SectionContextMetadata | undefined;
      let sourceHash: string | undefined;
      let contextBudget: ContextBudgetMetadata | undefined;
      let aliasResolution: AliasResolutionMetadata | undefined;
      let chatResultPromise: Promise<AiChatResult> | null = null;
      let pendingContent = "";
      let pendingReasoning = "";
      let updateFrame: number | null = null;

      const flushStreamUpdate = () => {
        if (updateFrame !== null) {
          cancelAnimationFrame(updateFrame);
          updateFrame = null;
        }
        if (!pendingContent && !pendingReasoning) return;
        const contentDelta = pendingContent;
        const reasoningDelta = pendingReasoning;
        pendingContent = "";
        pendingReasoning = "";
        if (!isRequestActive()) return;
        updateMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: m.content + contentDelta,
                  reasoning: `${m.reasoning ?? ""}${reasoningDelta}` || undefined,
                }
              : m,
          ),
        );
      };

      const scheduleStreamUpdate = () => {
        if (updateFrame !== null) return;
        updateFrame = requestAnimationFrame(() => {
          updateFrame = null;
          if (!isRequestActive()) {
            pendingContent = "";
            pendingReasoning = "";
            return;
          }
          flushStreamUpdate();
        });
      };

      const discardStreamUpdate = () => {
        if (updateFrame !== null) {
          cancelAnimationFrame(updateFrame);
          updateFrame = null;
        }
        pendingContent = "";
        pendingReasoning = "";
      };
      streamFrameCleanupRef.current = discardStreamUpdate;

      let streamUnlisten: UnlistenFn | null = null;
      const finishRequest = () => {
        if (!isRequestActive()) return false;
        if (streamFrameCleanupRef.current === discardStreamUpdate) {
          streamFrameCleanupRef.current = null;
        }
        if (unlistenRef.current === streamUnlisten) unlistenRef.current = null;
        groundingUnlistenRef.current?.();
        groundingUnlistenRef.current = null;
        aliasResolutionUnlistenRef.current?.();
        aliasResolutionUnlistenRef.current = null;
        streamUnlisten?.();
        streamUnlisten = null;
        activeRequestIdRef.current = null;
        if (activeAssistantIdRef.current === assistantId) activeAssistantIdRef.current = null;
        streamingRef.current = false;
        if (mountedRef.current) {
          setStreaming(false);
          setGroundingStatus(null);
        }
        return true;
      };

      try {
        const registeredGroundingUnlisten = await listen<GroundingStatusEvent>(
          `ai-grounding-status-${requestId}`,
          (event) => {
            if (isRequestActive()) setGroundingStatus(event.payload.status);
          },
        );
        groundingUnlistenRef.current = registeredGroundingUnlisten;
        if (!isRequestActive()) {
          registeredGroundingUnlisten();
          return;
        }
      } catch {
        // The status hint is optional; streaming chat remains usable without it.
      }

      // Unlike grounding status, this must survive on the message afterward
      // (state 6/7's disclosure has to reappear when the chat is reopened),
      // so it's written into the assistant message here, and folded into
      // this turn's persisted metadata below once the stream settles.
      try {
        const registeredAliasResolutionUnlisten = await listen<{
          confidence: AliasConfidence;
          matched: AliasMatch[];
          defaultCanonical: string | null;
        }>(
          `ai-alias-resolution-${requestId}`,
          (event) => {
            if (!isRequestActive()) return;
            // One turn can fire this twice. The backend resolves aliases in
            // two passes — names off the characters typed, then descriptions
            // off the query embedding once retrieval has computed it — and
            // emits again if the second pass found anything. The whole object
            // is replaced rather than merged: the later event already carries
            // the merged result, and pass two can only add, so the newer
            // payload is always the complete one.
            aliasResolution = {
              confidence: event.payload.confidence,
              matched: event.payload.matched,
              defaultCanonical: event.payload.defaultCanonical,
            };
            updateMessages((previous) => previous.map((message) => (
              message.id === assistantId ? { ...message, aliasResolution } : message
            )));
          },
        );
        aliasResolutionUnlistenRef.current = registeredAliasResolutionUnlisten;
        if (!isRequestActive()) {
          registeredAliasResolutionUnlisten();
          return;
        }
      } catch {
        // Same as grounding status: optional, streaming chat works without it.
      }

      try {
        const registeredUnlisten = await listen<AiStreamChunk>(
          `ai-stream-chunk-${requestId}`,
          async (event) => {
            if (!isRequestActive()) return;
            const streamedSources = parseCitedSources(event.payload.sources);
            if (streamedSources) {
              citedSources = streamedSources;
              updateMessages((previous) => previous.map((message) => (
                message.id === assistantId
                  ? { ...message, sources: citedSources }
                  : message
              )));
            }
            if (event.payload.done) {
              flushStreamUpdate();

              if (event.payload.error) {
                const errorCode = getAiErrorCode(event.payload.error) ?? "AI_STREAM_FAILED";
                updateMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantId
                      ? replacingAssistant ?? { ...m, content: fullContent || errorCode }
                      : m
                  )
                );
                activeReplacementRef.current = null;
                finishRequest();
                return;
              }

              try {
                const result = await chatResultPromise;
                if (!result) throw new Error("AI_CHAT_RESULT_MISSING");
                if (!isRequestActive()) return;
                if (citedSources.length === 0) citedSources = result.sources;
                quotedSources = result.quotes;
                spoilerGuard = result.spoilerGuard;
                route = result.route;
                sectionIndex = result.sectionIndex;
                sectionEndIndex = result.sectionEndIndex;
                sectionContext = result.sectionContext;
                sourceHash = result.sourceHash;
        contextBudget = result.contextBudget;
                updateMessages((previous) => previous.map((message) => (
                  message.id === assistantId
                    ? { ...message, sources: citedSources, quotes: quotedSources, spoilerGuard, route, sectionIndex, sectionEndIndex, sectionContext, sourceHash, contextBudget }
                    : message
                )));
              } catch (err) {
                if (!isRequestActive()) return;
                const errorContent = getAiErrorCode(err) ?? "AI_STREAM_FAILED";
                updateMessages((previous) => previous.map((message) => (
                  message.id === assistantId
                    ? replacingAssistant ?? { ...message, content: errorContent }
                    : message
                )));
                activeReplacementRef.current = null;
                finishRequest();
                return;
              }

              finishRequest();
              activeReplacementRef.current = null;

              // Only a provider-confirmed completed stream may become history.
              if (fullContent) {
                try {
                  const metadata = serializeMessageMetadata({
                    reasoning: fullReasoning,
                    sources: citedSources,
                    quotes: quotedSources,
                    spoilerGuard,
                    route,
                    sectionIndex,
                    sectionEndIndex,
                    sectionContext,
                    sourceHash,
                    contextBudget,
                    aliasResolution,
                  });
                  if (replacingAssistant?.dbId) {
                    await invoke("replace_chat_message", {
                      messageId: replacingAssistant.dbId,
                      content: fullContent,
                      metadata,
                    });
                  } else {
                    const saved = await invoke<ChatMsgRecord>("save_chat_message", {
                      chatId: currentChatId,
                      role: "assistant",
                      content: fullContent,
                      context: null,
                      metadata,
                    });
                    assistantMessage.dbId = saved.id;
                    updateMessages((previous) => previous.map((message) => (
                      message.id === assistantId ? { ...message, dbId: saved.id } : message
                    )));
                  }
                } catch (err) {
                  console.error("Failed to save assistant message:", err);
                }
              }

              return;
            }

            const contentDelta = event.payload.delta || "";
            const reasoningDelta = event.payload.reasoning_delta || "";
            fullContent += contentDelta;
            fullReasoning += reasoningDelta;
            pendingContent += contentDelta;
            pendingReasoning += reasoningDelta;
            scheduleStreamUpdate();
          },
        );
        streamUnlisten = registeredUnlisten;
        if (!isRequestActive()) {
          registeredUnlisten();
          discardStreamUpdate();
          return;
        }
        unlistenRef.current = registeredUnlisten;
      } catch (err) {
        if (!isRequestActive()) return;
        const errorContent = getAiErrorCode(err) ?? "AI_STREAM_FAILED";
        updateMessages((prev) => prev.map((message) => (
          message.id === assistantId
            ? replacingAssistant ?? { ...message, content: errorContent }
            : message
        )));
        activeReplacementRef.current = null;
        finishRequest();
        return;
      }

      // Build API messages from current ref (avoids stale closure)
      // Include source quotes and any generated learning-card analysis inline so
      // follow-up questions retain the full context without duplicating it in UI.
      const apiMessages = apiHistory
        .filter((message) => message.role === "user" || message.content.trim().length > 0)
        .map((m) => ({
          role: m.role,
          // A failed stream leaves a raw error code as the bubble content
          // (rendered localized by the UI). Never send that code to the
          // provider as if it were an actual reply.
          content: m.role === "assistant" && isAiErrorCode(m.content)
            ? "[The previous response failed to generate.]"
            : messageContentForApi(m),
        }));
      // Scope metadata belongs to the immediately preceding turn. During a
      // replacement retry, keep the answer being replaced as the source of
      // continuity; otherwise never skip a metadata-less answer and inherit
      // an older section accidentally.
      const previousAssistant = replacingAssistant !== undefined
        ? replacingAssistant
        : previousAssistantBeforeLatestUser(apiHistory);

      // Captured at send time so it reflects what the user is looking at
      // right now. Sent per request, never persisted with the message.
      const viewportText = getViewportText?.()?.trim().slice(0, VIEWPORT_TEXT_MAX_CHARS) || null;
      const scopeOverride = options?.scope && options.scope !== "auto" ? options.scope : null;

      try {
        if (!isRequestActive()) return;
        chatResultPromise = invoke<unknown>("ai_chat", {
          messages: apiMessages,
          bookId: bookId ?? null,
          bookTitle: bookContext?.title ?? null,
          bookAuthor: bookContext?.author ?? null,
          currentChapter: bookContext?.chapter ?? null,
          currentSectionIndex: bookContext?.sectionIndex ?? null,
          currentScopeStartIndex: bookContext?.scopeStartIndex ?? null,
          currentScopeEndIndex: bookContext?.scopeEndIndex ?? null,
          currentScopeAmbiguous: bookContext?.scopeAmbiguous ?? false,
          previousRoute: previousAssistant?.route ?? null,
          previousSectionIndex: previousAssistant?.sectionIndex ?? null,
          previousSectionEndIndex: previousAssistant?.sectionEndIndex ?? null,
          previousSourceHash: previousAssistant?.sourceHash ?? null,
          requestId,
          spoilerOverride: options?.spoilerOverride ?? null,
          retry: options?.retry ?? false,
          focusWord: options?.focusWord ?? null,
          scopeOverride,
          viewportText,
        }).then(parseAiChatResult);
        const result = await chatResultPromise;
        citedSources = result.sources;
        quotedSources = result.quotes;
        spoilerGuard = result.spoilerGuard;
        route = result.route;
        sectionIndex = result.sectionIndex;
        sectionEndIndex = result.sectionEndIndex;
        sectionContext = result.sectionContext;
        sourceHash = result.sourceHash;
        if (isRequestActive()) {
          updateMessages((previous) => previous.map((message) => (
            message.id === assistantId
              ? { ...message, sources: citedSources, quotes: quotedSources, spoilerGuard, route, sectionIndex, sectionEndIndex, sectionContext, sourceHash }
              : message
          )));
        }
      } catch (err) {
        if (!isRequestActive()) return;
        flushStreamUpdate();
        const errorContent = getAiErrorCode(err) ?? "AI_STREAM_FAILED";
        updateMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? replacingAssistant ?? { ...m, content: errorContent }
              : m
          )
        );
        activeReplacementRef.current = null;
        finishRequest();
      }
    },
    [bookId, bookContext?.title, bookContext?.author, bookContext?.chapter, bookContext?.sectionIndex, bookContext?.scopeStartIndex, bookContext?.scopeEndIndex, bookContext?.scopeAmbiguous, getViewportText, createChat, prepareBookOverview, refreshChats, summariesAuto, stopActiveStream]
  );

  const retryWithWholeBook = useCallback((assistantId: string) => {
    const assistantIndex = messagesRef.current.findIndex((message) => message.id === assistantId);
    const userMessage = assistantIndex > 0 ? messagesRef.current[assistantIndex - 1] : undefined;
    if (!userMessage || userMessage.role !== "user") return;
    void send(
      userMessage.content,
      userMessage.context,
      userMessage.contextCfi,
      userMessage.contextAnalysis,
      {
        spoilerOverride: true,
        replaceAssistantId: assistantId,
        contextKind: userMessage.contextKind,
        contexts: userMessage.contexts,
      },
    );
  }, [send]);

  /**
   * The reader picked a different person from a medium-confidence disclosure.
   * Re-asks the same question with that name appended and replaces the answer
   * in place.
   *
   * Appended, never substituted, and the user's own bubble is left alone: the
   * reader wrote what they wrote, and the visible transcript should keep
   * saying so. Adding the canonical is the same additive move `resolve` makes
   * on the retrieval side — it can only make the search find more, never less.
   * The re-asked query now contains the name literally, so the next resolution
   * matches it exactly and the disclosure line drops away on its own.
   *
   * Nothing is written to the alias table. A medium hit means the alias exists
   * and is merely ambiguous; there is no schema for "this reader prefers this
   * canonical", and inventing one here would be a guess applied to every
   * future question.
   */
  const swapAlias = useCallback((assistantId: string, canonical: string) => {
    const assistantIndex = messagesRef.current.findIndex((message) => message.id === assistantId);
    const userMessage = assistantIndex > 0 ? messagesRef.current[assistantIndex - 1] : undefined;
    if (!userMessage || userMessage.role !== "user" || !canonical) return;
    void send(
      `${userMessage.content} ${canonical}`,
      userMessage.context,
      userMessage.contextCfi,
      userMessage.contextAnalysis,
      {
        replaceAssistantId: assistantId,
        contextKind: userMessage.contextKind,
        contexts: userMessage.contexts,
      },
    );
  }, [send]);

  /**
   * Ask the same question again after a failure, replacing the error in place.
   * Marked as a retry so the router reconsiders a model it is cooling — the
   * user pressing this is a better signal than Lantern's own guess at when the
   * model recovers.
   */
  const retryFailed = useCallback((assistantId: string) => {
    const assistantIndex = messagesRef.current.findIndex((message) => message.id === assistantId);
    const userMessage = assistantIndex > 0 ? messagesRef.current[assistantIndex - 1] : undefined;
    if (!userMessage || userMessage.role !== "user") return;
    void send(
      userMessage.content,
      userMessage.context,
      userMessage.contextCfi,
      userMessage.contextAnalysis,
      {
        replaceAssistantId: assistantId,
        contextKind: userMessage.contextKind,
        contexts: userMessage.contexts,
        retry: true,
      },
    );
  }, [send]);

  const setSpoilerGuardEnabled = useCallback(async (enabled: boolean) => {
    if (!spoilerSettingKey) return;
    await saveSetting(spoilerSettingKey, enabled ? "on" : "off");
  }, [saveSetting, spoilerSettingKey]);

  const cancel = useCallback(() => {
    if (!activeRequestIdRef.current && !streamingRef.current) return;
    const assistantId = activeAssistantIdRef.current;
    const replacement = activeReplacementRef.current;
    activeReplacementRef.current = null;
    stopActiveStream();
    if (!assistantId || !mountedRef.current) return;
    updateMessages((current) => (
      replacement
        ? current.map((message) => message.id === assistantId ? replacement : message)
        : current.filter((message) => (
            message.id !== assistantId
            || Boolean(message.content.trim())
            || Boolean(message.reasoning?.trim())
          ))
    ));
  }, [stopActiveStream]);

  const deleteChat = useCallback(async (id: string): Promise<boolean> => {
    const currentBookId = bookId;
    if (!currentBookId) return false;

    // Cancel active stream if deleting the streaming chat
    if (id === chatIdRef.current && streamingRef.current) {
      stopActiveStream();
    }

    // Call sites fire-and-forget this. Contain a backend failure here so it
    // can't surface as an unhandled rejection, and skip the post-delete
    // navigation so the chat that's still present stays selected.
    try {
      await invoke("delete_chat", { chatId: id });
    } catch (err) {
      console.error("Failed to delete chat:", err);
      return false;
    }
    const updatedChats = await refreshChats(currentBookId);

    if (id === chatIdRef.current) {
      if (updatedChats.length > 0) {
        await loadChat(updatedChats[0].id);
      } else {
        // No chats left — show empty state, lazy create on next send
        chatLoadGenerationRef.current += 1;
        loadingChatRef.current = false;
        setLoadingChat(false);
        setChatId(null);
        chatIdRef.current = null;
        updateMessages([]);
      }
    }
    return true;
  }, [bookId, refreshChats, loadChat, stopActiveStream]);

  const renameChat = useCallback(async (id: string, title: string) => {
    await invoke("rename_chat", { chatId: id, title });
    setChats((prev) => prev.map((c) => c.id === id ? { ...c, title } : c));
  }, []);

  const reset = useCallback(async () => {
    if (!bookId) return;
    // Stop any active stream
    if (streamingRef.current || activeRequestIdRef.current) stopActiveStream();
    // A reset wins over an older initialize still reading the previous chat.
    // Otherwise that request can land a moment later and put the history back
    // underneath a fresh selection.
    initializationGenerationRef.current += 1;
    chatLoadGenerationRef.current += 1;
    loadingChatRef.current = false;
    setLoadingChat(false);
    initializationPromiseRef.current = null;
    initializedBookRef.current = bookId;
    setInitializingSynced(false);
    titleGenerationRef.current += 1;
    setTitling(false);
    // Show empty state, lazy create on next send
    setChatId(null);
    chatIdRef.current = null;
    updateMessages([]);
  }, [bookId, stopActiveStream]);

  return {
    messages,
    streaming,
    groundingStatus,
    summaryProgress,
    bookAiState,
    summariesAuto,
    newPassageStartsNewChat: settings.ai_new_passage_new_chat !== "false",
    newPassageStartsNewChatWhileOpen: settings.ai_new_passage_new_chat_while_open !== "false",
    resumeChatAtSamePassage: settings.ai_resume_chat_at_same_passage !== "false",
    spoilerGuardEnabled,
    setSpoilerGuardEnabled,
    prepareBookOverview,
    cancel,
    titling,
    initializing: initializing || loadingChat,
    send,
    retryWithWholeBook,
    retryFailed,
    swapAlias,
    reset,
    initialize,
    chatId,
    chats,
    loadChat,
    findChatIdByContextCfi,
    createChat,
    deleteChat,
    renameChat,
  };
}
