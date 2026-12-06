import { useState, useEffect, useRef, useCallback, memo } from "react";
import { Presence } from "./presence";
import { pushKeyLayer } from "./layer-stack";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  BookOpen,
  Check,
  Database,
  AiMark,
  MoreHorizontal,
  Pencil,
  Plus,
  ChevronDown,
  ChevronUp,
  Trash2,
  X,
} from "./icons.ts";
import ChatComposer, { MenuButton, MenuHeading, MenuRow } from "./composer/ChatComposer";
import { useJumpToLatest } from "./composer/useJumpToLatest";
import { ToggleTrack } from "./ui/Toggle";
import { emptyTitleKey, placeholderKey, type ComposerScene } from "./composer/composer-prompts";
import { useAiChat } from "../hooks/useAiChat";
import { usePinnedQuestionScroll } from "../hooks/usePinnedQuestionScroll";
import { timeAgo } from "../utils/timeAgo";
import MessageBubble from "./MessageBubble";
import type { AiChatScope, CitedSource, ContextKind, QuotedSource } from "../hooks/useAiChat";
import IndexManagerModal from "./IndexManagerModal";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useIsNarrow } from "../hooks/useIsNarrow";
import { usePanelTextSelection, type PanelSelectionSource } from "../hooks/usePanelTextSelection";
import { chatSendHintKey, isSendKey } from "./chat-input-keys";
import { isPaletteRowActivation } from "./command-palette/palette-model";
import { platform } from "../services/platform";
import { passageRoute } from "../hooks/aiChatRouting";
import Spinner from "./ui/Spinner";

interface AiPanelProps {
  active: boolean;
  bookId?: string;
  bookTitle?: string;
  bookAuthor?: string;
  currentChapter?: string;
  currentSectionIndex?: number;
  currentScopeStartIndex?: number;
  currentScopeEndIndex?: number;
  currentScopeAmbiguous?: boolean;
  getViewportText?: () => string | undefined;
  /** The reader's live selection, read when the composer is used. */
  getSelectionQuote?: () => { text: string; cfi?: string } | undefined;
  context?: { text: string; cfi?: string; analysis?: string; focusWord?: string };
  initialChatId?: string;
  onContextConsumed?: () => void;
  onNavigateToCfi?: (cfi: string) => void;
  onNavigateToSource?: (source: CitedSource) => void;
  onNavigateToQuote?: (quote: QuotedSource) => void;
  /** Answers are lookup surfaces too: double-click a word, or select a phrase. */
  onLookupWord?: (event: ReactMouseEvent<HTMLElement>) => void;
  onSelectText?: (source: PanelSelectionSource) => void;
  /** Whether an answer is being written — the reader's bookmark ear keeps it in reach while the card is shut. */
  onStreamingChange?: (streaming: boolean) => void;
  /** The reader is on the last page of a chapter: the composer's prompt turns to the chapter just read. */
  atChapterEnd?: boolean;
}

const SCOPE_OPTIONS: AiChatScope[] = ["auto", "selection", "section", "book"];

interface ComposerQuote {
  text: string;
  /** Absent means a book passage; "reply" quotes the assistant's own words. */
  kind?: ContextKind;
  cfi?: string;
  analysis?: string;
  /** Set when the quote came from a lookup on one word — see `focus-word.ts`.
   *  The whole card rides in `text`; this is the word to fetch examples for. */
  focusWord?: string;
}

function quoteIdentity(quote: ComposerQuote): string {
  return quote.cfi ? `passage:${quote.cfi}` : `${quote.kind ?? "passage"}:${quote.text}`;
}

