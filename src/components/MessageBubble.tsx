import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronRight, Loader2, Quote } from "./icons.ts";
import type { AiChatRoute, ChatMessage, CitedSource, QuotedSource, SectionContextMetadata } from "../hooks/useAiChat";
import { aiFailureOf, aiFailureSentence, isAiFailureContent, isLocalService, parseAiFailure, serviceNameOf, spaceCjkLatin } from "../utils/aiFailure";
import AiFailureNotice from "./AiFailureNotice";
import AiSwitchNote from "./AiSwitchNote";
import { AliasDisclosureLine, AliasResolutionFooter } from "./AliasDisclosure";
import AiMarkdown from "./ai-markdown/AiMarkdown";
import CitationChip from "./ai-markdown/CitationChip";
import QuoteChip from "./ai-markdown/QuoteChip";
import { citedSourcesInContent, quotedSourcesInContent } from "./citation-markers";

// Answers fill the column they are given — a percentage cap only strands
// whitespace in the reader's side panel, which is already narrow. The ch cap
// keeps the line measure readable in the full-width chats page instead.
const ANSWER_WIDTH = "w-full max-w-[68ch]";

function subscribeToNetwork(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/** The quiet row under an answer waiting for its service: what it waits for,
 *  and that it carries on by itself. Nothing to press: the point is that the
 *  reader has nothing to do. Follows the network while it is shown. */
function AnswerWaitingRow({ failure, spaced }: { failure: string; spaced: boolean }) {
  const { t } = useTranslation();
  const online = useSyncExternalStore(subscribeToNetwork, () => navigator.onLine, () => true);
  const service = parseAiFailure(failure)?.services[0];
  // A model on this machine or the local network does not need the network:
  // offline or not, it is that service the answer waits for.
  const text = online || (service && isLocalService(service))
    ? t("ai.answer.waitingService", {
        service: service ? serviceNameOf(service, t) : t("ai.failure.thisService"),
      })
    : t("ai.answer.waitingOffline");
  return (
    <div role="status" className={`${spaced ? "mt-3 " : ""}text-caption text-text-muted`}>
      {spaceCjkLatin(text)}
    </div>
  );
}

interface MessageBubbleProps {
  msg: ChatMessage;
  messages: ChatMessage[];
  streaming: boolean;
  onNavigateToCfi?: (cfi: string) => void;
  onNavigateToSource?: (source: CitedSource) => void;
  /** Jump to an example sentence — in a different book, so this leaves the
   *  current one. Absent on surfaces that cannot navigate, and the chips then
   *  render inert rather than disappearing: the answer still says where its
   *  example came from. */
  onNavigateToQuote?: (quote: QuotedSource) => void;
  onRetryWithWholeBook?: (assistantId: string) => void;
  /** Ask the same question again, looking past any cooldown. */
  onRetry?: (assistantId: string) => void;
  /** 接着写: carry a cut-off answer on from where it stops. */
  onContinue?: (assistantId: string) => void;
  onQuoteReply?: (text: string) => void;
  /** Re-asks the current turn's question naming a specific person — wires the
   *  medium-confidence "try X instead" link (state 6). Left unwired by both
   *  current callers (AiPanel, ChatDetailView); see AliasDisclosure.tsx. */
  onSwapAlias?: (assistantId: string, canonical: string) => void;
}

function isSectionRoute(route?: AiChatRoute): boolean {
  return route === "current_section"
    || route === "current_section_vocabulary"
    || route === "current_section_unavailable";
}

function isUnavailableRoute(route?: AiChatRoute): boolean {
  return route === "current_section_unavailable"
    || route === "whole_book_unavailable"
    || route === "whole_book_vocabulary_unavailable";
}

function isViewportRoute(route?: AiChatRoute): boolean {
  return route === "viewport_context" || route === "viewport_context_vocabulary";
}

function SectionContextNotice({
  route,
  context,
}: {
  route?: AiChatRoute;
  context?: SectionContextMetadata;
}) {
  const { t } = useTranslation();
  if (isViewportRoute(route)) {
    return (
      <span className="mt-2 inline-flex rounded bg-bg-muted px-1.5 py-0.5 text-micro text-text-muted">
        {t("ai.sectionContext.viewport")}
      </span>
    );
  }
  if (!isSectionRoute(route) && !isUnavailableRoute(route)) return null;
  if (!isUnavailableRoute(route) && !context) return null;
  const unavailableNotice = (
    <div
      role="status"
      className="mt-2 flex items-start gap-1.5 border-t border-border pt-2 text-caption text-text-muted"
    >
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span>{t(route === "whole_book_vocabulary_unavailable"
        ? "ai.sectionContext.wholeBookVocabularyUnavailable"
        : route === "whole_book_unavailable"
          ? "ai.sectionContext.wholeBookUnavailable"
          : "ai.sectionContext.unavailable")}</span>
    </div>
  );
  if (isUnavailableRoute(route)) {
    return unavailableNotice;
  }
  if (!context) return null;
  if (context.totalChunks === 0 || context.visibleChunks === 0) {
    return unavailableNotice;
  }

  if (!context.truncated && !context.spoilerLimited) {
    return (
      <span className="mt-2 inline-flex rounded bg-bg-muted px-1.5 py-0.5 text-micro text-text-muted">
        {t("ai.sectionContext.source")}
      </span>
    );
  }

  const details: string[] = [];
  if (context.spoilerLimited) {
    details.push(t("ai.sectionContext.spoilerLimited", {
      visible: context.visibleChunks,
      total: context.totalChunks,
    }));
  }
  if (context.truncated) {
    details.push(t("ai.sectionContext.truncated", {
      selected: context.selectedChunks,
      visible: context.visibleChunks,
    }));
  }
  return (
    <div
      role="status"
      title={t("ai.sectionContext.details", {
        selectedTokens: context.selectedTokens,
        visibleTokens: context.visibleTokens,
        totalTokens: context.totalTokens,
      })}
      className="mt-2 flex items-start gap-1.5 border-t border-border pt-2 text-caption text-text-muted"
    >
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span>{details.join(" ")}</span>
    </div>
  );
}

function MessageBubble({ msg, messages, streaming, onNavigateToCfi, onNavigateToSource, onNavigateToQuote, onRetryWithWholeBook, onRetry, onContinue, onQuoteReply, onSwapAlias }: MessageBubbleProps) {
  const { t } = useTranslation();
  const isLast = msg === messages[messages.length - 1];
  const [reasoningExpanded, setReasoningExpanded] = useState<boolean | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const reasoningRef = useRef<HTMLDivElement>(null);
  const reasoningWasInProgress = useRef(false);
  const waiting = msg.role === "assistant" && streaming && isLast && msg.waitingFor !== undefined;
  const reasoningInProgress = msg.role === "assistant" && streaming && isLast && !msg.content && !waiting;
  const reasoningOpen = reasoningExpanded ?? reasoningInProgress;

  // Keep the newest model-provided reasoning visible while it streams, then
  // close it as soon as the answer itself takes over.
  useEffect(() => {
    if (reasoningWasInProgress.current && !reasoningInProgress) {
      setReasoningExpanded(false);
    }
    reasoningWasInProgress.current = reasoningInProgress;
  }, [reasoningInProgress]);

  // Seconds spent thinking, counted while it happens and kept once it ends.
  // Only measured live: a reloaded conversation never saw the clock run, and
  // shows the plain label rather than a guessed duration.
  const [thinkingSeconds, setThinkingSeconds] = useState<number | null>(null);
  useEffect(() => {
    if (!reasoningInProgress) return;
    const startedAt = Date.now();
    setThinkingSeconds(0);
    const timer = window.setInterval(() => {
      setThinkingSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [reasoningInProgress]);

  useEffect(() => {
    if (!reasoningInProgress || !reasoningOpen) return;
    const element = reasoningRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [msg.reasoning, reasoningInProgress, reasoningOpen]);
  // One quote lives in the message's own columns; stacked quotes in metadata.
  const quotes = msg.contexts?.length
    ? msg.contexts
    : msg.context
      ? [{ text: msg.context, kind: msg.contextKind, cfi: msg.contextCfi }]
      : [];

  if (msg.role === "assistant") {
    const failure = isAiFailureContent(msg.content) ? parseAiFailure(msg.content) : null;
    if (failure) {
      // Retry is offered even while the route is cooling: a cooldown is
      // Lantern's own guess at when the model recovers, and the user pressing
      // it is a better signal than the guess.
      return (
        <div className={`bg-bg-surface rounded-xl px-[13px] py-[13px] ${ANSWER_WIDTH}`}>
          <AiFailureNotice
            failure={failure}
            onRetry={onRetry ? () => onRetry(msg.id) : undefined}
            textClassName="text-callout text-text-muted"
            // Only the answer the reader is waiting on retries by itself;
            // an older one stays as it is until they press Retry.
            autoRetry={isLast && !streaming}
          />
        </div>
      );
    }
    const hasReasoning = Boolean(msg.reasoning?.trim());
    const showReasoning = hasReasoning || reasoningInProgress;
    const sources = msg.sources ?? [];
    const citedSources = citedSourcesInContent(msg.content, sources);
    // Not `quotes` — that name already belongs to what the reader quoted into
    // this turn, which is the opposite direction of travel.
    const exampleQuotes = msg.quotes ?? [];
    const usedQuotes = quotedSourcesInContent(msg.content, exampleQuotes);
    const quoteLabel = (quote: QuotedSource) => t("ai.quoteChipLabel", { book: quote.bookTitle });
    const settled = !(streaming && isLast) && Boolean(msg.content);
    const assistantIndex = messages.indexOf(msg);
    const precedingUser = assistantIndex > 0 ? messages[assistantIndex - 1] : undefined;
    const precedingUserContent = precedingUser?.role === "user" ? precedingUser.content : "";

    // Quote what the reader highlighted inside this answer, or the whole answer
    // when nothing is highlighted. The range has to be tested against this
    // bubble: a selection left over in another message would otherwise be
    // quoted as if it came from this one.
    const handleQuote = () => {
      const selection = window.getSelection();
      const selected = selection?.toString().trim();
      const insideThisBubble = Boolean(
        selected
        && selection?.rangeCount
        && bubbleRef.current?.contains(selection.getRangeAt(0).commonAncestorContainer),
      );
      onQuoteReply?.(insideThisBubble ? (selected as string) : msg.content);
    };

    return (
      <div ref={bubbleRef} className={`group bg-bg-surface rounded-xl px-[13px] py-[13px] ${ANSWER_WIDTH}`}>
        {showReasoning && (
          <div className={msg.content ? "mb-2" : ""}>
            <button
              type="button"
              aria-expanded={reasoningOpen}
              onClick={() => setReasoningExpanded(!reasoningOpen)}
              className="flex w-full items-center gap-1.5 text-left text-caption font-medium text-text-muted hover:text-text-primary cursor-pointer"
            >
              <ChevronRight
                size={14}
                aria-hidden="true"
                className={`shrink-0 transition-transform duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${reasoningOpen ? "rotate-90" : ""}`}
              />
              {reasoningInProgress && <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />}
              <span>{t("ai.reasoning")}</span>
              {/* Tabular figures: the counter ticks every second and must not
                  nudge the label beside it as 9 becomes 10. */}
              {thinkingSeconds !== null && (
                <span className="tabular-nums font-normal">
                  {t("ai.thinkingSeconds", { seconds: thinkingSeconds })}
                </span>
              )}
            </button>
            {/* Grows on a grid track (`.motion-collapse`) — no height is
                measured, so it follows the reasoning as it streams in. Kept
                mounted while closed so the track has something to animate. */}
            <div className="motion-collapse" data-open={reasoningOpen ? "true" : "false"} aria-hidden={!reasoningOpen}>
              <div>
                <div
                  ref={reasoningRef}
                  aria-busy={reasoningInProgress}
                  className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-bg-muted px-2.5 py-2 text-caption leading-[18px] text-text-muted"
                >
                  {hasReasoning ? msg.reasoning : (
                    <div role="status" aria-label={t("ai.thinking")} className="space-y-2 py-0.5">
                      <span className="sr-only">{t("ai.thinking")}</span>
                      <div aria-hidden="true" className="h-2.5 w-4/5 animate-pulse rounded bg-border/70" />
                      <div aria-hidden="true" className="h-2.5 w-3/5 animate-pulse rounded bg-border/50" />
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
        {msg.aliasResolution && (
          <AliasDisclosureLine
            resolution={msg.aliasResolution}
            precedingUserContent={precedingUserContent}
            bookId={msg.bookId}
            onSwapAlias={onSwapAlias ? (canonical) => onSwapAlias(msg.id, canonical) : undefined}
          />
        )}
        {msg.content ? (
          <div>
            <AiMarkdown
              size="chat"
              streaming={streaming && isLast}
              sources={sources}
              onNavigateToSource={onNavigateToSource}
              quotes={exampleQuotes}
              onNavigateToQuote={onNavigateToQuote}
              quoteLabel={quoteLabel}
            >
              {msg.content}
            </AiMarkdown>
            {streaming && msg.content && isLast && !waiting && (
              <Loader2 size={14} className="icon-inline ml-1 animate-spin text-text-muted" />
            )}
          </div>
        ) : null}
        {waiting && (
          <AnswerWaitingRow failure={msg.waitingFor ?? ""} spaced={Boolean(msg.content || showReasoning)} />
        )}
        {/* An answer that ended before the model finished it says so, in
            the same quiet row as the reading-protection notice. Only the
            last answer can be continued, so the text stays in order. */}
        {msg.incomplete && !(streaming && isLast) && (
          <div className={`${msg.content || showReasoning ? "mt-3 " : ""}flex flex-wrap items-center justify-between gap-2 text-caption text-text-muted`}>
            {/* Why, in the words every AI failure uses, when this device
                knows: the answer gave up after trying again. */}
            <span>{msg.cutReason ? aiFailureSentence(aiFailureOf(msg.cutReason), t) : t(`ai.answer.${msg.incomplete}`)}</span>
            {/* A stored answer carries on; an empty one (the app quit before
                its first word) asks the question again. One cut for length
                has no room to carry on. */}
            {onContinue && msg.incomplete !== "too_long" && (msg.dbId || !msg.content) && isLast && !streaming && (
              <button
                type="button"
                onClick={() => onContinue(msg.id)}
                className="font-medium text-accent-text hover:opacity-75"
              >
                {t("ai.answer.continue")}
              </button>
            )}
          </div>
        )}
        {settled && msg.aliasResolution?.confidence === "low" && (
          <AliasResolutionFooter message={msg} precedingUserContent={precedingUserContent} />
        )}
        {/* Wraps: a vocabulary answer can cite thirty-odd sources, and one
            unwrapped row of chips overflows the bubble and gives the whole
            message list a horizontal scrollbar. */}
        {citedSources.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1">
            <span className="mr-1 text-caption text-text-muted">{t("ai.sources")}</span>
            {citedSources.map((source) => (
              <CitationChip key={source.marker} source={source} onClick={() => onNavigateToSource?.(source)} />
            ))}
          </div>
        )}
        {/* Its own row rather than more chips in the sources row. These point
            out of this book entirely, and a reader scanning 「来源」 for what
            grounded the answer should not have to check each chip for whether
            it will take them somewhere else. */}
        {usedQuotes.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1">
            <span className="mr-1 text-caption text-text-muted">{t("ai.quotedExamples")}</span>
            {usedQuotes.map((quote) => (
              <QuoteChip
                key={quote.marker}
                quote={quote}
                label={quoteLabel(quote)}
                onClick={onNavigateToQuote ? () => onNavigateToQuote(quote) : undefined}
              />
            ))}
          </div>
        )}
        {!(streaming && isLast) && (
          <SectionContextNotice route={msg.route} context={msg.sectionContext} />
        )}
        {/* A conversation that quietly loses its opening reads as the
            assistant forgetting; if the budget had to drop turns, say so. */}
        {(msg.contextBudget?.historyOmitted ?? 0) > 0 && !(streaming && isLast) && (
          <div className="mt-3 text-caption text-text-muted">
            {t("ai.contextBudget.historyOmitted", { messages: msg.contextBudget?.historyOmitted })}
          </div>
        )}
        {msg.spoilerGuard?.active && !(streaming && isLast) && (
          msg.spoilerGuard.wholeBookIntent ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-caption text-text-muted">
              <span>{t("ai.spoilerGuard.notice", { progress: msg.spoilerGuard.progress })}</span>
              {onRetryWithWholeBook && msg.dbId && isLast && (
                <button
                  type="button"
                  onClick={() => onRetryWithWholeBook(msg.id)}
                  className="font-medium text-accent-text hover:opacity-75"
                >
                  {t("ai.spoilerGuard.retryWholeBook")}
                </button>
              )}
            </div>
          ) : (
            <span
              title={t("ai.spoilerGuard.badgeHint")}
              className="mt-2 inline-flex rounded bg-bg-muted px-1.5 py-0.5 text-micro text-text-muted"
            >
              {t("ai.spoilerGuard.badge")}
            </span>
          )
        )}
        {/* Another model wrote this because the first needs the reader. */}
        {msg.routeSwitch && !(streaming && isLast) && <AiSwitchNote change={msg.routeSwitch} />}
        {settled && onQuoteReply && (
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              onClick={handleQuote}
              title={t("ai.quoteReply.hint")}
              className="flex items-center gap-1 rounded px-1 py-0.5 text-caption text-text-muted opacity-0 transition-opacity hover:text-text-primary focus-visible:opacity-100 group-hover:opacity-100 touch:opacity-100 cursor-pointer"
            >
              <Quote size={12} />
              {t("ai.quoteReply.action")}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] flex flex-col gap-1.5">
        {quotes.map((quote) => (
          <button
            key={`${quote.kind ?? "passage"}:${quote.text}`}
            onClick={() => quote.cfi && onNavigateToCfi?.(quote.cfi)}
            className={`border-l-2 border-accent pl-3 pt-0.5 text-left ${
              quote.cfi && onNavigateToCfi ? "cursor-pointer hover:opacity-70" : "cursor-default"
            }`}
          >
            {/* Without the label a quoted answer reads as book text, which is
                exactly the confusion the separate context kind exists to avoid. */}
            {quote.kind === "reply" && (
              <p className="text-caption font-medium text-text-muted">
                {t("aiPanel.quoteChip.replyLabel")}
              </p>
            )}
            <p className="text-caption italic text-text-muted line-clamp-2">
              {quote.text}
            </p>
          </button>
        ))}
        <div className="bg-bg-input rounded-xl px-[13px] py-[13px]">
          <p className="text-callout text-text-primary leading-5 tracking-[-0.15px]">
            {msg.content}
          </p>
        </div>
      </div>
    </div>
  );
}

// Opening the selection menu updates Reader state outside this subtree. Keeping
// a settled message's DOM intact is what preserves the browser's native blue
// selection instead of making it jump to a surviving node or disappear.
export default memo(MessageBubble);
