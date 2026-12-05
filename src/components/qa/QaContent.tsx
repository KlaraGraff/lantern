import { useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRightFromLine,
  BookOpen,
  MessageSquare,
  Search,
  Trash2,
} from "../icons.ts";
import { BookPageEntry, BookPageGroup, BookPageList, type RowAction } from "../book-page-list/BookPageList";
import { groupByBook } from "../book-page-list/group-by-book";
import { previewText } from "../book-page-list/preview-text";
import Input from "../ui/Input";
import Select from "../ui/Select";
import LoadingNote from "../ui/LoadingNote";
import { useOpenBook } from "../../hooks/useOpenBook";
import { type ChatSummary } from "../../hooks/useChats";
import { type Explanation } from "../../hooks/useExplanations";
import AiMarkdown from "../ai-markdown/AiMarkdown";
import { timeAgo } from "../../utils/timeAgo";
import { useQaTimeline } from "./useQaTimeline";
import { type QaEntry } from "./types";
import { TOP_INSET } from "../../utils/top-inset";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import PageHeader from "../PageHeader";
import { platform } from "../../services/platform";
import Spinner from "../ui/Spinner";

// A chat thread is opened by explicit click, never on first paint of this
// tab — so the markdown renderer it pulls in for message bubbles waits
// until then too.
const ChatDetailView = lazy(() => import("../ChatDetailView"));

/**
 * The unified "问答" list — every saved explanation and every chat thread,
 * across every book, in one list sorted by recency. See
 * `docs/impls/archive/home-ia-consolidation.md` step 7 and `useQaTimeline` for why
 * this can't just be two lists behind a tab: the records aren't
 * shape-compatible, so each row still dispatches on `entry.kind` to decide
 * what it renders and what clicking it does.
 */