function AiPanel({ active, bookId, bookTitle, bookAuthor, currentChapter, currentSectionIndex, currentScopeStartIndex, currentScopeEndIndex, currentScopeAmbiguous, getViewportText, getSelectionQuote, context, initialChatId, onContextConsumed, onNavigateToCfi, onNavigateToSource, onNavigateToQuote, onLookupWord, onSelectText, onStreamingChange, atChapterEnd = false }: AiPanelProps) {
  const { t } = useTranslation();
  const coarsePointer = useCoarsePointer();
  const isNarrow = useIsNarrow();

  const {
    messages, streaming, send, retryWithWholeBook, retryFailed, continueAnswer, swapAlias, cancel, initialize,
    chatId, chats, titling, initializing, groundingStatus, summaryProgress, bookAiState,
    newPassageStartsNewChat, newPassageStartsNewChatWhileOpen, resumeChatAtSamePassage,
    summariesAuto, spoilerGuardEnabled, setSpoilerGuardEnabled, prepareBookOverview, loadChat, findChatIdByContextCfi, deleteChat, renameChat, reset,
  } = useAiChat(bookId, {
    title: bookTitle,
    author: bookAuthor,
    chapter: currentChapter,
    sectionIndex: currentSectionIndex,
    scopeStartIndex: currentScopeStartIndex,
    scopeEndIndex: currentScopeEndIndex,
    scopeAmbiguous: currentScopeAmbiguous,
    getViewportText,
  });
  useEffect(() => {
    onStreamingChange?.(streaming);
  }, [streaming, onStreamingChange]);

  const [input, setInput] = useState("");
  // Manual scope chip. Sticky within this panel; switching books resets it
  // (chat switches reset it in their handlers — lazy chat creation on first
  // send must not clear a deliberate pick).
  const [scope, setScope] = useState<AiChatScope>("auto");
  useEffect(() => {
    setScope("auto");
  }, [bookId]);
  // Quotes stack: picking a second one adds to the first rather than replacing
  // it, so a reply and a passage can be asked about in the same question.
  const [pendingQuotes, setPendingQuotes] = useState<ComposerQuote[]>([]);
  // A passage selected in the reader, picked up when the composer is used. Kept
  // apart from pendingQuote (an explicit Quote action) so dismissing one never
  // swallows the other, and so a dismissal can be remembered per passage.
  const [autoQuote, setAutoQuote] = useState<ComposerQuote | undefined>();
  const dismissedSelectionRef = useRef<string | undefined>(undefined);
  const panelWasActiveRef = useRef(false);
  const contextRoutingGenerationRef = useRef(0);
  const [contextRouting, setContextRouting] = useState(false);
  const visibleChatIdRef = useRef(chatId);
  useEffect(() => {
    visibleChatIdRef.current = chatId;
  }, [chatId]);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // The chat list is a layer of its own: Escape (and Android's back) closes it
  // before anything under it, the panel included.
  useEffect(() => {
    if (!pickerOpen) return;
    return pushKeyLayer({ onEscape: () => setPickerOpen(false) });
  }, [pickerOpen]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [newChatFlash, setNewChatFlash] = useState(false);
  const [indexOpen, setIndexOpen] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const {
    scrollerRef: messagesScrollRef, listRef: messageListRef, questionAnchorRef,
    tailSpacerRef, lastQuestionIndex, pinLatestQuestion,
  } = usePinnedQuestionScroll(chatId, messages);
  const { selectionProps } = usePanelTextSelection(onSelectText, messagesScrollRef);
  const { far: farFromLatest, jump: jumpToLatest } = useJumpToLatest(messagesScrollRef, messageListRef, messages.length);
  // The clock and a seed for the composer's rotating prompt. Read when the
  // panel opens and on each new or switched discussion, never while typing,
  // so the line does not change under the reader's eyes.
  const [promptClock, setPromptClock] = useState(() => ({ hour: new Date().getHours(), seed: Math.floor(Math.random() * 12) }));
  const turnPrompt = useCallback(() => {
    setPromptClock((prev) => ({ hour: new Date().getHours(), seed: prev.seed + 1 }));
  }, []);
  const { hour, seed: promptSeed } = promptClock;
  useEffect(() => {
    if (active) turnPrompt();
  }, [active, turnPrompt]);

  const currentChat = chats.find((c) => c.id === chatId);

  // Initialize on mount / bookId change. Always loads the existing session
  // chat (or empty state when none) — Quote attaches to that chat rather than
  // starting a fresh one.
  useEffect(() => {
    initialize();
  }, [initialize]);

  // Load specific chat when navigating from ChatsPage. Spent once per id:
  // `chats` also grows when the reader sends the first message of a brand-new
  // chat, and reloading the arrival chat then would cancel that answer.
  const arrivalChatLoadedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!initialChatId || chats.length === 0) return;
    if (arrivalChatLoadedRef.current === initialChatId) return;
    arrivalChatLoadedRef.current = initialChatId;
    loadChat(initialChatId);
  }, [initialChatId, chats.length, loadChat]);

  // Focus title input when editing
  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const readSelection = useCallback((): ComposerQuote | undefined => {
    const found = getSelectionQuote?.();
    if (!found || quoteIdentity(found) === dismissedSelectionRef.current) return undefined;
    return found;
  }, [getSelectionQuote]);

  // Focusing the composer is the moment the reader turns a selection into a
  // question, so that is when the chip appears. Re-reading on every focus also
  // clears a chip whose selection has since gone away.
  const syncSelectionChip = useCallback(() => {
    setAutoQuote(readSelection());
  }, [readSelection]);

  const clearQuotes = () => {
    setPendingQuotes([]);
    setAutoQuote(undefined);
    dismissedSelectionRef.current = undefined;
  };

  const dismissQuote = (quote: ComposerQuote) => {
    if (quote !== autoQuote) {
      setPendingQuotes((current) => current.filter((item) => item !== quote));
      return;
    }
    // Remember which passage was waved off so refocusing does not resurrect it,
    // while a different selection still gets its own chip.
    dismissedSelectionRef.current = autoQuote ? quoteIdentity(autoQuote) : undefined;
    setAutoQuote(undefined);
  };

  const addQuote = useCallback((quote: ComposerQuote) => {
    setPendingQuotes((current) => (
      current.some((item) => quoteIdentity(item) === quoteIdentity(quote)) ? current : [...current, quote]
    ));
  }, []);

  // Book locations route conversations; display text never does. A reply quote
  // never enters this effect, and a detached quote without a location stays in
  // the visible conversation. Those two fixed rules keep summarising an answer
  // from unexpectedly navigating away.
  useEffect(() => {
    const wasActive = panelWasActiveRef.current;
    panelWasActiveRef.current = active;
    const generation = contextRoutingGenerationRef.current + 1;
    contextRoutingGenerationRef.current = generation;

    if (!active || !context) {
      setContextRouting(false);
      return;
    }

    if (!context.cfi) {
      addQuote(context);
      setAutoQuote(undefined);
      dismissedSelectionRef.current = undefined;
      onContextConsumed?.();
      return;
    }

    setContextRouting(true);
    setAutoQuote(undefined);
    dismissedSelectionRef.current = undefined;

    let disposed = false;
    void (async () => {
      const matchedChatId = resumeChatAtSamePassage
        ? await findChatIdByContextCfi(context.cfi as string)
        : undefined;
      if (disposed || contextRoutingGenerationRef.current !== generation) return;

      const route = passageRoute(wasActive, visibleChatIdRef.current, matchedChatId, {
        newPassageStartsNewChat,
        newPassageStartsNewChatWhileOpen,
      });
      if (route === "resume") {
        setPendingQuotes([context]);
        setInput("");
        setScope("auto");
        await loadChat(matchedChatId as string);
      } else if (route === "new") {
        setPendingQuotes([context]);
        setInput("");
        setScope("auto");
        await reset();
      } else {
        addQuote(context);
      }
      if (disposed || contextRoutingGenerationRef.current !== generation) return;
      setContextRouting(false);
      onContextConsumed?.();
    })();

    return () => {
      disposed = true;
    };
  }, [
    active,
    context,
    addQuote,
    findChatIdByContextCfi,
    loadChat,
    newPassageStartsNewChat,
    newPassageStartsNewChatWhileOpen,
    onContextConsumed,
    reset,
    resumeChatAtSamePassage,
  ]);

  // Quoting an answer is the start of a follow-up, so the composer takes focus.
  const quoteReply = useCallback((text: string) => {
    addQuote({ text, kind: "reply" });
    composerRef.current?.focus();
  }, [addQuote]);

  // Explicit quotes, plus the reader selection once the composer picked it up.
  const quoteChips = autoQuote && !pendingQuotes.some((quote) => quoteIdentity(quote) === quoteIdentity(autoQuote))
    ? [...pendingQuotes, autoQuote]
    : pendingQuotes;
  const composerScene: ComposerScene = quoteChips.length > 0 ? "selection" : atChapterEnd ? "chapterEnd" : "open";

  // The live selection still counts at send time even when the composer
  // never picked it up as a chip.
  const takeQuotes = (): ComposerQuote[] => {
    if (quoteChips.length > 0) return quoteChips;
    const selected = readSelection();
    return selected ? [selected] : [];
  };

  // Not `quotes[0]` — the lookup card is whichever chip carries a word, and a
  // reader can pin a passage before or after asking about the word.
  const takeFocusWord = (quotes: ComposerQuote[]) =>
    quotes.find((quote) => quote.focusWord)?.focusWord;

  const handleSend = () => {
    if (!input.trim() || streaming || initializing || contextRouting) return;
    pinLatestQuestion();
    const question = input;
    const quotes = takeQuotes();
    void send(input.trim(), quotes[0]?.text, quotes[0]?.cfi, quotes[0]?.analysis, {
      scope,
      contextKind: quotes[0]?.kind,
      contexts: quotes,
      focusWord: takeFocusWord(quotes),
    }).then((taken) => {
      // Not taken (this discussion is still writing an answer another view
      // started): the question waits in the composer, with its quotes.
      if (taken) return;
      setInput((current) => current || question);
      setPendingQuotes((current) => (current.length > 0 ? current : quotes));
    });
    clearQuotes();
    setInput("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSendKey(e, coarsePointer, platform.id)) {
      e.preventDefault();
      handleSend();
    } else if (e.key === "Escape" && quoteChips.length > 0) {
      e.preventDefault();
      dismissQuote(quoteChips[quoteChips.length - 1]);
    }
  };

  const handleTitleSubmit = () => {
    if (titleDraft.trim() && chatId) {
      renameChat(chatId, titleDraft.trim());
    }
    setEditingTitle(false);
  };

  const handleNewChat = () => {
    if (bookId) {
      reset(); // Clears state; DB record created lazily on first send
      setPickerOpen(false);
      setInput("");
      setScope("auto");
      clearQuotes();
      turnPrompt();
      setNewChatFlash(true);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setNewChatFlash(false));
      });
    }
  };

  const handleSelectChat = (id: string) => {
    loadChat(id);
    setPickerOpen(false);
    setScope("auto");
    turnPrompt();
  };

  // "Don't give away what comes next" and the book index: in the header's "…"
  // and the composer's "+", the same two rows.
  const toolRows = (close: () => void) => (
    <>
      <MenuRow
        role="menuitemcheckbox"
        checked={spoilerGuardEnabled}
        disabled={!bookId}
        icon={<BookOpen size={14} />}
        label={t("ai.spoilerGuard.badge")}
        trailing={<ToggleTrack checked={spoilerGuardEnabled} size="sm" />}
        onSelect={() => void setSpoilerGuardEnabled(!spoilerGuardEnabled)}
      />
      <MenuRow
        disabled={!bookId}
        icon={<Database size={14} />}
        label={t("ai.indexEntry")}
        onSelect={() => { close(); setIndexOpen(true); }}
      />
    </>
  );

  const statusRows = groundingStatus === "building" || (summaryProgress && (summaryProgress.phase === "sections" || summaryProgress.phase === "book")) ? (
    <>
      {groundingStatus === "building" && (
        <p role="status" className="flex items-center gap-1.5 text-caption text-text-muted">
          <Spinner size="sm" />
          {t("ai.groundingPreparing")}
        </p>
      )}
      {summaryProgress && (summaryProgress.phase === "sections" || summaryProgress.phase === "book") && (
        <p role="status" className="flex items-center gap-1.5 text-caption text-text-muted">
          <Spinner size="sm" />
          {t("ai.overviewPreparing", { done: summaryProgress.done, total: summaryProgress.total })}
        </p>
      )}
    </>
  ) : null;

  /**
   * Quote chip — passage to attach to the next message, from an explicit
   * Quote action or from whatever is selected in the reader. Narrow, it sits
   * at the top of the sheet, right under the header: the sheet opens from a
   * sentence, and that sentence is the first thing it should show.
   */
  const quoteChipList = quoteChips.length > 0 ? (
    <>
        {quoteChips.map((quote) => (
          <div
            key={quoteIdentity(quote)}
            className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-accent-bg border-l-2 border-accent"
          >
            <div className="flex-1 min-w-0">
              {quote.kind === "reply" && (
                <p className="text-caption font-medium text-text-muted tracking-[-0.08px]">
                  {t("aiPanel.quoteChip.replyLabel")}
                </p>
              )}
              <p className="text-caption italic text-text-muted line-clamp-2 tracking-[-0.08px]">
                {quote.text}
              </p>
            </div>
            <button
              onClick={() => dismissQuote(quote)}
              title={t("aiPanel.quoteChip.dismiss")}
              aria-label={t("aiPanel.quoteChip.dismiss")}
              className="shrink-0 size-[18px] flex items-center justify-center rounded hover:bg-bg-input cursor-pointer"
            >
              <X size={13} className="text-text-muted" />
            </button>
          </div>
        ))}
    </>
  ) : null;

  return (
    <div className="flex flex-col h-full md:bg-bg-muted">
      {/* Header */}
      <div className="flex items-center gap-2 px-4 h-[63px] shrink-0 relative">
        <div className="flex items-center gap-2.5 min-w-0">
          <AiMark size={20} className="text-text-muted shrink-0" />
          {editingTitle ? (
            <input
              ref={titleInputRef}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={handleTitleSubmit}
              onKeyDown={(e) => {
                if (isPaletteRowActivation(e.nativeEvent)) handleTitleSubmit();
                if (e.key === "Escape") setEditingTitle(false);
              }}
              className="text-subhead font-semibold text-text-primary bg-transparent outline-none border-b border-accent w-full min-w-0"
            />
          ) : (
            <button
              onClick={() => setPickerOpen(!pickerOpen)}
              onDoubleClick={() => {
                if (titling) return;
                setTitleDraft(currentChat?.title || t("ai.newChat"));
                setEditingTitle(true);
              }}
              className="flex items-center gap-1.5 min-w-0 cursor-pointer"
            >
              {titling ? (
                <span className="flex items-center gap-1.5 text-subhead font-semibold text-text-muted tracking-[-0.23px]">
                  <Spinner size="md" />
                  {t("ai.generatingTitle")}
                </span>
              ) : (
                <span className="text-subhead font-semibold text-text-primary tracking-[-0.23px] truncate">
                  {currentChat?.title || t("ai.newChat")}
                </span>
              )}
              {pickerOpen ? (
                <ChevronUp size={14} className="text-text-muted shrink-0" />
              ) : (
                <ChevronDown size={14} className="text-text-muted shrink-0" />
              )}
            </button>
          )}
          {/* Mouse users reach rename through the title's onDoubleClick. On a
              coarse pointer that gesture is unreachable (see ChatDetailView for
              why), so the only affordance is this pencil — shown next to the
              title rather than folded into a long press, which has no visible
              hint that it exists.

              Held back until the chat exists: the DB record is created lazily
              on the first send (`handleNewChat`), and `handleTitleSubmit` needs
              an id, so before then a rename would accept the typed title and
              silently drop it. A mouse user can stumble into that too, but they
              still have the picker and the double-click; here the pencil would
              be the one visible rename control, and it would be lying. */}
          {coarsePointer && !editingTitle && chatId && (
            <button
              type="button"
              onClick={() => {
                if (titling) return;
                setTitleDraft(currentChat?.title || t("ai.newChat"));
                setEditingTitle(true);
              }}
              aria-label={t("chats.rename")}
              className="tap-44 flex size-6 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-input"
            >
              <Pencil size={13} />
            </button>
          )}
        </div>
        {/* Title on the left; on the right only "new discussion" and "…",
            side by side — not tools spread across the bar. */}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleNewChat}
            aria-label={t("ai.newChat")}
            title={t("ai.newChat")}
            className="flex size-8 touch:size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary hover:bg-text-primary/[0.06]"
          >
            <Plus size={17} />
          </button>
          <MenuButton
            label={t("ai.panel.more")}
            icon={<MoreHorizontal size={18} />}
            className="size-8 touch:size-11 text-text-secondary"
          >
            {(close) => (
              <>
                {toolRows(close)}
                {chatId && (
                  <MenuRow
                    icon={<Pencil size={14} />}
                    label={t("chats.rename")}
                    onSelect={() => {
                      close();
                      if (titling) return;
                      setTitleDraft(currentChat?.title || t("ai.newChat"));
                      setEditingTitle(true);
                    }}
                  />
                )}
              </>
            )}
          </MenuButton>
        </div>

        {/* Chat picker dropdown */}
        <Presence>{pickerOpen && (
          <div className="motion-pop surface-menu absolute top-[62px] left-3 right-3 z-50 overflow-hidden">
            <div className="max-h-[300px] overflow-auto pt-1">
              {chats.map((chat) => {
                const isActive = chat.id === chatId;
                return (
                  <div
                    key={chat.id}
                    className={`group flex items-center gap-2 w-full px-3 py-2.5 border-l-2 ${
                      isActive ? "border-accent bg-bg-input" : "border-transparent hover:bg-bg-input"
                    }`}
                  >
                    <button
                      onClick={() => handleSelectChat(chat.id)}
                      className="flex-1 flex flex-col gap-0.5 text-left cursor-pointer min-w-0"
                    >
                      <span className={`text-body tracking-[-0.08px] truncate ${
                        isActive ? "font-semibold text-text-primary" : "font-normal text-text-primary"
                      }`}>
                        {chat.title}
                      </span>
                      <span className="text-caption font-medium text-text-muted tracking-[0.06px]">
                        {timeAgo(chat.updated_at)}
                      </span>
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteChat(chat.id);
                        if (chats.length <= 1) setPickerOpen(false);
                      }}
                      className="opacity-0 group-hover:opacity-100 touch:opacity-100 shrink-0 p-1 rounded hover:bg-bg-muted cursor-pointer transition-opacity"
                    >
                      <Trash2 size={13} className="text-text-muted" />
                    </button>
                  </div>
                );
              })}
              {chats.length === 0 && (
                <p className="px-3 py-3 text-body text-text-muted">{t("ai.noChats")}</p>
              )}
            </div>
          </div>
        )}</Presence>
      </div>
      <Presence>{indexOpen && bookId && (
        <IndexManagerModal bookId={bookId} bookTitle={bookTitle} onClose={() => setIndexOpen(false)} />
      )}</Presence>

      {isNarrow && quoteChipList && (
        <div className="flex shrink-0 flex-col gap-2 px-4 pb-1">{quoteChipList}</div>
      )}

      {/* Messages */}
      <div
        ref={messagesScrollRef}
        className="flex-1 overflow-auto px-3 py-4"
        onClick={() => pickerOpen && setPickerOpen(false)}
        onDoubleClick={onLookupWord}
        {...selectionProps}
      >
        {messages.length === 0 ? (
          /* Empty state */
          <div className={`empty-state gap-3 transition-opacity duration-300 ${newChatFlash ? "opacity-0" : "opacity-100"}`}>
            <div className="size-14 rounded-full bg-bg-input flex items-center justify-center">
              <AiMark size={28} className="text-text-muted" />
            </div>
            <h3 className="text-subhead font-semibold text-text-primary tracking-[-0.31px]">
              {t(emptyTitleKey(hour))}
            </h3>
            <p className="text-body text-text-muted text-center tracking-[-0.08px] max-w-[215px]">
              {t("ai.startChatSub")}
            </p>
            {bookAiState && !bookAiState.hasSummaries && !summariesAuto && (
              <button
                type="button"
                onClick={() => void prepareBookOverview()}
                disabled={bookAiState.indexStatus !== "ready" || summaryProgress?.phase === "sections" || summaryProgress?.phase === "book"}
                className="mt-1 text-caption font-medium text-accent-text hover:opacity-75 disabled:cursor-default disabled:opacity-50"
              >
                {t("ai.prepareOverview")}
              </button>
            )}
          </div>
        ) : (
          <>
            <div ref={messageListRef} className="flex flex-col gap-3">
              {messages.map((msg, index) => (
                <div key={msg.id} ref={index === lastQuestionIndex ? questionAnchorRef : undefined}>
                  <MessageBubble msg={msg} messages={messages} streaming={streaming} onNavigateToCfi={onNavigateToCfi} onNavigateToSource={onNavigateToSource} onNavigateToQuote={onNavigateToQuote} onRetryWithWholeBook={retryWithWholeBook} onRetry={retryFailed} onContinue={continueAnswer} onQuoteReply={quoteReply} onSwapAlias={swapAlias} />
                </div>
              ))}
            </div>
            {/* Room for the answer to stream into without pushing the view. */}
            <div ref={tailSpacerRef} aria-hidden="true" />
          </>
        )}
      </div>

      {/* Input */}
      <ChatComposer
        className="px-4 pb-4 [--edge-color:var(--color-bg-surface)] md:[--edge-color:var(--color-bg-muted)]"
        value={input}
        onChange={setInput}
        onKeyDown={handleKeyDown}
        onFocus={syncSelectionChip}
        placeholder={t(placeholderKey(composerScene, hour, promptSeed))}
        canSend={Boolean(input.trim()) && !initializing && !contextRouting}
        streaming={streaming}
        onSend={handleSend}
        onStop={cancel}
        textareaRef={composerRef}
        jumpToLatest={{ visible: farFromLatest, onJump: jumpToLatest }}
        above={statusRows || (!isNarrow && quoteChipList) ? (
          <>
            {statusRows}
            {!isNarrow && quoteChipList}
          </>
        ) : undefined}
        menu={(close) => (
          <>
            <MenuHeading>{t("ai.scope.label")}</MenuHeading>
            {SCOPE_OPTIONS.map((option) => (
              <MenuRow
                key={option}
                role="menuitemradio"
                checked={scope === option}
                label={t(`ai.scope.${option}`)}
                trailing={scope === option ? <Check size={14} className="shrink-0 text-text-primary" /> : undefined}
                onSelect={() => { setScope(option); close(); }}
              />
            ))}
            <div className="mx-3 my-1 h-px bg-border-light" aria-hidden="true" />
            {toolRows(close)}
            {!coarsePointer && (
              <p className="px-3 pb-1.5 pt-1 text-caption text-text-muted">{t(chatSendHintKey(platform.id))}</p>
            )}
          </>
        )}
      />
    </div>
  );
}

// The reader hides this behind a `hidden` class rather than unmounting it, so
// an unopened chat would otherwise re-render on every relocate.
export default memo(AiPanel);
