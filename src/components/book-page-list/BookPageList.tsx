import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MoreHorizontal } from "../icons.ts";
import { useLongPress } from "../../hooks/useLongPress";
import { anchorTransformOrigin } from "../motion";
import { useBookMeta } from "./useBookMeta";

/**
 * The 「书页」 list the 笔记 and 讨论 pages share, on the phone and the desktop
 * alike (`docs/impls` L1; the picture is `img/v2-*-l1.jpg` in the comparison
 * page). Each book is a short page of its own: a small cover and the title in
 * the book's serif, then what the reader left in it, separated by space alone
 * — no rules between rows and no icons standing on every row. A row opens
 * with a tap; everything else (edit, delete, back to the text) waits behind a
 * long press, a right click, or the 「…」 that fades in under the pointer.
 */
export function BookPageList({ children }: { children: ReactNode }) {
  return <div className="max-w-[760px] pb-2">{children}</div>;
}

interface BookPageGroupProps {
  bookId: string | null;
  /** The title the entries carry; empty falls back to the library's, then to `untitled`. */
  title: string;
  /** 「书外」: the group with no book, or a book the library no longer knows. */
  untitled: string;
  /** 「4 处」, 「2 次讨论」 — the caller's noun. */
  countLabel: string;
  children: ReactNode;
}

export function BookPageGroup({ bookId, title: carried, untitled, countLabel, children }: BookPageGroupProps) {
  const meta = useBookMeta(bookId);
  const title = (bookId && (carried || meta?.title)) || untitled;
  const byline = [meta?.author, countLabel].filter(Boolean).join(" · ");
  return (
    <section data-book-page-group className="mt-12 first:mt-2">
      <header className="mb-6 flex items-center gap-3.5">
        <BookTile title={title} cover={meta?.cover ?? null} outside={!bookId} />
        <div className="min-w-0">
          <h2 className="truncate font-serif text-title leading-snug text-text-primary">{title}</h2>
          <p className="mt-0.5 truncate text-caption text-text-muted">{byline}</p>
        </div>
      </header>
      <div className="flex flex-col gap-8">{children}</div>
    </section>
  );
}

/** 30×42, a book's proportions. The letter tile stands in until (or instead of) a cover. */
function BookTile({ title, cover, outside }: { title: string; cover: string | null; outside: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  const frame = "h-[42px] w-[30px] shrink-0 overflow-hidden rounded-[3px] shadow-[0_1px_2px_rgb(0_0_0/0.18)]";
  if (cover && failed !== cover) {
    return <img src={cover} alt="" aria-hidden="true" loading="lazy" decoding="async" onError={() => setFailed(cover)} className={`${frame} object-cover`} />;
  }
  const letter = outside ? "" : Array.from(title.trim())[0]?.toUpperCase() ?? "";
  return (
    <span aria-hidden="true" className={`${frame} flex items-center justify-center bg-bg-muted font-serif text-callout text-text-muted`}>
      {letter}
    </span>
  );
}

export interface RowAction {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  danger?: boolean;
}

interface BookPageEntryProps {
  /** What a tap does: back to the passage, open the discussion. */
  onOpen: () => void;
  /** Read out for the row and for its 「…」. */
  label: string;
  actions: RowAction[];
  children: ReactNode;
  /** Below the row and outside its tap target: an open editor, a delete confirmation. */
  after?: ReactNode;
}

export function BookPageEntry({ onOpen, label, actions, children, after }: BookPageEntryProps) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<{ x: number; y: number; fromKeyboard: boolean } | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const longPress = useLongPress((x, y) => setMenu({ x, y, fromKeyboard: false }));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen();
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      setMenu({ x: rect.left + 16, y: rect.top + 16, fromKeyboard: true });
    }
  };

  return (
    <article data-book-page-entry className="group/entry">
      <div className="flex items-start gap-2">
        {/* Not a <button>: an answer can render block elements, which HTML
            forbids inside one. */}
        <div
          role="button"
          tabIndex={0}
          aria-label={label}
          onClick={onOpen}
          onKeyDown={onKeyDown}
          onContextMenu={(event) => {
            if (actions.length === 0) return;
            event.preventDefault();
            setMenu({ x: event.clientX, y: event.clientY, fromKeyboard: false });
          }}
          {...longPress}
          className="min-w-0 flex-1 cursor-pointer touch:select-none rounded-[var(--radius-item)] text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/40 touch:[-webkit-touch-callout:none]"
        >
          {children}
        </div>
        {actions.length > 0 && (
          // Under a mouse only, and only while the pointer is on the row: the
          // list stays a page of text until the reader reaches for it.
          <button
            ref={moreRef}
            type="button"
            aria-label={t("bookPage.moreActions")}
            title={t("bookPage.moreActions")}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={() => {
              const rect = moreRef.current?.getBoundingClientRect();
              if (rect) setMenu({ x: rect.right, y: rect.bottom + 4, fromKeyboard: true });
            }}
            className={`-mr-1 flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-opacity hover:bg-bg-input hover:text-text-primary focus-visible:opacity-100 group-hover/entry:opacity-100 touch:hidden ${menu ? "opacity-100" : "opacity-0"}`}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
      </div>
      {after}
      {menu && (
        <RowMenu
          x={menu.x}
          y={menu.y}
          focusFirst={menu.fromKeyboard}
          actions={actions}
          onClose={() => setMenu(null)}
        />
      )}
    </article>
  );
}

/**
 * The row's actions, under the finger or the cursor. Portaled to `<body>`:
 * the list scrolls inside a masked edge (`.scroll-edge`), which would clip a
 * menu opened near it.
 */
function RowMenu({ x, y, actions, focusFirst, onClose }: {
  x: number;
  y: number;
  actions: RowAction[];
  focusFirst: boolean;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ left: x, top: y, visibility: "hidden" });

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const gap = 8;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    // A menu from the 「…」 hangs from the button's right edge; one from a
    // press or a click opens beside the point, flipped away from the edges.
    const preferLeft = focusFirst ? x - width : x;
    const left = Math.max(gap, Math.min(preferLeft, window.innerWidth - width - gap));
    const top = y + height > window.innerHeight - gap ? Math.max(gap, y - height) : y;
    setStyle({ left, top });
    anchorTransformOrigin(element, { x, y }, { left, top });
  }, [x, y, focusFirst]);

  useEffect(() => {
    if (focusFirst) menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [focusFirst]);

  useEffect(() => {
    // `pointerdown`, not `mousedown`: WebKit answers the lifted finger of the
    // long press that opened this with a synthetic mouse burst, which a
    // mouse listener would read as a press outside (see BookContextMenu).
    const onPressOutside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    const onScroll = () => onClose();
    document.addEventListener("pointerdown", onPressOutside);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPressOutside);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      onKeyDown={move}
      className="motion-pop surface-menu fixed z-50 min-w-[180px]"
      style={style}
    >
      {actions.map((action) => (
        <button
          key={action.key}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            action.onSelect();
          }}
          className={`flex h-[30px] w-full items-center gap-3 rounded-[var(--radius-item)] px-3 text-left text-body font-medium outline-none touch:h-11 hover:bg-accent-bg focus-visible:bg-accent-bg ${action.danger ? "text-danger-text" : "text-text-primary"}`}
        >
          <span className={`flex shrink-0 ${action.danger ? "text-danger-text" : "text-text-muted"}`}>{action.icon}</span>
          <span className="flex-1">{action.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