export default function QaContent() {
  const { t, i18n } = useTranslation();
  const isNarrow = useIsNarrow();
  const openInReader = useOpenBook();
  const [search, setSearch] = useState("");
  const [bookId, setBookId] = useState("");
  const [loading, setLoading] = useState(true);
  // Whether any read has finished yet: the placeholder is for before that only.
  const [loaded, setLoaded] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmingExplanationId, setConfirmingExplanationId] = useState<string | null>(null);
  const [confirmingChatId, setConfirmingChatId] = useState<string | null>(null);
  const [selectedChat, setSelectedChat] = useState<ChatSummary | null>(null);

  const {
    entries, total, bookOptions, hasMore, loadingMore,
    refresh, loadMore, removeChat, moveOutExplanation,
  } = useQaTimeline(search, bookId);

  // Mounting this panel *is* "the filter becoming active" — Home swaps it
  // in and out of the ternary rather than hiding it, so there is no
  // separate "became active" event to listen for.
  //
  // Only typing is debounced. A mount, a tab switch, or a pick from the book
  // dropdown is one discrete event with nothing to coalesce, and making it
  // wait costs twice over. The reader sits on a spinner for a list that was
  // already in the database — and the smoke sweep never sees this page's data
  // at all: its `settle()` gives up after two frames plus 60ms of a quiet
  // invoke bus (`harness/smoke.ts`), which is up long before a 180ms timer
  // fires, so it moves on, unmounts the panel, and this effect's own cleanup
  // cancels the request that was about to happen. The sweep was reporting
  // green on a list it had never once loaded.
  const lastSearch = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const typing = lastSearch.current !== null && lastSearch.current !== search;
    lastSearch.current = search;
    setLoading(true);
    const run = () => {
      refresh(search, bookId)
        .catch(() => {})
        .finally(() => { if (!cancelled) { setLoading(false); setLoaded(true); } });
    };
    if (!typing) {
      run();
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(run, 180);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, bookId]);

  // A save can happen in a reader window while this panel sits idle in the
  // background; window focus is the one signal every platform gives for
  // "the reader might come back and look." No cross-window push.
  useEffect(() => {
    const onFocus = () => { refresh(search, bookId).catch(() => {}); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, bookId]);

  const bookSelectOptions = useMemo(() => [
    { value: "", label: t("notes.filters.allBooks") },
    ...bookOptions
      .map((b) => ({ value: b.id, label: b.title || t("common.unknownBook") }))
      .sort((left, right) => left.label.localeCompare(right.label, i18n.language)),
  ], [bookOptions, i18n.language, t]);

  const filtersActive = Boolean(search.trim() || bookId);
  const isEmpty = entries.length === 0;
  // A chat always names a book; an explanation's book may since have gone.
  // Either way an entry whose book the library no longer has a title for
  // still sits under its own id, so two orphaned books never merge.
  const groups = groupByBook(entries, (entry) => ({
    id: entry.book_id,
    title: entry.kind === "chat" ? entry.chat.book_title : entry.explanation.book_title,
  }));

  const clearFilters = () => {
    setSearch("");
    setBookId("");
  };

  const moveOut = async (id: string) => {
    await moveOutExplanation(id);
    setConfirmingExplanationId(null);
  };

  const deleteChatEntry = async (id: string) => {
    await removeChat(id);
    setConfirmingChatId(null);
  };

  if (selectedChat) {
    return (
      <Suspense fallback={<div className="flex-1 bg-bg-muted" />}>
        <ChatDetailView
          chat={selectedChat}
          onBack={() => setSelectedChat(null)}
          onChatDeleted={(id) => {
            setSelectedChat(null);
            removeChat(id).catch(() => {});
          }}
        />
      </Suspense>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-bg-surface">
      {isNarrow ? (
        <header className={`relative shrink-0 px-page pb-5 ${TOP_INSET}`}>
  {/* macOS only: it is the traffic-light drag strip, and on a phone it
              would be an invisible 44px sheet over the header. Same guard as
              `Home.tsx`. */}
          {platform.hasTitleBarInset && <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-titlebar" />}
          <div className="mb-4 flex items-end justify-between gap-4">
            <div className="flex min-w-0 items-start">
              <div className="min-w-0">
                <h1 data-large-title className="text-display font-semibold text-text-primary">{t("qa.title")}</h1>
                <p className="mt-1 text-body text-text-muted">{t("qa.subtitle")}</p>
              </div>
            </div>
            {/* Never wraps. The subtitle beside it is a full sentence, and on a
                phone it takes every pixel the row will give it — which broke
                "0 entries" over two lines, the number on one and its unit on the
                next. The count is three characters; it gets its three. */}
            <span className="shrink-0 whitespace-nowrap text-caption text-text-muted">{t("qa.count", { count: total })}</span>
          </div>
          <div className="flex flex-col gap-2 md:flex-row md:items-center">
            <Input
              icon={<Search size={16} />}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t("qa.searchPlaceholder")}
              className="w-full md:min-w-[280px] md:flex-1"
            />
            <Select className="w-full md:w-[180px]" value={bookId} onChange={setBookId} options={bookSelectOptions} />
          </div>
        </header>
      ) : (
        <PageHeader
          title={t("qa.title")}
          meta={t("qa.count", { count: total })}
          subtitle={t("qa.subtitle")}
          search={{ value: search, onChange: setSearch, placeholder: t("qa.searchPlaceholder") }}
          actions={<Select variant="toolbar" className="w-[170px]" value={bookId} onChange={setBookId} options={bookSelectOptions} />}
        />
      )}

      {/* pb adds the home indicator's inset on top of the normal page
          padding, matching AnnotationsContent.tsx / Home.tsx. */}
      <div className="scroll-edge min-h-0 flex-1 overflow-y-auto p-page pb-[calc(max(var(--spacing-safe-bottom),var(--tabbar-clearance))+var(--spacing-page))]">
        {/* Only the first read shows a placeholder. A later one — every visit
            re-reads, since the rail keeps this page mounted — leaves the list
            on screen and swaps the new one in, instead of blanking it to
            「加载中」 and back. */}
        {loading && !loaded ? (
          <LoadingNote className="text-body text-text-muted">{t("home.loading")}</LoadingNote>
        ) : isEmpty ? (
          <div className="empty-state gap-3 px-6">
            <div className="flex size-14 items-center justify-center rounded-full bg-accent-bg text-accent-text">
              {filtersActive ? <Search size={22} /> : <MessageSquare size={22} />}
            </div>
            <p className="text-callout font-medium text-text-secondary">
              {filtersActive ? t("qa.noResult") : t("qa.empty")}
            </p>
            <p className="max-w-[380px] text-caption leading-[1.7] text-text-muted">
              {filtersActive ? t("qa.noResultHint") : t("qa.emptyHint")}
            </p>
            {filtersActive && (
              <button type="button" onClick={clearFilters} className="mt-1 h-8 rounded-full border border-border px-3 text-caption text-text-secondary hover:bg-bg-input">
                {t("annotations.clearFilters")}
              </button>
            )}
          </div>
        ) : (
          <BookPageList>
            {groups.map((group) => (
              <BookPageGroup
                key={group.bookId ?? "outside"}
                bookId={group.bookId}
                title={group.title}
                untitled={t("common.unknownBook")}
                countLabel={t("bookPage.discussions", { count: group.items.length })}
              >
                {group.items.map((entry) => (
                  <QaRow
                    key={entry.id}
                    entry={entry}
                    expanded={expandedId === entry.id}
                    onToggleExpand={() => setExpandedId((cur) => (cur === entry.id ? null : entry.id))}
                    onOpenChat={(chat) => setSelectedChat(chat)}
                    onJump={(target) => {
                      if (target.kind === "explanation") {
                        if (target.explanation.cfi !== "") openInReader(target.book_id, { cfi: target.explanation.cfi });
                      } else {
                        openInReader(target.book_id, { openChat: true, chatId: target.chat.id });
                      }
                    }}
                    confirmingExplanation={confirmingExplanationId === entry.id}
                    onRequestMoveOut={() => setConfirmingExplanationId(entry.id)}
                    onCancelMoveOut={() => setConfirmingExplanationId(null)}
                    onConfirmMoveOut={() => moveOut(entry.id).catch(() => {})}
                    confirmingChatDelete={confirmingChatId === entry.id}
                    onRequestChatDelete={() => setConfirmingChatId(entry.id)}
                    onCancelChatDelete={() => setConfirmingChatId(null)}
                    onConfirmChatDelete={() => deleteChatEntry(entry.id).catch(() => {})}
                  />
                ))}
              </BookPageGroup>
            ))}
            {hasMore && (
              <div className="flex justify-center py-5">
                <button type="button" disabled={loadingMore} onClick={() => loadMore(search, bookId).catch(() => {})} className="flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-caption text-text-muted hover:bg-bg-input disabled:opacity-50">
                  {loadingMore && <Spinner size="md" />}
                  {t("annotations.loadMore")}
                </button>
              </div>
            )}
          </BookPageList>
        )}
      </div>
    </main>
  );
}

interface QaRowProps {
  entry: QaEntry;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenChat: (chat: ChatSummary) => void;
  onJump: (entry: QaEntry) => void;
  confirmingExplanation: boolean;
  onRequestMoveOut: () => void;
  onCancelMoveOut: () => void;
  onConfirmMoveOut: () => void;
  confirmingChatDelete: boolean;
  onRequestChatDelete: () => void;
  onCancelChatDelete: () => void;
  onConfirmChatDelete: () => void;
}

function QaRow({
  entry, expanded, onToggleExpand, onOpenChat, onJump,
  confirmingExplanation, onRequestMoveOut, onCancelMoveOut, onConfirmMoveOut,
  confirmingChatDelete, onRequestChatDelete, onCancelChatDelete, onConfirmChatDelete,
}: QaRowProps) {
  const { t } = useTranslation();

  // A discussion opens to the whole conversation. An explanation has no
  // conversation to open: a tap lets the clamped answer out (and back), and
  // the way back to the passage is in the menu.
  const handleOpen = () => {
    if (entry.kind === "chat") onOpenChat(entry.chat);
    else onToggleExpand();
  };

  const actions: RowAction[] = entry.kind === "chat"
    ? [
        { key: "open", label: t("chats.openInReader"), icon: <BookOpen size={16} />, onSelect: () => onJump(entry) },
        { key: "delete", label: t("common.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: onRequestChatDelete },
      ]
    : [
        ...(entry.explanation.cfi !== ""
          ? [{ key: "jump", label: t("qa.jumpBack"), icon: <BookOpen size={16} />, onSelect: () => onJump(entry) }]
          : []),
        { key: "move-out", label: t("qa.moveOut"), icon: <ArrowRightFromLine size={16} />, onSelect: onRequestMoveOut },
      ];

  const label = entry.kind === "chat"
    ? entry.chat.first_question || entry.chat.title
    : entry.explanation.passage;

  return (
    <BookPageEntry
      label={label}
      onOpen={handleOpen}
      actions={actions}
      after={
        <>
          {confirmingExplanation && (
            <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-border bg-bg-muted px-3 py-2.5">
              <ArrowRightFromLine size={14} className="mt-0.5 shrink-0 text-text-muted" />
              <div className="min-w-0 flex-1">
                <p className="text-caption font-medium text-text-primary">{t("qa.moveOutConfirm.title")}</p>
                <p className="mt-1 text-caption leading-[1.55] text-text-muted">{t("qa.moveOutConfirm.body")}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 self-center">
                <button type="button" onClick={onCancelMoveOut} className="h-7 rounded-full border border-transparent px-2.5 text-caption text-text-muted hover:bg-bg-input">
                  {t("common.cancel")}
                </button>
                <button type="button" onClick={onConfirmMoveOut} className="h-7 rounded-full border border-border bg-bg-surface px-2.5 text-caption font-medium text-text-primary hover:bg-bg-input">
                  {t("qa.moveOutConfirm.confirm")}
                </button>
              </div>
            </div>
          )}
          {confirmingChatDelete && (
            <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-danger-border bg-danger-bg px-3 py-2.5">
              <Trash2 size={14} className="mt-0.5 shrink-0 text-danger-text" />
              <div className="min-w-0 flex-1">
                <p className="text-caption font-medium text-danger-text">{t("qa.deleteConfirm.title")}</p>
                <p className="mt-1 text-caption leading-[1.55] text-danger-text/80">{t("qa.deleteConfirm.body")}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 self-center">
                <button type="button" onClick={onCancelChatDelete} className="h-7 rounded-full border border-danger-border bg-bg-surface px-2.5 text-caption text-danger-text">
                  {t("common.cancel")}
                </button>
                <button type="button" onClick={onConfirmChatDelete} className="h-7 rounded-full bg-danger px-2.5 text-caption text-on-danger">
                  {t("common.delete")}
                </button>
              </div>
            </div>
          )}
        </>
      }
    >
      {entry.kind === "explanation" ? (
        <ExplanationBody explanation={entry.explanation} expanded={expanded} />
      ) : (
        <ChatBody chat={entry.chat} />
      )}
    </BookPageEntry>
  );
}

/** The passage a discussion is about: the book's own words, in its serif. */
function Passage({ text }: { text: string }) {
  return (
    <p className="font-serif text-subhead italic leading-[1.6] text-text-muted line-clamp-2">
      {text}
    </p>
  );
}

function ExplanationBody({ explanation, expanded }: { explanation: Explanation; expanded: boolean }) {
  const metaParts = [explanation.chapter, timeAgo(explanation.updated_at)].filter(Boolean);
  return (
    <>
      <Passage text={explanation.passage} />
      {expanded ? (
        <AiMarkdown size="compact" className="mt-2 text-callout leading-[1.7] text-text-secondary">
          {explanation.explanation}
        </AiMarkdown>
      ) : (
        <p className="mt-2 text-callout leading-[1.7] text-text-secondary line-clamp-3">
          {previewText(explanation.explanation)}
        </p>
      )}
      <p className="mt-2 text-caption text-text-muted">{metaParts.join(" · ")}</p>
    </>
  );
}

function ChatBody({ chat }: { chat: ChatSummary }) {
  const { t } = useTranslation();
  const question = chat.first_question?.trim() || chat.title;
  const answer = chat.last_answer ?? (chat.last_message && chat.last_message !== chat.first_question ? chat.last_message : null);
  return (
    <>
      {chat.first_passage && <Passage text={chat.first_passage} />}
      <p className={`text-callout font-semibold leading-[1.6] text-text-primary line-clamp-2 ${chat.first_passage ? "mt-1.5" : ""}`}>
        {question}
      </p>
      <p className="mt-1.5 text-callout leading-[1.7] text-text-secondary line-clamp-3">
        {answer ? previewText(answer) : t("chats.noMessages")}
      </p>
      <p className="mt-2 text-caption text-text-muted">{timeAgo(chat.updated_at)}</p>
    </>
  );
}
