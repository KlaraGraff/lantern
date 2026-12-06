import { Activity, lazy, Suspense, useState, useEffect, useLayoutEffect, useRef, useCallback, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { routeTransitionRunning, runRouteTransition } from "../components/route-motion";
import { Presence } from "../components/presence";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Search,
  LayoutGrid,
  Grid2x2,
  List,
  Plus,
  Upload,
  BookOpen,
  AlertCircle,
  X,
  RefreshCw,
} from "../components/icons.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import NavRail from "../components/NavRail";
import TabBar from "../components/TabBar";
import ShelfChips from "../components/ShelfChips";
import HomeDashboard from "./home/HomeDashboard";
import Toast from "../components/ui/Toast";
import { ACTIVE_FILTER_SESSION_KEY, isShelfFilter, listenForLibraryActions, workspaceOf } from "../components/library-actions";
import BookGrid from "../components/BookGrid";
import BookList from "../components/BookList";
import { BookSortContext } from "../components/BookSort";
import { openSettings } from "../components/settings-open";
import { listenForSettingsChanged } from "../components/settings-events";
import { getAllSettings } from "../hooks/useSettings";
import LibraryHintBanner from "../components/onboarding/LibraryHintBanner";
import Button from "../components/ui/Button";
import LoadingNote from "../components/ui/LoadingNote";
import Input from "../components/ui/Input";
import { useBooks, moveBook, importBookDialog, IMPORT_SLOW_HINT_MS, type Book, type ImportFailure, type ImportFinished } from "../hooks/useBooks";
import { prefersReducedMotion } from "../components/motion";
import { summarizeImportFailures } from "../hooks/import-batch";
import { useCollections } from "../hooks/useCollections";
import { useIsNarrow } from "../hooks/useIsNarrow";
import { platform } from "../services/platform";
import { bookFormatList } from "../utils/book-formats";
import { TOP_INSET } from "../utils/top-inset";
import Spinner from "../components/ui/Spinner";

// The shelf is the first paint. The other library tabs (and the markdown
// renderer the Q&A list pulls in) load when the reader first switches to one.
const DictionaryContent = lazy(() => import("../components/DictionaryContent"));
const QaContent = lazy(() => import("../components/qa/QaContent"));
const AnnotationsContent = lazy(() => import("../components/AnnotationsContent"));
const ReadingStatsContent = lazy(() => import("../components/ReadingStatsContent"));

/** How long the shelf says a book was there already. */
const ON_SHELF_NOTICE_MS = 5000;
/** How long a book found on the shelf keeps its hover look, to be seen. */
const LOCATED_HOLD_MS = 2000;

/** What the shelf says about books an import found already there, or null for none. */
function onShelfMessage(books: readonly Book[], t: TFunction): string | null {
  if (books.length === 0) return null;
  if (books.length === 1) return t("import.alreadyOnShelf", { title: books[0].title });
  return t("import.alreadyOnShelfCount", { count: books.length });
}

/** What the import toast says about a batch's failures, or null for none. */
function importFailureMessage(failures: readonly ImportFailure[], t: TFunction): string | null {
  const summary = summarizeImportFailures(failures);
  if (summary.kind === "singleFailure") {
    const [failure] = failures;
    if (failure.error === "UNSUPPORTED_FORMAT") return t("import.unsupportedFile", { name: failure.file_name });
    // Android could not read the file another app or the picker handed over.
    if (failure.error === "BOOK_IMPORT_READ_FAILED") return t("import.readFailed", { name: failure.file_name });
    return summary.message;
  }
  if (summary.kind === "batchFailure") return t("import.batchFailedCount", { count: summary.failedCount });
  return null;
}

function formatError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}


/**
 * Grid (2 or 3 columns) or list, remembered across visits.
 *
 * On a desktop the reader opens in a window of its own and this page never
 * unmounts, so plain component state looked like it worked. On a phone there
 * is one window and the reader is a route: coming back from a book remounts
 * Home, and a reader who had chosen list got grid again every single time.
 *
 * `localStorage`, not the `settings` table, and for the same reason the sidebar
 * width lives there — this is how one device is laid out, not what the reader
 * has chosen for their library, and syncing it would have a Mac and a phone
 * overwriting each other's answer to a question they are entitled to answer
 * differently.
 *
 * The column count only ever applies on a narrow screen — a wide one always
 * shows the auto-fill grid regardless of which grid value is stored — but the
 * choice persists across both, so it's waiting there next time the window (or
 * the reader) goes narrow again. A `grid4` stored before the phone lost its
 * four-column mode reads as the three-column default.
 */
const VIEW_MODE_STORAGE_KEY = "library-view-mode";
const SORT_MODE_STORAGE_KEY = "library-sort-mode";

type ViewMode = "grid2" | "grid3" | "list";

/** The phone's layout button steps through these in order. */
const NARROW_VIEW_CYCLE: readonly ViewMode[] = ["grid3", "grid2", "list"];

function readStoredViewMode(): ViewMode {
  const stored = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
  return stored === "grid2" || stored === "grid3" || stored === "list"
    ? stored
    : "grid3";
}

