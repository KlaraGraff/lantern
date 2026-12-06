import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useBookOpenGate } from "./BookOpenGateProvider";
import { shouldShowOnboarding } from "./onboarding/onboarding-state";
import { getBook, isPendingPreparation } from "../hooks/useBooks";
import { useSettings } from "../hooks/useSettings";

interface PreparationChanged {
  book_id: string;
  state: string;
}

/**
 * Opens a book the OS asked Lantern to open: a double-click or 打开方式 on
 * Windows (`src-tauri/src/platform/open_files.rs`), 打开方式 or a drop on the
 * Dock icon on macOS, Open with or Share on Android. The backend has imported
 * it by then, or found it on the shelf already (the same file is never
 * imported twice), and the shelf has refreshed as after any import; this
 * opens it through the same gate a click on its cover goes through, so a book
 * already read opens where it was left.
 *
 * The request waits in the backend until this takes it (`take_open_request`).
 * It is announced when the book is imported and again once the page is up
 * (`app_ready`), so the book that launched the app is not lost to a page that
 * was not listening yet, and a launch without one asks nothing at startup.
 * A book still being prepared (TXT, MOBI…) opens once it is ready; one whose
 * preparation failed stays on the shelf, which says so. Nothing opens over
 * first-run onboarding: the book waits for it.
 *
 * Mounted once, in the library window, inside `BookOpenGateProvider`.
 */
export default function OpenRequests(): null {
  const requestOpen = useBookOpenGate();
  const { settings, loading } = useSettings();
  const onboarding = loading || shouldShowOnboarding(settings);
  const [bookId, setBookId] = useState<string | null>(null);

  useEffect(() => {
    const unlisten = listen("book-open-requested", () => {
      // No unmount guard on the answer: what is taken is gone from the backend.
      invoke<string | null>("take_open_request")
        .then((id) => { if (id) setBookId(id); })
        .catch(() => {});
    });
    return () => { unlisten.then((stop) => stop()).catch(() => {}); };
  }, []);

  useEffect(() => {
    if (!bookId || onboarding) return;
    let disposed = false;
    const tryOpen = async () => {
      const book = await getBook(bookId).catch(() => null);
      if (disposed) return;
      if (book && isPendingPreparation(book) && book.preparation_state !== "failed") return;
      setBookId(null);
      if (book && !isPendingPreparation(book)) requestOpen(book);
    };
    const unlisten = listen<PreparationChanged>("book-preparation-changed", (event) => {
      if (event.payload.book_id === bookId) void tryOpen();
    });
    // Looked at only once listening, so a preparation finishing in between is heard.
    void unlisten.then(tryOpen, () => {});
    return () => {
      disposed = true;
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [bookId, onboarding, requestOpen]);

  return null;
}
