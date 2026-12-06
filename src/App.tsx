import { lazy, Suspense, useEffect, useLayoutEffect, useRef, type ComponentType } from "react";
import { unstable_HistoryRouter as HistoryRouter, Routes, Route, useLocation, useNavigate, useNavigationType } from "react-router";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen } from "@tauri-apps/api/event";
import Home from "./pages/Home";
import AiRouteFallbackNotice from "./components/AiRouteFallbackNotice";
import ReasoningEffortNotice from "./components/ReasoningEffortNotice";
import SettingsHost from "./components/SettingsHost";
import ErrorBoundary from "./components/ErrorBoundary";
import BookOpenGateProvider from "./components/BookOpenGateProvider";
import McpApprovalDialog from "./components/McpApprovalDialog";
import OpenRequests from "./components/OpenRequests";
import OnboardingCard from "./components/onboarding/OnboardingCard";
import UpdateToast from "./components/UpdateToast";
import CommandPalette from "./components/command-palette/CommandPalette";
import { ToastStackProvider } from "./components/toast-stack";
import { UpdaterProvider } from "./hooks/useUpdater";
import { reconcileLanguage } from "./i18n";
import { useAppZoom } from "./hooks/useAppZoom";
import { useRemoteSyncLifecycle } from "./hooks/useRemoteSyncLifecycle";
import { useDailyModelCheck } from "./hooks/useModelChecks";
import { platform } from "./services/platform";
import { useIsNarrow } from "./hooks/useIsNarrow";
import { useOpenBook } from "./hooks/useOpenBook";
import LargeTitleBar from "./components/LargeTitleBar";
import { routeCommitted, routeKeyframes, routeMotion, routeTransitionRunning } from "./components/route-motion";
import { motionDuration, motionEasing, prefersReducedMotion } from "./components/motion";
import { createTransitionHistory } from "./utils/route-history";
import { installAndroidShell } from "./services/android-shell";
import { onShelfWorkspace, requestLibraryAction } from "./components/library-actions";
import { useCoarsePointer } from "./hooks/useCoarsePointer";
import { BOOK_TRANSITION_TARGET } from "./utils/book-transition";
import { getAllSettings, saveSettingsBulk } from "./hooks/useSettings";
import { readingModeDefaultRows } from "./pages/reader/reading-mode-default";
import {
  installCustomFontFaces,
  loadCustomFonts,
  type CustomFontRecord,
} from "./components/custom-fonts";
import { loadEnhancedFontFace } from "./components/enhanced-fonts";
import { themePreferenceOf } from "./components/settings/theme-preference";

const isMainWindow = getCurrentWebviewWindow().label === "main";
// Every navigation passes through this history, which plays it as a page
// transition (`utils/route-history.ts`).
const history = createTransitionHistory({ standalone: getCurrentWebviewWindow().label.startsWith("reader-") });

// Android's safe area, back button, keyboard and bar icons; inert elsewhere.
installAndroidShell({
  historyIndex: () => (window.history.state as { idx?: number } | null)?.idx ?? 0,
  goBack: () => history.go(-1),
  goHome: () => history.replace("/"),
  onShelf: onShelfWorkspace,
  showShelf: () => requestLibraryAction({ type: "filter", filter: "all" }),
});

// Home is the first paint and stays eager. Reader is only reached by
// navigating there, so it ships as its own chunk — opening the shelf no
// longer pays to parse the reader, the AI chat markdown renderer, and
// drag-and-drop before a single book cover appears. Reading stats used to be
// a third lazy route; it is a same-page filter of Home now
// (docs/impls/archive/sidebar-ia-options-mockup.html, option C), so it ships in
// Home's own chunk instead.
const Reader = preloadableLazy(() => import("./pages/Reader"));
const BookDetails = lazy(() => import("./pages/BookDetails"));
// 学习板块的三个全屏页（词卷 / 试卷 / 翻卡）同理只在导航到时才加载。
const FlashcardReview = lazy(() => import("./pages/FlashcardReview"));

/**
 * `lazy`, plus a `preload()` that fetches the chunk ahead of time. Once the
 * chunk is in, the first render of the route gets the module synchronously
 * (a thenable that resolves on the spot), so React never shows the fallback.
 * That matters more than the fetch: a route that suspends at all is held back
 * by React's fallback throttle (~300 ms) before it may paint its content, which
 * was most of the wait between clicking a book and the reader starting to open.
 */
