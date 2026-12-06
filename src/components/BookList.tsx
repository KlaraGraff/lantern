import { useState, useRef } from "react";
import { Presence } from "./presence";
import { isReadingOnlyBook } from "./reader-settings";
import { useBookOpenGate } from "./BookOpenGateProvider";
import { AlertCircle, Check, CloudDownload } from "./icons.ts";
import type { Book } from "../hooks/useBooks";
import { coverShowsState, deleteBook, isPendingPreparation, markFinished, needsPreparation, retryPreparation, updateBookStatus } from "../hooks/useBooks";
import { useNavigate } from "react-router";
import BookContextMenu from "./BookContextMenu";
import EditMetadataModal from "./EditMetadataModal";
import { useTranslation } from "react-i18next";
import DeleteBookDialog, { type DeleteBookNotePolicy } from "./DeleteBookDialog";
import IndexManagerModal from "./IndexManagerModal";
import LoadMoreSentinel from "./ui/LoadMoreSentinel";
import { useShelfCoverage } from "../hooks/useShelfCoverage";
import { useLongPress } from "../hooks/useLongPress";
import { toPlainText } from "../utils/plain-text";
import { SortableBookItem } from "./BookSort";
import { platform } from "../services/platform";
import { wantsNewWindow } from "../utils/reader-open-mode";
import { nameBookCover } from "../utils/book-transition";
import { bookCoverSrc } from "../utils/book-cover";
import Spinner from "./ui/Spinner";

/** The cover, loaded lazily by address, or the title when there is none yet
 * (or it fails to load). No title when the cover shows a state of its own. */
function CoverImage({ src, alt, title }: { src: string | null; alt: string; title?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-bg-muted">
        {title && <span className="text-micro text-text-muted text-center px-1">{title}</span>}
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className="w-full h-full object-cover"
      onError={() => setFailedSrc(src)}
    />
  );
}

interface BookListProps {
  books: Book[];
  hasMore?: boolean;
  loadMore?: () => void;
  loadingMore?: boolean;
  activeCollectionId?: string;
  onBooksChanged?: () => void;
  sortable?: boolean;
  /** Touch: the book menu's 整理顺序, which turns on the shelf's arranging mode. */
  onArrange?: () => void;
  /** A book an import found already on the shelf: it wears its hover look
   *  (`data-located`) while `Home` scrolls to it. */
  locatedBookId?: string | null;
}

