import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Bookmark,
  BookOpen,
  Download,
  Loader2,
  Pencil,
  Search,
  Trash2,
} from "./icons.ts";
import { BookPageEntry, BookPageGroup, BookPageList, type RowAction } from "./book-page-list/BookPageList";
import { groupByBook } from "./book-page-list/group-by-book";
import { useTranslation } from "react-i18next";
import Input from "./ui/Input";
import Select from "./ui/Select";
import LoadingNote from "./ui/LoadingNote";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { useOpenBook } from "../hooks/useOpenBook";
import { savedHighlightColor } from "./mark-palette";
import { TOP_INSET } from "../utils/top-inset";
import { useIsNarrow } from "../hooks/useIsNarrow";
import PageHeader from "./PageHeader";
import { platform } from "../services/platform";
import { useFailureToast } from "./ui/useFailureToast";

/**
 * One anchor's worth of marking. A highlight, a note, or a highlight with a
 * note written on it — the backend folds the last pair into one row so the
 * same passage never shows up twice.
 *
 * `position` is a place the reader kept: the merged bookmark / free-standing
 * note. Its `content` may be empty, and that is not an unfinished row — it is
 * a bookmark.
 */
interface Annotation {
  id: string;
  highlight_id: string | null;
  note_id: string | null;
  book_id: string | null;
  book_title: string | null;
  anchor_kind: "word" | "selection" | "position";
  normalized_word: string | null;
  scope: "book" | "global" | "detached";
  location: string | null;
  selected_text: string | null;
  color: string | null;
  content: string | null;
  created_at: number;
  updated_at: number;
}

interface AnnotationPage {
  annotations: Annotation[];
  next_cursor: string | null;
  total: number;
}

const PAGE_SIZE = 100;

/**
 * Looked-up words live on the vocabulary page and nowhere else. `mark` is the
 * backend's name for everything but them — see `commands/annotations.rs`.
 */
const KIND = "mark";

/**
 * The highlighter stroke under a passage takes the highlight's own colour,
 * lighter on dark paper (`.ink-highlight` in index.css picks the pair). A note
 * written on a selection with no highlight gets the border's grey, so it still
 * reads as "this is the line" without claiming a colour it was never given.
 */
function inkStyle(color: string | null): CSSProperties {
  const hex = color ? savedHighlightColor[color] ?? savedHighlightColor.yellow : null;
  if (!hex) return { "--ink-light": "var(--color-border)", "--ink-dark": "var(--color-border)" } as CSSProperties;
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return {
    "--ink-light": `rgba(${r}, ${g}, ${b}, 0.42)`,
    "--ink-dark": `rgba(${r}, ${g}, ${b}, 0.3)`,
  } as CSSProperties;
}