function preloadableLazy<T extends ComponentType<object>>(load: () => Promise<{ default: T }>) {
  let loaded: { default: T } | null = null;
  let pending: Promise<{ default: T }> | null = null;
  const preload = () => {
    pending ??= load().then((module) => (loaded = module), (error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
  const Component = lazy(() => {
    const module = loaded;
    if (!module) return preload();
    return { then: (resolve: (value: { default: T }) => void) => resolve(module) } as Promise<{ default: T }>;
  });
  return Object.assign(Component, { preload });
}

/** Run `task` once the page has had a quiet moment (no `requestIdleCallback` on Safari). */
function whenIdle(task: () => void): () => void {
  const idle = (window as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idle === "function") {
    const id = idle(task, { timeout: 2000 });
    return () => (window as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(task, 1000);
  return () => window.clearTimeout(id);
}

// Chunks load from the local filesystem here, so this is normally on screen
// for less than a frame. It exists only so that frame is a plain rect in the
// destination page's own background rather than a flash of whatever sits
// behind the router — same colour each route already paints once it mounts.
// The reader's one is also where the cover lands when it is the first thing
// the route paints (`utils/book-transition.ts`).
function ReaderFallback() {
  return <div className="h-screen bg-bg-page" style={BOOK_TRANSITION_TARGET} />;
}
const BookDetailsFallback = () => <div className="h-screen bg-bg-page" />;
const StudyPageFallback = () => <div className="h-screen bg-bg-page" />;

function applyTheme(theme: string) {
  const root = document.documentElement;
  if (theme === "dark") {
    root.classList.add("dark");
  } else if (theme === "light") {
    root.classList.remove("dark");
  } else {
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    root.classList.toggle("dark", dark);
  }
}

export default function App() {
  useAppZoom();
  // Only the main window: one report per app, not one per open window.
  useRemoteSyncLifecycle(isMainWindow && platform.syncChannels.includes("webdav"), platform.isIOS || platform.id === "android");
  // Whether each AI service still serves its model: one window asks, once a day.
  useDailyModelCheck(isMainWindow);

  useEffect(() => {
    // The main window starts hidden. Reveal it before any potentially slow
    // backend initialization so a blocked settings query cannot leave the
    // application running without visible UI.
    if (isMainWindow) {
      invoke("app_ready").catch(() => {});
    }

    getAllSettings()
      .then((settings) => {
        const theme = settings.theme ?? "system";
        applyTheme(theme);
        localStorage.setItem("lantern-theme", theme);
        // Phones now default to scrolling; keep a reader who never chose on
        // the page turning they have been reading with. Not urgent (the
        // reader applies the same rule until it is written), so it waits for
        // a quiet moment instead of adding to the startup burst.
        const readingModeRows = isMainWindow ? readingModeDefaultRows(settings) : null;
        if (readingModeRows) {
          whenIdle(() => {
            window.setTimeout(() => {
              saveSettingsBulk(readingModeRows).catch(() => {});
            }, 5000);
          });
        }
      })
      .catch(() => applyTheme("system"));

    // Reconcile the language we picked synchronously from localStorage with
    // the persisted DB value (and persist to the DB on first launch).
    reconcileLanguage();
    loadCustomFonts().catch((error) => console.error("Failed to load custom fonts:", error));
    loadEnhancedFontFace().catch(() => {});
    const unlistenFonts = listen<CustomFontRecord[]>("custom-fonts-changed", (event) => {
      installCustomFontFaces(event.payload);
    });

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
      // Only a reader who chose 跟随系统 follows the OS. Every theme control
      // mirrors the pick into localStorage.
      if (themePreferenceOf(localStorage.getItem("lantern-theme") ?? undefined) === "system") {
        applyTheme("system");
      }
    };
    mq.addEventListener("change", handler);
    return () => {
      mq.removeEventListener("change", handler);
      unlistenFonts.then((stop) => stop()).catch(() => {});
    };
  }, []);

  return (
    <HistoryRouter history={history}>
      <AppContent />
    </HistoryRouter>
  );
}

/**
 * Everything under the router. Split out of `App` only so the page-level error
 * boundary can read the location it resets on — `useLocation` is unavailable
 * above `BrowserRouter`.
 */
function AppContent() {
  const location = useLocation();
  const navigate = useNavigate();
  const isNarrow = useIsNarrow();
  // The library window's global layer (design v2 §5): ⌘K and the bottom-right
  // toast stack. Not on the reader route — where the reader runs inside this
  // window (a single-window platform), its own chrome owns those keys and
  // that corner.
  const stageRef = useRef<HTMLDivElement>(null);
  const navigationType = useNavigationType();
  const coarse = useCoarsePointer();
  const previousPath = useRef(location.pathname);
  // Page push / pop where no view transition carried it (see
  // `route-motion.ts`): under a finger always, and on a desktop webview
  // without view transitions. Only the arriving page moves. `contents` keeps
  // the wrapper out of layout, so the animation targets the page root it holds.
  useLayoutEffect(() => {
    const from = previousPath.current;
    previousPath.current = location.pathname;
    // A page change played as a view transition is waiting for this commit.
    routeCommitted();
    if (routeTransitionRunning() || prefersReducedMotion()) return;
    const kind = routeMotion(navigationType, from, location.pathname);
    const page = stageRef.current?.firstElementChild;
    if ((kind !== "push" && kind !== "pop") || !page || typeof page.animate !== "function") return;
    page.animate(routeKeyframes(kind, { touch: coarse }), {
      duration: motionDuration(coarse ? "base" : "travel"),
      easing: motionEasing("spring-smooth"),
    });
  }, [location.pathname, navigationType, coarse]);
  const libraryLayer = isMainWindow && !location.pathname.startsWith("/reader");

  // The shelf is up and the page is quiet: fetch the reader now, so opening a
  // book does not wait on its chunk or on the fallback in front of it.
  useEffect(() => whenIdle(() => { Reader.preload().catch(() => {}); }), []);

  // An MCP client asking for a book opens it the way a click would: in this
  // window. Needs the router, so it lives here rather than in `App`.
  const openBook = useOpenBook();
  useEffect(() => {
    if (!isMainWindow) return;
    const unlisten = listen<{ id?: string; cfi?: string | null }>("mcp:open-reader", (event) => {
      if (!event.payload.id) return;
      openBook(event.payload.id, { cfi: event.payload.cfi ?? undefined });
    });
    return () => { unlisten.then((stop) => stop()).catch(() => {}); };
  }, [openBook]);

  return (
    <ToastStackProvider enabled={libraryLayer && !isNarrow}>
      {/* Wraps every route, not just Home: the card can be triggered from the
          shelf (BookGrid/BookList) or from a book's own details page, and both
          need to share the same session-dismiss list and undo toast rather than
          each carrying a copy. */}
      <BookOpenGateProvider>
        {/* One page failing should cost that page, not the window. Keyed by the
            path, so navigating anywhere else clears the failure on its own — and
            "back to library" is therefore a real recovery, not a re-render of the
            same broken route. Everything below this line keeps rendering. */}
        <ErrorBoundary
          scope="page"
          resetKey={location.pathname}
          isMainWindow={isMainWindow}
          atHome={location.pathname === "/"}
          onGoHome={() => navigate("/")}
        >
          <div ref={stageRef} className="contents">
          <Routes>
            <Route path="/" element={<Home />} />
            <Route
              path="/reader/:bookId"
              element={<Suspense fallback={<ReaderFallback />}><Reader /></Suspense>}
            />
            <Route
              path="/book/:id"
              element={<Suspense fallback={<BookDetailsFallback />}><BookDetails /></Suspense>}
            />
            <Route
              path="/flashcards"
              element={<Suspense fallback={<StudyPageFallback />}><FlashcardReview /></Suspense>}
            />
          </Routes>
          </div>
        </ErrorBoundary>
        <ErrorBoundary scope="silent"><LargeTitleBar /></ErrorBoundary>
        {/* Passive notices fail silently: a garnish that breaks should disappear,
            not seize the screen to announce itself. Same principle already
            applied to the footnote module — a garnish must never be able to stop
            a book from opening. The error still reaches the console and the
            on-disk log. */}
        <ErrorBoundary scope="silent">
          <ReasoningEffortNotice />
          <AiRouteFallbackNotice />
        </ErrorBoundary>
        {/* Wraps exactly the two surfaces that show an update — the toast and
            the Settings → About row — so they share one lifecycle instead of
            each running its own check. A download begun in Settings therefore
            survives closing the modal, progress and all. Inactive outside the
            main window: one window checks, one window announces. */}
        <UpdaterProvider active={isMainWindow}>
          {/* Settings belong to the window that owns the library, not to a page.
              A desktop reader window forwards to this one by label instead of
              mounting a second modal of its own. */}
          {isMainWindow && <SettingsHost />}
          {isMainWindow && <McpApprovalDialog />}
          {isMainWindow && <OnboardingCard />}
          {isMainWindow && <OpenRequests />}
          {isMainWindow && (
            <ErrorBoundary scope="silent">
              <UpdateToast />
            </ErrorBoundary>
          )}
        </UpdaterProvider>
        {libraryLayer && (
          <ErrorBoundary scope="silent">
            <CommandPalette />
          </ErrorBoundary>
        )}
      </BookOpenGateProvider>
    </ToastStackProvider>
  );
}