export default function BookList({ books, hasMore, loadMore, loadingMore, activeCollectionId, onBooksChanged, sortable = false, onArrange, locatedBookId }: BookListProps) {
  const { t } = useTranslation();
  const requestOpen = useBookOpenGate();
  const navigate = useNavigate();
  const coverageOf = useShelfCoverage();
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    book: Book;
  } | null>(null);
  const [editBook, setEditBook] = useState<Book | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Book | null>(null);
  const [indexBookId, setIndexBookId] = useState<string | null>(null);

  const handleContextMenu = (e: React.MouseEvent, book: Book) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, book });
  };

  // The finger's spelling of the same gesture. Without it the nine actions in
  // `BookContextMenu` have no entry point at all on a phone.
  const longPressBook = useRef<Book | null>(null);
  const longPress = useLongPress((x, y) => {
    const book = longPressBook.current;
    if (book) setContextMenu({ x, y, book });
  });

  // An unavailable book still opens: the reader owns the iCloud download and
  // shows the waiting screen. Refusing the click here left evicted books dead.
  const openBook = async (book: Book, newWindow = false) => {
    if (needsPreparation(book) && book.preparation_state === "failed") {
      await retryPreparation(book);
      onBooksChanged?.();
      return;
    }
    // A book whose file can't be found has nothing for the reader to open,
    // which would only wait on a load that never comes. Its badge says why,
    // and the context menu still offers Delete Book.
    if (book.file_missing) return;
    if (!isPendingPreparation(book)) requestOpen(book, newWindow ? { newWindow: true } : undefined);
  };

  // Same gestures as `BookGrid`: ⌘/Ctrl-click for a window of its own.
  const clickBook = (event: React.MouseEvent<HTMLElement>, book: Book) => {
    const newWindow = platform.hasWindow && wantsNewWindow(event, platform.id === "macos");
    if (!newWindow) nameBookCover(event.currentTarget.querySelector<HTMLElement>("[data-book-cover]"));
    openBook(book, newWindow).catch(() => {});
  };

  return (
    <>
      <div className="flex flex-col gap-4 p-page">
        {books.map((book) => (
          <SortableBookItem key={book.id} id={book.id} enabled={sortable} list>
          <button
            onClick={(event) => clickBook(event, book)}
            onContextMenu={(e) => handleContextMenu(e, book)}
            {...longPress}
            onPointerDown={(e) => { longPressBook.current = book; longPress.onPointerDown(e); }}
            data-located={book.id === locatedBookId ? "" : undefined}
            className={`flex w-full items-start gap-4 p-4 border border-border rounded-lg text-left hover:bg-bg-muted data-[located]:bg-bg-muted transition-colors ${sortable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"} ${book.available === false || book.file_missing ? "opacity-60" : ""} ${isPendingPreparation(book) ? "cursor-wait" : ""}`}
          >
            {/* Cover */}
            <div data-book-cover={book.id} className="relative w-[96px] h-[144px] shrink-0 rounded-lg overflow-hidden bg-border shadow-card">
              {/* The state icon takes the placeholder's centre; the title is
                  beside the cover (see BookGrid). */}
              <CoverImage src={bookCoverSrc(book)} alt={book.title} title={coverShowsState(book) ? undefined : book.title} />
              {book.available === false && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                  <CloudDownload size={24} className="text-white" />
                </div>
              )}
              {isPendingPreparation(book) && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                  {book.preparation_state === "failed" ? <AlertCircle size={24} className="text-white" /> : <Spinner size="lg" className="text-white" />}
                </div>
              )}
              {book.status === "finished" && book.available !== false && (
                <div className="absolute top-1 right-1 w-[22px] h-[20px] bg-success rounded-full flex items-center justify-center">
                  <Check size={12} className="text-white" strokeWidth={3} />
                </div>
              )}
            </div>

            {/* Info */}
            <div className="flex-1 min-w-0 h-[144px] flex flex-col">
              <h3 className="text-title font-semibold text-text-primary tracking-[-0.44px] leading-[27px]">
                {book.title}
              </h3>
              <p className="text-callout text-text-secondary tracking-[-0.15px] leading-5">
                {book.file_missing && (
                  <span className="mr-2 rounded-full bg-bg-muted px-2 py-0.5 text-caption text-danger-text">
                    {t("bookGrid.fileMissing")}
                  </span>
                )}
                {isReadingOnlyBook(book) && (
                  <span className="mr-2 rounded-full bg-bg-muted px-2 py-0.5 text-caption text-text-muted" title={t("bookGrid.readingOnlyTitle")}>
                    {t("bookGrid.readingOnly")}
                  </span>
                )}
                {book.author}
              </p>
              {/* The blurb is `dc:description` straight out of the EPUB, and
                  that field is allowed to carry markup — untrusted markup, at
                  that. One truncated line has no use for it either way. */}
              {book.description && (
                <p className="text-caption text-text-muted leading-4 mt-1 truncate">
                  {toPlainText(book.description)}
                </p>
              )}
              {isPendingPreparation(book) && (
                <p className="mt-1 text-caption text-text-muted">
                  {book.preparation_state === "failed" ? t("book.preparationFailed") : t("book.preparing")}
                </p>
              )}

              <div className="mt-auto">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-caption text-text-secondary">
                      {book.status === "finished"
                        ? t("bookGrid.finished")
                        : book.status === "reading"
                          ? t("bookGrid.progressLine", { percent: Math.round(book.progress) })
                          : t("bookGrid.notStarted")}
                    </span>
                    {book.pages != null && (
                      <span className="text-caption text-text-secondary">
                        {t("bookGrid.pages", { count: book.pages })}
                      </span>
                    )}
                  </div>
                  {/* In list view the cover is too small to carry a badge, so
                      the same number rides in the meta line instead. */}
                  {(() => {
                    const percent = coverageOf(book.id);
                    return percent === null ? null : (
                      <span className="text-caption text-text-muted">
                        {t("shelfCoverage.listLine", { percent })}
                      </span>
                    );
                  })()}
                  <div className="w-full h-1.5 bg-accent/20 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-accent rounded-full"
                      style={{ width: `${book.status === "finished" ? 100 : book.progress}%` }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </button>
          </SortableBookItem>
        ))}
      </div>

      <Presence>{contextMenu && (
        <BookContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          bookId={contextMenu.book.id}
          bookStatus={contextMenu.book.status}
          activeCollectionId={activeCollectionId}
          onClose={() => setContextMenu(null)}
          onOpenInNewWindow={() => {
            const book = contextMenu.book;
            setContextMenu(null);
            openBook(book, true).catch(() => {});
          }}
          onViewDetails={() => {
            const id = contextMenu.book.id;
            setContextMenu(null);
            navigate(`/book/${id}`);
          }}
          onMarkFinished={async () => {
            await markFinished(contextMenu.book.id);
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onMarkReading={async () => {
            await updateBookStatus(contextMenu.book.id, "reading");
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onMarkUnread={async () => {
            await updateBookStatus(contextMenu.book.id, "unread");
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onEditInfo={() => {
            setEditBook(contextMenu.book);
            setContextMenu(null);
          }}
          onManageIndex={() => { setIndexBookId(contextMenu.book.id); setContextMenu(null); }}
          onDelete={() => {
            setDeleteTarget(contextMenu.book);
            setContextMenu(null);
          }}
          onBooksChanged={onBooksChanged}
          onArrange={sortable && onArrange ? () => { setContextMenu(null); onArrange(); } : undefined}
        />
      )}</Presence>

      <Presence>{deleteTarget && (
        <DeleteBookDialog
          title={deleteTarget.title}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async (policy: DeleteBookNotePolicy) => {
            await deleteBook(deleteTarget.id, policy === "preserve");
            setDeleteTarget(null);
            onBooksChanged?.();
          }}
        />
      )}</Presence>

      <Presence>{editBook && (
        <EditMetadataModal
          bookId={editBook.id}
          currentTitle={editBook.title}
          currentAuthor={editBook.author}
          currentCover={bookCoverSrc(editBook)}
          onClose={() => setEditBook(null)}
          onSaved={() => {
            setEditBook(null);
            onBooksChanged?.();
          }}
        />
      )}</Presence>
      <Presence>{indexBookId && (
        <IndexManagerModal
          bookId={indexBookId}
          bookTitle={books.find((book) => book.id === indexBookId)?.title}
          onClose={() => setIndexBookId(null)}
        />
      )}</Presence>

      {hasMore && <LoadMoreSentinel loadMore={loadMore} loadingMore={loadingMore} />}
    </>
  );
}