export default function AnnotationsContent() {
  const { t, i18n } = useTranslation();
  const isNarrow = useIsNarrow();
  const openInReader = useOpenBook();
  const [items, setItems] = useState<Annotation[]>([]);
  const [bookCatalog, setBookCatalog] = useState<Map<string, string>>(new Map());
  const [search, setSearch] = useState("");
  const [bookId, setBookId] = useState("");
  const [loading, setLoading] = useState(true);
  // Whether any read has finished yet: the placeholder is for before that only.
  const [loaded, setLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const { showFailure, failureToast } = useFailureToast();
  // Bumped by every fresh read. A search or "load more" that answers after a
  // newer search started is describing a filter the page no longer shows.
  const generationRef = useRef(0);

  const queryPage = useCallback((cursor: string | null, limit = PAGE_SIZE) => invoke<AnnotationPage>("list_annotations", {
    bookId: bookId || null,
    kind: KIND,
    search: search.trim() || null,
    updatedAfter: null,
    updatedBefore: null,
    cursor,
    limit,
  }), [bookId, search]);

  const rememberBooks = useCallback((page: AnnotationPage) => {
    setBookCatalog((current) => {
      const next = new Map(current);
      for (const item of page.annotations) {
        if (item.book_id) next.set(item.book_id, item.book_title || t("common.unknownBook"));
      }
      return next;
    });
  }, [t]);

  const refresh = useCallback(async () => {
    const generation = ++generationRef.current;
    setLoading(true);
    // The old cursor belongs to the old filter; "load more" must not pair it
    // with the new one while this read is in flight.
    setNextCursor(null);
    try {
      const page = await queryPage(null);
      if (generation !== generationRef.current) return;
      setItems(page.annotations);
      setNextCursor(page.next_cursor);
      setTotal(page.total);
      rememberBooks(page);
    } catch {
      if (generation === generationRef.current) showFailure(t("annotations.loadFailed"));
    } finally {
      if (generation === generationRef.current) { setLoading(false); setLoaded(true); }
    }
  }, [queryPage, rememberBooks, showFailure, t]);

  // The book dropdown has to list every book that ever received a mark, not
  // only the ones on the first page of the current filter.
  useEffect(() => {
    invoke<AnnotationPage>("list_annotations", {
      bookId: null, kind: KIND, search: null, updatedAfter: null,
      updatedBefore: null, cursor: null, limit: 500,
    })
      .then((page) => {
        const next = new Map<string, string>();
        for (const item of page.annotations) {
          if (item.book_id) next.set(item.book_id, item.book_title || t("common.unknownBook"));
        }
        setBookCatalog(next);
      })
      .catch(() => {});
  }, [t]);

  // Only typing is debounced; a mount or a book pick fires straight away.
  // See `qa/QaContent.tsx` for why the first load must not wait — short
  // version: the smoke sweep settles faster than the timer and unmounts the
  // page before the request it was going to make ever happens.
  const lastSearch = useRef<string | null>(null);
  useEffect(() => {
    const typing = lastSearch.current !== null && lastSearch.current !== search;
    lastSearch.current = search;
    if (!typing) {
      void refresh();
      return;
    }
    const timer = window.setTimeout(() => void refresh(), 180);
    return () => window.clearTimeout(timer);
  }, [refresh, search]);

  // Opening the editor lands the caret after what is already written, so
  // typing continues the note instead of pushing in front of it.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editingId || !editor) return;
    editor.focus();
    const end = editor.value.length;
    editor.setSelectionRange(end, end);
  }, [editingId]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const generation = generationRef.current;
    setLoadingMore(true);
    try {
      const page = await queryPage(nextCursor);
      if (generation !== generationRef.current) return;
      setItems((current) => [...current, ...page.annotations]);
      setNextCursor(page.next_cursor);
      setTotal(page.total);
      rememberBooks(page);
    } catch {
      if (generation === generationRef.current) showFailure(t("annotations.loadFailed"));
    } finally {
      setLoadingMore(false);
    }
  };

  const downloadCsv = async () => {
    const all: Annotation[] = [];
    let cursor: string | null = null;
    do {
      const page = await queryPage(cursor, 500);
      all.push(...page.annotations);
      cursor = page.next_cursor;
    } while (cursor);
    const escape = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const rows = [
      ["type", "highlighted", "scope", "book", "source_text", "note", "updated_at"],
      ...all.map((item) => [
        item.anchor_kind, item.highlight_id ? "1" : "0", item.scope, item.book_title,
        item.selected_text, item.content,
        new Date(item.updated_at).toISOString(),
      ]),
    ];
    const csv = `\uFEFF${rows.map((row) => row.map(escape).join(",")).join("\n")}`;
    const path = await save({
      defaultPath: "lantern-annotations.csv",
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (!path) return;
    await writeTextFile(path, csv);
  };

  const bookOptions = useMemo(() => [
    { value: "", label: t("notes.filters.allBooks") },
    ...Array.from(bookCatalog, ([value, label]) => ({ value, label }))
      .sort((left, right) => left.label.localeCompare(right.label, i18n.language)),
  ], [bookCatalog, i18n.language, t]);

  const formatter = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    year: "numeric", month: "short", day: "numeric",
  }), [i18n.language]);
  // This year's dates leave the year off, as a reader's own notes would.
  const dayFormatter = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    month: "short", day: "numeric",
  }), [i18n.language]);

  const filtersActive = Boolean(search.trim() || bookId);

  const clearFilters = () => {
    setSearch("");
    setBookId("");
  };

  const startEditing = (item: Annotation) => {
    setConfirmingId(null);
    setEditingId(item.id);
    setDraft(item.content ?? "");
  };

  const stopEditing = () => {
    setEditingId(null);
    setDraft("");
  };

  /**
   * Commits what is in the editor, on the way out of it.
   *
   * Every note is a `notes` row — a highlight carries no text of its own.
   * Writing on a highlight therefore saves a note anchored at the same range
   * (`location == cfi_range`), which is exactly what the union folds back into
   * this one item on the next read.
   *
   * Clearing the text deletes the note but never the row it was written on: a
   * highlight is still a highlight with nothing said about it, and a kept place
   * with its text removed is a bookmark again rather than nothing at all.
   */
  const commit = async (item: Annotation) => {
    if (saving) return;
    const content = draft.trim();
    if (content === (item.content ?? "")) {
      stopEditing();
      return;
    }
    setSaving(true);
    try {
      if (!content && item.note_id && item.anchor_kind !== "position") {
        await invoke("delete_note", { id: item.note_id });
      } else if (content || item.note_id) {
        await invoke("save_note", {
          id: item.note_id,
          bookId: item.book_id,
          anchorKind: item.anchor_kind,
          word: null,
          scope: item.note_id ? item.scope : "book",
          location: item.location,
          selectedText: item.anchor_kind === "position" ? null : item.selected_text,
          content,
        });
      }
      stopEditing();
      await refresh();
    } catch {
      // The editor stays open on the draft: blurring it again is the retry.
      showFailure(t("annotations.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  /**
   * A highlight with a note on it is two rows, removed one after the other.
   * If the second removal fails the first has still happened, so the list is
   * re-read either way; the confirm stays open on failure so pressing delete
   * again finishes the job.
   */
  const deleteItem = async (item: Annotation) => {
    try {
      if (item.note_id) await invoke("delete_note", { id: item.note_id });
      if (item.highlight_id) await invoke("remove_highlight", { id: item.highlight_id });
      setConfirmingId(null);
    } catch {
      showFailure(t("annotations.deleteFailed"));
    } finally {
      await refresh();
    }
  };

  // By book, newest first inside each — the order the pages are read in, so
  // a further page only adds to the bottom (see `groupByBook`).
  const groups = groupByBook(items, (item) => ({ id: item.book_id, title: item.book_title }));

  const dateOf = (when: number) => (new Date(when).getFullYear() === new Date().getFullYear() ? dayFormatter : formatter).format(when);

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
                <h1 data-large-title className="text-display font-semibold text-text-primary">{t("annotations.title")}</h1>
                <p className="mt-1 text-body text-text-muted">{t("annotations.subtitle")}</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {/* Same reason as `QaContent`: the sentence beside it will eat the
                  whole row on a phone and wrap the count's unit onto its own line. */}
              <span className="whitespace-nowrap text-caption text-text-muted">{t("annotations.count", { count: total })}</span>
              <button type="button" onClick={() => downloadCsv().catch(() => showFailure(t("annotations.exportFailed")))} title={t("annotations.export")} aria-label={t("annotations.export")} className="tap-44 flex size-8 items-center justify-center rounded-full text-text-muted hover:bg-bg-input"><Download size={15} /></button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              icon={<Search size={16} />}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t("annotations.search")}
              className="min-w-[280px] flex-1"
            />
            <Select className="w-full md:w-[180px]" value={bookId} onChange={setBookId} options={bookOptions} />
          </div>
        </header>
      ) : (
        <PageHeader
          title={t("annotations.title")}
          meta={t("annotations.count", { count: total })}
          subtitle={t("annotations.subtitle")}
          search={{ value: search, onChange: setSearch, placeholder: t("annotations.search") }}
          actions={
            <>
              <Select variant="toolbar" className="w-[170px]" value={bookId} onChange={setBookId} options={bookOptions} />
              <div className="toolbar-group">
                <button type="button" onClick={() => downloadCsv().catch(() => showFailure(t("annotations.exportFailed")))} title={t("annotations.export")} aria-label={t("annotations.export")} className="pressable flex items-center justify-center text-text-secondary hover:bg-bg-input"><Download size={15} /></button>
              </div>
            </>
          }
        />
      )}

      {/* pb adds the home indicator's inset on top of the normal page
          padding, matching Home.tsx's book-list floor. */}
      <div className="scroll-edge min-h-0 flex-1 overflow-y-auto p-page pb-[calc(max(var(--spacing-safe-bottom),var(--tabbar-clearance))+var(--spacing-page))]">
        {/* Only the first read shows a placeholder. A later one — every visit
            re-reads, since the rail keeps this page mounted — leaves the list
            on screen and swaps the new one in, instead of blanking it to
            「加载中」 and back. */}
        {loading && !loaded ? (
          <LoadingNote className="text-body text-text-muted">{t("home.loading")}</LoadingNote>
        ) : items.length === 0 ? (
          <div className="empty-state gap-3 px-6">
            <div className="flex size-14 items-center justify-center rounded-full bg-accent-bg text-accent-text">
              {filtersActive ? <Search size={22} /> : <Bookmark size={22} />}
            </div>
            <p className="text-callout font-medium text-text-secondary">
              {filtersActive ? t("annotations.noResult") : t("annotations.empty")}
            </p>
            <p className="max-w-[380px] text-caption leading-[1.7] text-text-muted">
              {filtersActive ? t("annotations.noResultHint") : t("annotations.emptyHint")}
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
                countLabel={t("bookPage.marks", { count: group.items.length })}
              >
                {group.items.map((item) => {
                  const isPlace = item.anchor_kind === "position";
                  const editing = editingId === item.id;
                  const canLocate = Boolean(item.book_id && item.location);
                  const locate = () => { if (canLocate) openInReader(item.book_id!, { cfi: item.location! }); };
                  const actions: RowAction[] = [
                    ...(canLocate ? [{ key: "locate", label: t("annotations.locate"), icon: <BookOpen size={16} />, onSelect: locate }] : []),
                    {
                      key: "note",
                      label: item.content ? t("bookPage.editNote") : t("notes.writeSomething"),
                      icon: <Pencil size={16} />,
                      onSelect: () => startEditing(item),
                    },
                    {
                      key: "delete",
                      label: t("common.delete"),
                      icon: <Trash2 size={16} />,
                      danger: true,
                      onSelect: () => { stopEditing(); setConfirmingId(item.id); },
                    },
                  ];
                  return (
                    <BookPageEntry
                      key={item.id}
                      label={isPlace ? t("notes.keptPlace") : item.selected_text ?? item.content ?? t("notes.keptPlace")}
                      onOpen={canLocate ? locate : () => startEditing(item)}
                      actions={actions}
                      after={
                        <>
                          {editing && (
                            <div className="mt-3">
                              <textarea
                                ref={editorRef}
                                rows={4}
                                value={draft}
                                onChange={(event) => setDraft(event.target.value)}
                                onBlur={() => void commit(item)}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") { event.preventDefault(); stopEditing(); }
                                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.blur(); }
                                }}
                                className="field-soft w-full resize-y rounded-lg bg-bg-surface px-3 py-2.5 text-callout leading-[1.7] text-text-primary outline-none"
                              />
                              <p className="mt-1.5 flex items-center gap-1.5 text-caption text-accent-text">
                                {saving && <Loader2 size={11} className="animate-spin motion-reduce:animate-none" />}
                                {t("annotations.editing")}
                              </p>
                            </div>
                          )}
                          {confirmingId === item.id && (
                            <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-danger-border bg-danger-bg px-3 py-2.5">
                              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-danger-text" />
                              <div className="min-w-0 flex-1">
                                <p className="text-caption font-medium text-danger-text">
                                  {t(isPlace ? "notes.deletePlaceTitle" : "notes.deleteMarkTitle")}
                                </p>
                                <p className="mt-1 text-caption leading-[1.55] text-danger-text/80">
                                  {t(isPlace ? "notes.deletePlaceBody" : "notes.deleteMarkBody")}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5 self-center">
                                <button type="button" onClick={() => setConfirmingId(null)} className="h-7 rounded-full border border-danger-border bg-bg-surface px-2.5 text-caption text-danger-text">
                                  {t("common.cancel")}
                                </button>
                                <button type="button" onClick={() => void deleteItem(item)} className="h-7 rounded-full bg-danger px-2.5 text-caption text-on-danger">
                                  {t("annotations.delete.confirm")}
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      }
                    >
                      {!isPlace && item.selected_text && (
                        <p className="whitespace-pre-wrap break-words font-serif text-title leading-[1.75] text-text-body">
                          <span className="ink-highlight" style={inkStyle(item.color)}>{item.selected_text}</span>
                        </p>
                      )}
                      {item.content && !editing && (
                        // A note reads as a margin note: a short rule, then the words.
                        <p className={`flex gap-2 whitespace-pre-wrap break-words text-callout leading-[1.7] text-text-secondary ${isPlace ? "" : "mt-2"}`}>
                          <span aria-hidden="true" className="mt-[0.85em] h-px w-3 shrink-0 bg-text-muted" />
                          <span className="min-w-0">{item.content}</span>
                        </p>
                      )}
                      <p className={`flex items-center gap-1.5 text-caption text-text-muted ${isPlace && !item.content ? "" : "mt-2"}`}>
                        {isPlace && <Bookmark size={12} className="shrink-0" />}
                        <span>{[isPlace ? t("notes.keptPlace") : null, dateOf(item.updated_at)].filter(Boolean).join(" · ")}</span>
                      </p>
                    </BookPageEntry>
                  );
                })}
              </BookPageGroup>
            ))}
            {nextCursor && (
              <div className="flex justify-center py-5">
                <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-caption text-text-muted hover:bg-bg-input disabled:opacity-50">
                  {loadingMore && <Loader2 size={14} className="animate-spin" />}
                  {t("annotations.loadMore")}
                </button>
              </div>
            )}
          </BookPageList>
        )}
      </div>
      {failureToast}
    </main>
  );
}