/**
 * 笔记 / 单词 / 问答 / 阅读记录 are not routes — they are this component's
 * `activeFilter`, drawn over the same `/` page. On a desktop that costs
 * nothing, because a book opens in a window of its own and this component
 * never unmounts. In one window it does: opening a book replaces `/` with
 * `/reader/:id`, and coming back re-mounts Home from scratch, dropping you on
 * the shelf no matter which section you left from.
 *
 * Session storage, not local: the section you were in is a fact about this
 * run of the app, and a cold launch should still open on the library.
 */

function readStoredFilter(): string {
  return sessionStorage.getItem(ACTIVE_FILTER_SESSION_KEY) || "all";
}

export default function Home() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const [activeFilter, setActiveFilter] = useState(readStoredFilter);
  // The former `复习`/review sidebar row is gone (docs/impls/archive/home-ia-consolidation.md
  // step 1); its only remaining entry points are programmatic — the reader's
  // "review these" hand-off and the reading-stats page's review CTA. Both used
  // to set `activeFilter` to a dedicated "review" id; now they land on the
  // same `vocab` filter and flip this instead, which `DictionaryContent`
  // already knows how to consume via its `initialView` prop. A plain sidebar
  // click on 单词 (via `handleFilterChange`) always resets this to "all", so
  // the collapsed/review-focused start state never lingers past one visit.
  const [vocabInitialView, setVocabInitialView] = useState<"all" | "review">("all");
  // A word picked in the command palette: the words page opens searched for it.
  const [vocabFocusWord, setVocabFocusWord] = useState<string | undefined>(undefined);
  const [viewMode, setViewMode] = useState<ViewMode>(readStoredViewMode);
  const [sortMode, setSortMode] = useState<"recent" | "manual">(() => localStorage.getItem(SORT_MODE_STORAGE_KEY) === "manual" ? "manual" : "recent");
  const [sortSaving, setSortSaving] = useState(false);
  const [sortError, setSortError] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importSlow, setImportSlow] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  // A book picked or dropped again: the shelf says it is already there and
  // shows where (`locating`, then `located`).
  const [onShelfNotice, setOnShelfNotice] = useState<string | null>(null);
  const [locating, setLocating] = useState<string | null>(null);
  const [located, setLocated] = useState<string | null>(null);
  // How many books were listed when the search last asked for a page.
  const locateAskedAt = useRef<number | null>(null);
  const [syncProgress, setSyncProgress] = useState<{ applied: number; total: number } | null>(null);
  const [userName, setUserName] = useState("");
  const collections = useCollections();

  const isNarrow = useIsNarrow();
  const changeViewMode = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  }, []);

  const handleFilterChange = useCallback((filter: string) => {
    // Any explicit navigation pick is a plain visit, not a review hand-off — see
    // `vocabInitialView` above.
    // Played as a `peer` page change: the old workspace fades where it is and
    // the new one rises into its place (`route-motion.ts`).
    runRouteTransition("peer", () => flushSync(() => {
      setVocabInitialView("all");
      setVocabFocusWord(undefined);
      setActiveFilter(filter);
    }));
  }, []);

  // Written from the state rather than from `handleFilterChange`, because the
  // section also changes from places that never touch the sidebar: the reader's
  // hand-off event, and the reading-stats review CTA.
  useEffect(() => {
    sessionStorage.setItem(ACTIVE_FILTER_SESSION_KEY, activeFilter);
  }, [activeFilter]);

  // The name greets the reader on the home dashboard. Tracking the save rather than
  // the settings modal closing keeps it correct wherever the edit came from —
  // the modal itself is mounted above this page now and never reports back.
  useEffect(() => {
    getAllSettings()
      .then((s) => setUserName(s.user_name ?? ""))
      .catch(() => {});
    const unlisten = listenForSettingsChanged((values) => {
      if ("user_name" in values) setUserName(values.user_name ?? "");
    });
    return () => { unlisten.then((stop) => stop()).catch(() => {}); };
  }, []);

  useEffect(() => {
    const unlisten = getCurrentWebview().listen<string>("open-library-filter", (event) => {
      setActiveFilter(event.payload || "all");
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // The reader sends readers here to review (or to a section, such as all
  // notes) with a navigation intent rather than a global event, so it survives Home not being mounted yet. Cleared
  // right after acting on it, same as Reader.tsx's openVocab handler, so a
  // later back/forward through history doesn't replay it.
  useEffect(() => {
    const state = location.state as { openReview?: boolean; openFilter?: string } | null;
    if (state?.openReview) {
      setVocabInitialView("review");
      setActiveFilter("vocab");
    } else if (state?.openFilter) {
      setActiveFilter(state.openFilter);
    } else {
      return;
    }
    navigate(location.pathname, { replace: true });
  }, [location.state, location.pathname, navigate]);

  // The shelf's query follows the shelf's own filter, not the rail. Deriving it
  // from `activeFilter` asked `list_books` for `filter: "vocab"` the moment the
  // rail left the shelf, so coming back re-read the whole shelf and painted
  // 「加载中」 over the books for a frame or two — one of the jumps in the
  // workspace switch. Kept in state (adjusted during render, not in an effect)
  // so a pick on the shelf reaches the query in the same render.
  const [shelfFilter, setShelfFilter] = useState(() => (isShelfFilter(activeFilter) ? activeFilter : "all"));
  if (isShelfFilter(activeFilter) && activeFilter !== shelfFilter) setShelfFilter(activeFilter);
  const isCollectionFilter = shelfFilter.startsWith("collection:");
  const statusFilter = !isCollectionFilter && shelfFilter !== "all" ? shelfFilter : undefined;
  const collectionId = isCollectionFilter ? shelfFilter.replace("collection:", "") : undefined;

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearchQuery(searchQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const searchParam = debouncedSearchQuery || undefined;

  const { books, loading, failed: booksFailed, hasMore, loadMore, loadingMore, refresh, reorderVisible } = useBooks(statusFilter, searchParam, collectionId, sortMode);
  // The listed books as of the last render, for an import's report to be
  // compared with.
  const listedRef = useRef(books);
  useEffect(() => { listedRef.current = books; }, [books]);

  // Book counts for sidebar badges — lightweight, no book data loaded.
  const [bookCounts, setBookCounts] = useState({ all: 0, reading: 0, finished: 0 });
  // The dashboard re-reads whenever the counts do — every import, delete and
  // sync tick calls `refreshCounts` — and when the window regains focus, which
  // is how a session in a reader window ends from this window's point of view.
  const [dashboardKey, setDashboardKey] = useState(0);
  const loadCounts = useCallback(async () => {
    try {
      const counts = await invoke<{ all: number; reading: number; finished: number }>("get_book_counts");
      setBookCounts(counts);
    } catch (err) {
      console.error("Failed to load book counts:", err);
    }
  }, []);
  const refreshCounts = useCallback(async () => {
    setDashboardKey((key) => key + 1);
    await loadCounts();
  }, [loadCounts]);
  // On mount only the counts: the dashboard is mounting too and reads its own
  // data once. Bumping its key here as well read all of it a second time.
  useEffect(() => { loadCounts(); }, [loadCounts]);
  useEffect(() => {
    const bump = () => setDashboardKey((key) => key + 1);
    window.addEventListener("focus", bump);
    return () => window.removeEventListener("focus", bump);
  }, []);

  // Today's due-for-review count, for the sidebar's words-row badge. Uses
  // `get_vocab_stats` rather than `list_vocab_due_for_review` — the badge only
  // needs a number, and the stats command returns just that over IPC instead
  // of every column of every due word.
  const [dueForReviewCount, setDueForReviewCount] = useState(0);
  const refreshDueForReviewCount = useCallback(async () => {
    try {
      const stats = await invoke<{ due_for_review: number }>("get_vocab_stats");
      setDueForReviewCount(stats.due_for_review);
    } catch (err) {
      console.error("Failed to load vocab stats:", err);
    }
  }, []);
  useEffect(() => { refreshDueForReviewCount(); }, [refreshDueForReviewCount]);
  // `vocab-changed` covers saves, mastery updates and recorded reviews (see
  // useDictionary.ts); `focus` catches anything that happened while another
  // window — or the OS review-in-background flow — had the reader's attention.
  useEffect(() => {
    window.addEventListener("vocab-changed", refreshDueForReviewCount);
    window.addEventListener("focus", refreshDueForReviewCount);
    return () => {
      window.removeEventListener("vocab-changed", refreshDueForReviewCount);
      window.removeEventListener("focus", refreshDueForReviewCount);
    };
  }, [refreshDueForReviewCount]);

  // Keep stable refs for refresh functions so the drag-drop effect doesn't re-register
  const refreshRef = useRef(refresh);
  const countsRefreshRef = useRef(refreshCounts);
  const collectionsRefreshRef = useRef(collections.refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);
  useEffect(() => { countsRefreshRef.current = refreshCounts; }, [refreshCounts]);
  useEffect(() => { collectionsRefreshRef.current = collections.refresh; }, [collections.refresh]);

  // Auto-dismiss import error after 10s
  useEffect(() => {
    if (!importError) return;
    const timer = setTimeout(() => setImportError(null), 10000);
    return () => clearTimeout(timer);
  }, [importError]);

  useEffect(() => {
    if (!onShelfNotice) return;
    const timer = setTimeout(() => setOnShelfNotice(null), ON_SHELF_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [onShelfNotice]);

  // A book an import found on the shelf: pages in until it is listed (the
  // shelf loads a page at a time), then held in its hover look while it
  // scrolls into view. A filter or search that leaves it out, or a page that
  // fails to load, ends the search with the notice alone.
  useEffect(() => {
    if (!locating) return;
    if (books.some((book) => book.id === locating)) {
      setLocating(null);
      setLocated(locating);
      return;
    }
    if (loading || loadingMore) return;
    if (hasMore && locateAskedAt.current !== books.length) {
      locateAskedAt.current = books.length;
      void loadMore();
    } else {
      setLocating(null);
    }
  }, [locating, books, loading, loadingMore, hasMore, loadMore]);
  useEffect(() => {
    if (!located) return;
    document.querySelector("[data-located]")?.scrollIntoView({
      block: "center",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
    const timer = setTimeout(() => setLocated(null), LOCATED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [located]);
  const showOnShelf = useCallback((found: readonly Book[]) => {
    const message = onShelfMessage(found, t);
    if (!message) return;
    setOnShelfNotice(message);
    // The import may have put back a file this device lacked (its card was
    // dimmed) and started its preparation again: the cards catch up.
    const listed = new Map(listedRef.current.map((book) => [book.id, book]));
    const changed = found.some((book) => {
      const card = listed.get(book.id);
      return card !== undefined && (card.available !== book.available
        || card.file_missing !== book.file_missing
        || card.preparation_state !== book.preparation_state);
    });
    if (changed) refreshRef.current();
    // One book is pointed at; for several the count says enough.
    if (found.length === 1) {
      locateAskedAt.current = null;
      setLocated(null);
      setLocating(found[0].id);
    }
  }, [t]);

  // After 5s of any import, hint that things are slower than usual so the
  // user knows the app hasn't frozen. Healthy imports finish in 1–5s; past
  // that, either pdf.js is stalled (PDF_METADATA_TIMEOUT_MS) or the Rust
  // EPUB path is grinding on a large file.
  useEffect(() => {
    if (!importing) {
      setImportSlow(false);
      return;
    }
    const timer = setTimeout(() => setImportSlow(true), IMPORT_SLOW_HINT_MS);
    return () => clearTimeout(timer);
  }, [importing]);

  useEffect(() => {
    const unlistenTick = listen("sync-initial-tick-done", () => {
      setSyncProgress(null);
      refreshRef.current();
      countsRefreshRef.current();
      collectionsRefreshRef.current();
    });
    const unlistenProgress = listen<{ applied: number; total: number }>("sync-progress", (e) => {
      setSyncProgress(e.payload);
    });
    return () => {
      unlistenTick.then((fn) => fn());
      unlistenProgress.then((fn) => fn());
    };
  }, []);

  // Refresh when MCP subprocess writes to the library.
  // Debounced: bulk MCP imports fire hundreds of events in quick
  // succession; without the delay each one triggers a full book list
  // reload, which can OOM/freeze the webview.
  useEffect(() => {
    let mcpDebounce: ReturnType<typeof setTimeout> | null = null;
    const unlistenBooks = listen("mcp:books-changed", () => {
      if (mcpDebounce) clearTimeout(mcpDebounce);
      mcpDebounce = setTimeout(() => {
        refreshRef.current();
        countsRefreshRef.current();
        collectionsRefreshRef.current();
      }, 500);
    });
    const unlistenCollections = listen("mcp:collections-changed", () => {
      collectionsRefreshRef.current();
      refreshRef.current();
      countsRefreshRef.current();
    });
    return () => {
      if (mcpDebounce) clearTimeout(mcpDebounce);
      unlistenBooks.then((fn) => fn());
      unlistenCollections.then((fn) => fn());
    };
  }, []);

  // Covers arrive a tick or two after the books they belong to (the sync
  // engine triggers their iCloud download, then ingests the bytes and writes
  // their thumbnails on a later watcher tick). Refresh so blank cover cards
  // fill in on their own. Debounced: covers land in bursts.
  useEffect(() => {
    let coverDebounce: ReturnType<typeof setTimeout> | null = null;
    const unlisten = listen("sync-covers-ingested", () => {
      if (coverDebounce) clearTimeout(coverDebounce);
      coverDebounce = setTimeout(() => refreshRef.current(), 500);
    });
    return () => {
      if (coverDebounce) clearTimeout(coverDebounce);
      unlisten.then((fn) => fn());
    };
  }, []);

  // Text imports are prepared in the background after their source file has
  // been copied. Refresh their card state as each task starts or finishes.
  useEffect(() => {
    const unlisten = listen("book-preparation-changed", () => {
      refreshRef.current();
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // Native drag/drop imports are handled by Rust so a webview command never
  // receives an arbitrary absolute path. This listener only owns the visual
  // drop state.
  useEffect(() => {
    if (!platform.hasDragDrop) return;
    const unlisten = getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "enter") {
        setIsDragging(event.payload.paths.length > 0);
      } else if (event.payload.type !== "over") {
        setIsDragging(false);
      }
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // Covers native file association and drag/drop imports. The backend emits
  // these after the copy has completed, so a refresh cannot race the import.
  // The batch reports the same "importing" toast and failure summary as the
  // Import button.
  useEffect(() => {
    const unlistenStarted = listen<number>("book-import-started", (event) => {
      if (event.payload > 0) setImporting(true);
    });
    const unlistenSuccess = listen("book-imported", () => {
      refreshRef.current();
      countsRefreshRef.current();
    });
    const unlistenFinished = listen<ImportFinished>("book-import-finished", (event) => {
      setImporting(false);
      const message = importFailureMessage(event.payload.failures, t);
      if (message) setImportError(message);
      showOnShelf(event.payload.on_shelf);
    });
    return () => {
      unlistenStarted.then((fn) => fn());
      unlistenSuccess.then((fn) => fn());
      unlistenFinished.then((fn) => fn());
    };
  }, [t, showOnShelf]);

  const displayBooks = books;
  const canMoveBooks = activeFilter === "all" && !searchQuery && !debouncedSearchQuery && !loading && !sortSaving;
  // Touch's way to reorder: the book menu's 整理顺序 shows a grip on every
  // cover until 完成. Leaving the full, unsearched shelf ends it, since there is
  // nothing to arrange anywhere else. (`sortSaving` blinks during every move,
  // so it is not part of the test.)
  const [arranging, setArranging] = useState(false);
  const arrangeable = activeFilter === "all" && !searchQuery;
  useEffect(() => {
    if (!arrangeable) setArranging(false);
  }, [arrangeable]);
  const handleMoveBook = async (from: number, to: number) => {
    if (!canMoveBooks) return;
    const book = displayBooks[from];
    const target = displayBooks[to];
    if (!book || !target || book.id === target.id) return;
    setSortSaving(true);
    setSortError(false);
    reorderVisible(from, to);
    try {
      const fromRecent = sortMode === "recent";
      await moveBook(book.id, target.id, from < to, fromRecent);
      if (fromRecent) {
        localStorage.setItem(SORT_MODE_STORAGE_KEY, "manual");
        setSortMode("manual");
      } else {
        await refresh();
      }
    } catch (error) {
      console.error("Failed to reorder books:", error);
      setSortError(true);
      await refresh();
    } finally {
      setSortSaving(false);
    }
  };

  const handleImport = async () => {
    // The centred overlay used to make a second import unreachable while one
    // ran; the toast that replaced it does not, so the guard is explicit.
    if (importing) return;
    try {
      setImporting(true);
      try {
        const result = await importBookDialog.importFiles();
        if (result.imported.length > 0) {
          refresh();
          refreshCounts();
        }
        const failureMessage = importFailureMessage(result.failures, t);
        if (failureMessage) setImportError(failureMessage);
        showOnShelf(result.on_shelf);
      } finally {
        setImporting(false);
      }
    } catch (err) {
      console.error("Failed to import book:", err);
      setImportError(formatError(err));
    }
  };

  // The command palette's requests (see `library-actions.ts`). Through a ref so
  // the listener is registered once and still calls this render's import.
  const handleImportRef = useRef(handleImport);
  useEffect(() => { handleImportRef.current = handleImport; });
  useEffect(() => listenForLibraryActions((action) => {
    switch (action.type) {
      case "filter": handleFilterChange(action.filter); break;
      case "word":
        setVocabInitialView("all");
        setVocabFocusWord(action.word);
        setActiveFilter("vocab");
        break;
      case "review":
        setVocabInitialView("review");
        setVocabFocusWord(undefined);
        setActiveFilter("vocab");
        break;
      case "import": void handleImportRef.current(); break;
    }
  }), [handleFilterChange]);

  // The shelf's parts. One layout at every width: the home dashboard, then
  // the shelf under its own heading with the chips beside it (design v2 §5).
  // A phone wraps the chips onto a row of their own and finds books with the
  // search button beside the tab bar rather than a field here.
  const narrowViewIndex = Math.max(0, NARROW_VIEW_CYCLE.indexOf(viewMode));
  const narrowViewLabel = (mode: ViewMode) =>
    mode === "grid2" ? t("home.columnsTwo") : mode === "list" ? t("home.columnsList") : t("home.columnsThree");
  const viewToggle = isNarrow ? (
    // One button that steps 3 columns → 2 → list, showing what is on screen
    // now; a four-way segmented control took a whole row of a phone.
    <Button
      variant="icon"
      size="md"
      className="touch:size-11"
      data-haptic="light"
      aria-label={`${t("home.columnsLabel")}: ${narrowViewLabel(viewMode)}`}
      title={narrowViewLabel(viewMode)}
      onClick={() => changeViewMode(NARROW_VIEW_CYCLE[(narrowViewIndex + 1) % NARROW_VIEW_CYCLE.length])}
    >
      {viewMode === "list" ? <List size={20} /> : viewMode === "grid2" ? <Grid2x2 size={20} /> : <LayoutGrid size={20} />}
    </Button>
  ) : (
    <>
      <Button
        variant="icon"
        size="md"
        active={viewMode !== "list"}
        aria-label={t("home.viewGrid")}
        onClick={() => { if (viewMode === "list") changeViewMode("grid3"); }}
      >
        <LayoutGrid size={16} />
      </Button>
      <Button
        variant="icon"
        size="md"
        active={viewMode === "list"}
        aria-label={t("home.viewList")}
        onClick={() => changeViewMode("list")}
      >
        <List size={16} />
      </Button>
    </>
  );

  const searchInput = (
    <Input
      icon={<Search size={16} />}
      placeholder={t("home.search")}
      value={searchQuery}
      onChange={(e) => setSearchQuery(e.target.value)}
      className="w-[220px] shrink-0"
    />
  );

  const sortSelect = (
    <select
      aria-label={t("home.sortLabel")}
      value={sortMode}
      onChange={(e) => {
        const next = e.target.value === "manual" ? "manual" : "recent";
        setSortMode(next);
        localStorage.setItem(SORT_MODE_STORAGE_KEY, next);
        setSortError(false);
      }}
      className={`shrink-0 cursor-pointer border border-border bg-bg-surface text-text-primary ${isNarrow ? "h-9 rounded-md px-2 text-body" : "h-10 rounded-full px-4 text-body"}`}
    >
      <option value="recent">{t("home.sortRecent")}</option>
      <option value="manual">{t("home.sortManual")}</option>
    </select>
  );

  const arrangeDone = (
    <Button variant="primary" size="sm" data-haptic="light" onClick={() => setArranging(false)}>
      {t("home.arrangeDone")}
    </Button>
  );

  // What the shelf shows in place of books: nothing yet (an empty library),
  // or nothing for this search or filter. The empty library gets the way in
  // (import, where to find books) and nothing else: no sort hint about
  // dragging books that aren't there, no second import button at the foot.
  const shelfShowsNothing = !loading && !booksFailed && displayBooks.length === 0;
  const libraryEmpty = shelfShowsNothing && shelfFilter === "all" && !searchQuery;

  // The drag hints speak to a mouse; a finger reorders through 整理顺序, and
  // gets its own line only while that is on.
  const shelfNotes = (
    <>
      {displayBooks.length > 0 && (sortMode === "manual" || canMoveBooks) && <p className="mt-2 text-caption text-text-muted touch:hidden">{t(canMoveBooks ? sortMode === "recent" ? "home.sortRecentHint" : "home.sortHint" : "home.sortFilteredHint")}</p>}
      {arranging && <p className="mt-2 hidden text-caption text-text-muted touch:block">{t("home.arrangeHint")}</p>}
      {sortError && <p role="alert" className="mt-2 text-caption text-danger-text">{t("home.sortError")}</p>}
    </>
  );

  // The wide grid's last cell (canvas 「v2 首页」): the same import and the
  // same way to find books as the footer below, sized like a book.
  const importTile = (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        onClick={handleImport}
        className="flex aspect-[3/4] w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-[1.5px] border-dashed border-text-muted/40 px-4 text-center text-caption font-medium text-text-muted transition-colors duration-[var(--motion-instant)] hover:border-accent hover:text-accent-text"
      >
        <Upload size={20} />
        {platform.hasDragDrop ? t("home.dropHint") : t("home.importHint")}
      </button>
      <button
        type="button"
        onClick={() => openSettings("library")}
        className="mt-2.5 cursor-pointer text-left text-caption text-text-muted transition-colors hover:text-accent-text"
      >
        {t("home.findBooks")}
      </button>
    </div>
  );

  const onBooksChanged = () => { refresh(); refreshCounts(); collections.refresh(); };
  const activeCollectionId = collectionId;
  const shelfBooks = loading ? (
    <LoadingNote className="text-text-muted text-callout">{t("home.loading")}</LoadingNote>
  ) : booksFailed && displayBooks.length === 0 ? (
    <div role="alert" className="flex flex-col items-center justify-center gap-4 py-16">
      <p className="text-text-muted text-callout">{t("home.loadFailed")}</p>
      <Button variant="secondary" size="md" onClick={() => void refresh()}>
        {t("common.retry")}
      </Button>
    </div>
  ) : displayBooks.length === 0 ? (
    // In the height left under the shelf's header, at the optical centre
    // (`.empty-state`). One amber button a screen (R1): a wide window already
    // has 添一本书 in its top bar, so here it is the quieter 选择文件…; the
    // narrow layout's top bar has only a round +, so the amber one lives here.
    <div className="empty-state gap-4">
      <p className="text-balance text-text-muted text-callout">
        {searchQuery
          ? t("home.noResults")
          : isCollectionFilter
            ? t("home.noCollectionBooks")
            : shelfFilter !== "all"
              ? t("home.noFilteredBooks", { filter: shelfFilter })
              : t(platform.hasDragDrop ? "home.empty" : "home.emptyNoDrop")}
      </p>
      {libraryEmpty && (
        <>
          {isNarrow ? (
            <Button variant="primary" size="md" onClick={handleImport}>
              <Plus size={16} />
              {t("home.importBook")}
            </Button>
          ) : (
            <Button variant="secondary" size="md" onClick={handleImport}>
              {t("home.chooseFile")}
            </Button>
          )}
          {/* The moment someone wants a book is the moment they have none. */}
          <button
            type="button"
            onClick={() => openSettings("library")}
            className="tap-44 mt-3 cursor-pointer text-caption text-text-muted underline underline-offset-2 transition-colors hover:text-accent-text"
          >
            {t("home.emptyFindBooks")}
          </button>
        </>
      )}
    </div>
  ) : (
    <BookSortContext ids={displayBooks.map((book) => book.id)} enabled={canMoveBooks} list={viewMode === "list"} arranging={arranging} onMove={(from, to) => { void handleMoveBook(from, to); }}>
    {viewMode === "list" ? (
    <BookList books={displayBooks} hasMore={hasMore} loadMore={loadMore} loadingMore={loadingMore} sortable={canMoveBooks} activeCollectionId={activeCollectionId} onBooksChanged={onBooksChanged} onArrange={() => setArranging(true)} locatedBookId={located} />
    ) : (
    // The column count only ever narrows the grid on a narrow screen —
    // a wide window always gets the auto-fill grid, whichever of
    // grid2/grid3 happens to be stored, because the button that sets it
    // isn't even on screen there.
    <BookGrid books={displayBooks} hasMore={hasMore} loadMore={loadMore} loadingMore={loadingMore} sortable={canMoveBooks} activeCollectionId={activeCollectionId} onBooksChanged={onBooksChanged} onArrange={() => setArranging(true)} columns={isNarrow ? (viewMode === "grid2" ? 2 : 3) : undefined} trailing={isNarrow ? undefined : importTile} locatedBookId={located} />
    )}
    </BookSortContext>
  );

  const importFooter = (
    <div className="shrink-0 mx-page mb-page flex flex-col items-center gap-1.5">
      <button
        onClick={handleImport}
        className="w-full rounded-lg border border-dashed border-text-muted/40 py-4 flex items-center justify-center gap-2 text-callout text-text-secondary hover:border-accent hover:text-accent-text transition-colors cursor-pointer"
      >
        <Upload size={16} />
        {/* Same button either way — only the invitation to drop is a lie
            on a platform that cannot receive a drop. */}
        {platform.hasDragDrop ? t("home.dropHint") : t("home.importHint")}
      </button>
      {/* The moment someone wants a book is the moment they have none —
          so the list of places to find one belongs here, not only in a
          settings tab they have no reason to open. */}
      <button
        onClick={() => openSettings("library")}
        className="text-caption text-text-muted hover:text-accent-text transition-colors"
      >
        {t("home.findBooks")}
      </button>
    </div>
  );

  const shelf = (
    <main className="relative flex min-w-0 flex-1 flex-col">
      {/* Reserved for the traffic lights, and only where there are any.
          This is a platform question, not a width one — a macOS window
          dragged narrow still has them. */}
      {platform.hasTitleBarInset && <div data-tauri-drag-region className="absolute top-0 left-0 right-0 z-10 h-titlebar" />}
      {/* The foot leaves room for the tab bar where there is one, and for the
          home indicator either way. */}
      {/* While the shelf shows nothing, the scroller is a column, so the
          empty state below takes only the height left under the header. */}
      <div className={`flex-1 overflow-auto pb-[max(var(--tabbar-clearance),var(--spacing-safe-bottom))] ${shelfShowsNothing ? "flex flex-col" : ""}`}>
        <div className={`${TOP_INSET} mx-auto w-full max-w-[1560px] px-page`}>
          {/* Searching is about the shelf; the dashboard steps aside so the
              results start at the top. */}
          {!searchQuery && (
            <HomeDashboard
              userName={userName}
              dueForReviewCount={dueForReviewCount}
              refreshKey={dashboardKey}
              onImport={handleImport}
              onReview={() => { setVocabInitialView("review"); setVocabFocusWord(undefined); setActiveFilter("vocab"); }}
              onOpenFilter={handleFilterChange}
            />
          )}
          <div className="select-none border-b border-border pb-section">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-3 md:flex-nowrap">
              <h2 className="shrink-0 font-serif text-title font-semibold text-text-primary">{t("home.shelf")}</h2>
              {/* Full-bleed on a phone, so a long row of chips scrolls out
                  from under the screen edge instead of stopping at the gutter. */}
              <div className="order-last -mx-page min-w-0 basis-[calc(100%+2*var(--spacing-page))] px-page md:order-none md:mx-0 md:flex-1 md:basis-auto md:px-0">
                <ShelfChips activeFilter={shelfFilter} onFilterChange={handleFilterChange} bookCounts={bookCounts} collections={collections} />
              </div>
              <div className="ml-auto flex items-center gap-2 md:ml-0 md:gap-3">
                {arranging ? (
                  <span className="hidden touch:contents">{arrangeDone}</span>
                ) : null}
                {!isNarrow && searchInput}
                {sortSelect}
                <div className="flex items-center">{viewToggle}</div>
              </div>
            </div>
            {shelfNotes}
          </div>
        </div>

        <LibraryHintBanner />

        <div className={`mx-auto w-full max-w-[1560px] p-page md:pb-10 ${shelfShowsNothing ? "flex flex-1 flex-col" : ""}`}>{shelfBooks}</div>

        {/* The grid carries its own import tile on a wide screen; the list
            has no cell for one, and the phone's grid keeps it out of the
            way at the foot of the shelf. An empty library has its own way
            in, in the middle, so the foot stays clear. */}
        {(viewMode === "list" || isNarrow) && !loading && !libraryEmpty && <div className="mx-auto w-full max-w-[1560px]">{importFooter}</div>}
      </div>
    </main>
  );

  const workspaceContent = (workspace: string) =>
    workspace === "vocab" ? (
        <DictionaryContent initialView={vocabInitialView} focusWord={vocabFocusWord} />
      ) : workspace === "qa" ? (
        // "问答" — one time-ordered list holding what used to be two pages,
        // 对话 and 解释 (docs/impls/archive/home-ia-consolidation.md steps 1 and 7).
        // Rows dispatch on kind; there is no filter to pick between them.
        <QaContent />
      ) : workspace === "notes" ? (
        <AnnotationsContent />
      ) : workspace === "stats" ? (
        <ReadingStatsContent onOpenReview={() => { setVocabInitialView("review"); setActiveFilter("vocab"); }} />
      ) : shelf;
  // Every workspace the rail has visited stays mounted, hidden behind an
  // <Activity>, instead of being torn down and rebuilt on each switch. A
  // rebuild painted the page's placeholder first (「加载中」 at the left edge,
  // an empty state, a dashboard without its cards) and the real page a few
  // frames later in a different place — the sideways flash on every switch.
  // Hidden, a page keeps its rendered content and scroll position; its effects
  // stop and run again when it shows, so it still re-reads its data on every
  // visit and swaps it in place. Pages keep their content on screen while they
  // re-read (`LoadingNote` covers only the very first read).
  const currentWorkspace = workspaceOf(activeFilter);
  const [visitedWorkspaces, setVisitedWorkspaces] = useState<string[]>(() => [currentWorkspace]);
  if (!visitedWorkspaces.includes(currentWorkspace)) setVisitedWorkspaces([...visitedWorkspaces, currentWorkspace]);
  const content = visitedWorkspaces.map((workspace) => (
    <Activity key={workspace} mode={workspace === currentWorkspace ? "visible" : "hidden"}>
      <WorkspacePane>
        <Suspense fallback={null}>{workspaceContent(workspace)}</Suspense>
      </WorkspacePane>
    </Activity>
  ));

  return (
    // `h-dvh`, not `h-screen`: `100vh` on iOS measures the *largest* viewport,
    // which runs the bottom of the layout underneath the home indicator.
    <div className="relative flex h-dvh bg-bg-surface">
      {isNarrow ? (
        <TabBar activeFilter={activeFilter} onFilterChange={handleFilterChange} dueForReviewCount={dueForReviewCount} />
      ) : (
        <NavRail
          activeFilter={activeFilter}
          onFilterChange={handleFilterChange}
          dueForReviewCount={dueForReviewCount}
          userName={userName}
          onOpenSettings={() => openSettings()}
        />
      )}

      {content}

      {isDragging && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-overlay backdrop-blur-sm">
          <div className="flex flex-col items-center gap-4 rounded-xl border-2 border-dashed border-accent bg-bg-surface px-16 py-12 shadow-popover">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-accent-bg">
              <BookOpen size={24} className="text-accent-text" />
            </div>
            <p className="text-title font-semibold text-text-primary">
              {t("home.dropOverlay")}
            </p>
            <p className="text-callout text-text-muted">{bookFormatList(platform.hasFormatConvert)}</p>
          </div>
        </div>
      )}

      {/* Import, its failures and sync progress are toasts (design v2 §5): they
          report on work that runs on its own, so nothing about them needs the
          whole window. On a desktop they share the bottom-right stack; a
          phone shows them at the top, clear of the tab bar. */}
      <Presence>{importing && (
        <Toast icon={<Spinner size="md" className="text-accent-text" />}>
          <span className="flex flex-col">
            <span className="text-text-primary">{t("home.importing")}</span>
            {importSlow && <span className="whitespace-normal text-caption text-text-muted">{t("home.importingSlow")}</span>}
          </span>
        </Toast>
      )}</Presence>

      <Presence>{syncProgress && (
        <Toast icon={<Spinner size="md" className="text-accent-text" fallback={<RefreshCw size={14} className="shrink-0 text-accent-text" />} />}>
          {syncProgress.total > 0
            ? t("shelf.syncingCount", { applied: syncProgress.applied, total: syncProgress.total })
            : t("shelf.syncing")}
        </Toast>
      )}</Presence>

      <Presence>{onShelfNotice && (
        <Toast>{onShelfNotice}</Toast>
      )}</Presence>

      <Presence>{importError && (
        <Toast icon={<AlertCircle size={14} className="shrink-0 text-danger-text" />}>
          <span className="flex items-start gap-3">
            <span className="flex min-w-0 max-w-[420px] flex-col">
              <span className="font-medium text-text-primary">{t("home.importError")}</span>
              <span className="whitespace-normal break-words text-caption">{importError}</span>
            </span>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={() => setImportError(null)}
              className="tap-44 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-bg-input"
            >
              <X size={14} className="text-text-muted" />
            </button>
          </span>
        </Toast>
      )}</Presence>
    </div>
  );
}

/**
 * One rail workspace's box. Where no view transition plays the switch (macOS
 * 12, or a switch that did not come from the rail), its arrival animation
 * replays each time the pane is shown: layout effects run on mount and again whenever the <Activity>
 * around it turns visible, and restarting the CSS animation there is the same
 * short rise a fresh mount used to get.
 */
function WorkspacePane({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.classList.remove("motion-workspace");
    // A rail switch played as a view transition already animates the arrival.
    if (routeTransitionRunning()) return;
    void el.offsetWidth;
    el.classList.add("motion-workspace");
  }, []);
  return <div ref={ref} className="flex min-w-0 flex-1">{children}</div>;
}
