import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, Send, Loader2, Pencil, Trash2, Sparkles } from "lucide-react";
import { useAiChat } from "../hooks/useAiChat";
import { usePinnedQuestionScroll } from "../hooks/usePinnedQuestionScroll";
import { useOpenBook } from "../hooks/useOpenBook";
import { textLocation } from "./text-book-location";
import type { ChatSummary } from "../hooks/useChats";
import Button from "./ui/Button";
import MessageBubble from "./MessageBubble";
import { TOP_INSET } from "../utils/top-inset";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { chatSendHintKey, isSendKey } from "./chat-input-keys";
import { isPaletteRowActivation } from "./command-palette/palette-model";
import { platform } from "../services/platform";

interface ChatDetailViewProps {
  chat: ChatSummary;
  onBack: () => void;
  onChatDeleted: (id: string) => void;
}

export default function ChatDetailView({ chat, onBack, onChatDeleted }: ChatDetailViewProps) {
  const { t } = useTranslation();
  const openInReader = useOpenBook();
  const coarsePointer = useCoarsePointer();
  const {
    messages, streaming, send, initialize, swapAlias,
    chatId, chats, titling, initializing, loadChat, deleteChat, renameChat,
  } = useAiChat(chat.book_id, { title: chat.book_title ?? undefined });

  const [input, setInput] = useState("");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const {
    scrollerRef, listRef, questionAnchorRef, tailSpacerRef, lastQuestionIndex, pinLatestQuestion,
  } = usePinnedQuestionScroll(chatId, messages);

  useEffect(() => { initialize(); }, [initialize]);

  useEffect(() => {
    if (chat.id && chats.length > 0) loadChat(chat.id);
  }, [chat.id, chats.length, loadChat]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const handleSend = () => {
    if (!input.trim() || streaming || initializing) return;
    pinLatestQuestion();
    send(input.trim());
    setInput("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!isSendKey(e, coarsePointer, platform.id)) return;
    e.preventDefault();
    handleSend();
  };

  const handleTitleSubmit = () => {
    if (titleDraft.trim() && chatId) {
      renameChat(chatId, titleDraft.trim());
    }
    setEditingTitle(false);
  };

  const handleDelete = async () => {
    // Close the thread only once it is really gone; a failed delete keeps it.
    if (await deleteChat(chat.id)) onChatDeleted(chat.id);
  };

  const currentTitle = chats.find((c) => c.id === chatId)?.title || chat.title;

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-bg-muted">
      {/* Header */}
      <div className={`flex items-center justify-between px-6 ${TOP_INSET} pb-3 bg-bg-surface border-b border-border shrink-0`}>
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={onBack}
            className="tap-44 size-7 rounded-full flex items-center justify-center hover:bg-bg-input cursor-pointer shrink-0"
          >
            <ArrowLeft size={18} className="text-text-muted" />
          </button>
          <div className="flex flex-col gap-px min-w-0">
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
                className="text-subhead font-semibold text-text-primary bg-transparent outline-none border-b border-accent min-w-0"
              />
            ) : (
              <div className="flex items-center gap-1 min-w-0">
                <span
                  className="text-subhead font-semibold text-text-primary tracking-[-0.23px] truncate cursor-default"
                  onDoubleClick={() => {
                    if (titling) return;
                    setTitleDraft(currentTitle);
                    setEditingTitle(true);
                  }}
                >
                  {titling ? (
                    <span className="flex items-center gap-1.5 text-text-muted">
                      <Loader2 size={14} className="animate-spin" />
                      {t("ai.generatingTitle")}
                    </span>
                  ) : (
                    currentTitle
                  )}
                </span>
                {/* This span never gets the double-tap the desktop path relies
                    on: it isn't a `<button>`, so it misses `touch-action:
                    manipulation`, and the page stays user-scalable — a double
                    tap here is claimed by double-tap-to-zoom before it can
                    reach us. A visible pencil is the only reachable rename
                    entry point on a coarse pointer. */}
                {coarsePointer && !titling && (
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(currentTitle);
                      setEditingTitle(true);
                    }}
                    aria-label={t("chats.rename")}
                    className="tap-44 flex size-5 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-input"
                  >
                    <Pencil size={12} />
                  </button>
                )}
              </div>
            )}
            <span className="text-caption text-text-muted">
              {chat.book_title || t("common.unknownBook")}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            onClick={() => openInReader(chat.book_id, { openChat: true, chatId: chat.id })}
            className="flex items-center gap-1 h-7 px-3 rounded-full bg-accent-bg text-caption font-medium text-accent-text tracking-[0.06px] cursor-pointer hover:opacity-70"
          >
            {t("chats.openInReader")}
            <ArrowRight size={12} />
          </button>
          <button
            onClick={() => setDeleteConfirm(true)}
            className="tap-44 size-7 rounded-full flex items-center justify-center hover:bg-bg-input cursor-pointer"
          >
            <Trash2 size={16} className="text-text-muted" />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div ref={scrollerRef} className="flex-1 overflow-auto px-6 py-4">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-3">
            <div className="size-14 rounded-full bg-bg-input flex items-center justify-center">
              <Sparkles size={28} className="text-text-muted" />
            </div>
            <h3 className="text-subhead font-semibold text-text-primary tracking-[-0.31px]">
              {t("chats.detailEmpty")}
            </h3>
            <p className="text-body text-text-muted text-center tracking-[-0.08px] max-w-[260px]">
              {t("chats.detailEmptySub")}
            </p>
          </div>
        ) : (
          <>
            <div ref={listRef} className="flex flex-col gap-3">
              {messages.map((msg, index) => (
                <div key={msg.id} ref={index === lastQuestionIndex ? questionAnchorRef : undefined}>
                  <MessageBubble
                    msg={msg}
                    messages={messages}
                    streaming={streaming}
                    onSwapAlias={swapAlias}
                    onNavigateToSource={(source) => {
                      const cfi = source.charStart != null
                        ? textLocation(source.charStart, source.charEnd ?? source.charStart)
                        : source.sectionHref ?? null;
                      openInReader(chat.book_id, {
                        openChat: true,
                        chatId: chat.id,
                        cfi,
                        page: source.sectionHref ? undefined : source.sectionIndex,
                      });
                    }}
                  />
                </div>
              ))}
            </div>
            {/* Room for the answer to stream into without pushing the view. */}
            <div ref={tailSpacerRef} aria-hidden="true" />
          </>
        )}
      </div>

      {/* Input bar. The bottom padding carries the home-indicator inset: this
        * view fills the screen on a phone, so 16px alone puts the send hint —
        * and the bottom edge of a 60px-tall composer — inside the swipe strip. */}
      <div className="flex flex-col gap-2 border-t border-border px-6 pt-[17px] pb-[calc(var(--spacing-safe-bottom)+1rem)]">
        <div className="flex gap-2 items-start">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("ai.placeholder")}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            rows={2}
            className="field-soft flex-1 h-[60px] bg-bg-input rounded-lg px-3 py-2 text-callout text-text-primary placeholder:text-text-placeholder tracking-[-0.15px] leading-5 outline-none resize-none"
          />
          <button
            onClick={handleSend}
            disabled={!input.trim() || streaming || initializing}
            className={`size-[60px] shrink-0 rounded-lg flex items-center justify-center cursor-pointer bg-accent text-on-accent ${
              !input.trim() || streaming || initializing ? "opacity-50" : ""
            }`}
          >
            {streaming ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Send size={16} />
            )}
          </button>
        </div>
        <p className="text-caption text-text-muted">
          {t(chatSendHintKey(coarsePointer, platform.id))}
        </p>
      </div>

      {/* Delete confirmation */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay">
          <div className="bg-bg-surface rounded-xl shadow-lg w-[400px] max-w-[calc(100vw-32px)] p-6">
            <h3 className="text-title font-semibold text-text-primary mb-2">
              {t("chats.deleteTitle")}
            </h3>
            <p className="text-callout text-text-secondary leading-5 mb-6">
              {t("chats.deleteMsg", { title: currentTitle })}
            </p>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" size="md" onClick={() => setDeleteConfirm(false)}>
                {t("common.cancel")}
              </Button>
              <button
                onClick={handleDelete}
                className="h-9 px-4 rounded-full bg-danger text-on-danger text-callout font-medium cursor-pointer hover:bg-danger-hover transition-colors"
              >
                {t("common.delete")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
