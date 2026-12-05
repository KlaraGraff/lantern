import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Plus, Square } from "../icons.ts";
import { Presence } from "../presence";

/** The composer's most lines before it scrolls instead of growing. */
const MAX_LINES = 6;
const LINE_PX = 22;
/** How far the fade above the capsule reaches over the transcript. */
export const COMPOSER_FADE_PX = 28;

interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onFocus?: () => void;
  placeholder: string;
  /** Whether the arrow sends now: something typed and nothing in the way. */
  canSend: boolean;
  streaming: boolean;
  onSend: () => void;
  /** Present when an answer being written can be stopped. */
  onStop?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  /** The "+" menu's contents; `close` dismisses it. No menu, no "+". */
  menu?: (close: () => void) => ReactNode;
  /** Rows that sit just above the capsule: quote chips, a status line. */
  above?: ReactNode;
  /** Shown as a round "↓" over the capsule when the reader has scrolled away from the newest message. */
  jumpToLatest?: { visible: boolean; onJump: () => void };
  className?: string;
}

/**
 * The discussion composer: a floating capsule with "+" on the left (the
 * answer's sources, no-spoilers, the book index) and the send arrow on the
 * right, which stays faint until there is something to send. It grows with
 * what is typed, up to six lines. The page fades out behind it
 * (`.edge-fade-bottom`); the caller sets `--edge-color` to its own background.
 * One component for the reader's panel and sheet and the discussions page, on
 * every platform.
 */
export default function ChatComposer({
  value, onChange, onKeyDown, onFocus, placeholder, canSend, streaming, onSend, onStop,
  textareaRef, menu, above, jumpToLatest, className = "",
}: ChatComposerProps) {
  const { t } = useTranslation();
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? ownRef;

  // Grow with the text: reset to one line, then take what the text needs.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, LINE_PX * MAX_LINES + 20)}px`;
  }, [value, ref]);

  const stoppable = streaming && onStop;

  return (
    <div
      className={`edge-fade-bottom relative shrink-0 [&>*]:pointer-events-auto ${className}`}
      style={{
        marginTop: -COMPOSER_FADE_PX,
        paddingTop: COMPOSER_FADE_PX,
        ["--edge-fade-solid" as string]: `calc(100% - ${COMPOSER_FADE_PX}px)`,
      }}
    >
      {jumpToLatest && (
        <div className="pointer-events-none absolute inset-x-0 top-[-22px] z-10 flex justify-center">
          <Presence>{jumpToLatest.visible && (
            <button
              type="button"
              onClick={jumpToLatest.onJump}
              aria-label={t("ai.jumpToLatest")}
              title={t("ai.jumpToLatest")}
              className="motion-pop glass-bar pointer-events-auto flex size-10 cursor-pointer items-center justify-center rounded-full text-text-primary"
            >
              <ArrowDown size={18} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}</Presence>
        </div>
      )}
      {above && <div className="mb-2 flex flex-col gap-2">{above}</div>}
      <div className="composer-capsule flex items-end gap-1 p-1.5">
        {menu && (
          <MenuButton
            label={t("ai.composer.options")}
            icon={<Plus size={20} strokeWidth={1.8} aria-hidden="true" />}
            placement="above"
            align="left"
            className="size-10 text-text-secondary"
          >
            {menu}
          </MenuButton>
        )}
        <textarea
          ref={ref}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          onFocus={onFocus}
          placeholder={placeholder}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          rows={1}
          className={`min-h-10 min-w-0 flex-1 resize-none bg-transparent py-[9px] text-callout leading-[22px] text-text-primary outline-none placeholder:font-serif placeholder:text-text-placeholder ${menu ? "" : "pl-3"}`}
        />
        <button
          type="button"
          onClick={stoppable ? onStop : onSend}
          title={stoppable ? t("ai.stop") : t("ai.send")}
          aria-label={stoppable ? t("ai.stop") : t("ai.send")}
          disabled={!stoppable && !canSend}
          className="composer-send size-10 shrink-0"
        >
          {stoppable ? <Square size={15} fill="currentColor" /> : <ArrowUp size={20} strokeWidth={2} />}
        </button>
      </div>
    </div>
  );
}

/**
 * A round icon button that opens a small menu: the composer's "+" and the
 * panel header's "…". `children` gets a `close` that also returns focus.
 */
export function MenuButton({ label, icon, children, placement = "below", align = "right", className = "", disabled }: {
  label: string;
  icon: ReactNode;
  children: (close: () => void) => ReactNode;
  placement?: "above" | "below";
  align?: "left" | "right";
  className?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePress);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePress);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div
      ref={rootRef}
      className="relative shrink-0"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className={`flex cursor-pointer items-center justify-center rounded-full transition-colors duration-[var(--motion-instant)] hover:bg-text-primary/[0.06] disabled:cursor-default disabled:opacity-40 ${className}`}
      >
        {icon}
      </button>
      <Presence>{open && (
        <div
          role="menu"
          aria-label={label}
          className={`motion-pop surface-menu absolute z-50 w-[272px] overflow-hidden py-1 ${
            placement === "above" ? "bottom-full mb-2" : "top-full mt-1.5"
          } ${align === "left" ? "left-0" : "right-0"}`}
        >
          {children(close)}
        </div>
      )}</Presence>
    </div>
  );
}

/** A heading inside the "+" or "…" menu. */
export function MenuHeading({ children }: { children: ReactNode }) {
  return <p className="px-3 pb-1 pt-2 text-caption text-text-muted">{children}</p>;
}

/** A plain row inside the "+" or "…" menu. */
export function MenuRow({ icon, label, onSelect, trailing, role = "menuitem", checked, disabled }: {
  icon?: ReactNode;
  label: ReactNode;
  onSelect: () => void;
  trailing?: ReactNode;
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === "menuitem" ? undefined : checked}
      disabled={disabled}
      onClick={onSelect}
      className="flex min-h-9 w-full cursor-pointer items-center gap-2.5 px-3 py-1.5 text-left text-body text-text-primary hover:bg-text-primary/[0.06] disabled:cursor-default disabled:opacity-40"
    >
      {icon && <span className="flex size-4 shrink-0 items-center justify-center text-text-muted">{icon}</span>}
      <span className="min-w-0 flex-1">{label}</span>
      {trailing}
    </button>
  );
}

/** Whether the transcript is more than a screen above its newest message, and a way back down. */
export function useJumpToLatest(
  scrollerRef: RefObject<HTMLElement | null>,
  listRef: RefObject<HTMLElement | null>,
  messageCount: number,
) {
  const [far, setFar] = useState(false);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const measure = () => {
      const list = listRef.current;
      if (!list) { setFar(false); return; }
      const below = list.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
      setFar(below > scroller.clientHeight);
    };
    measure();
    scroller.addEventListener("scroll", measure, { passive: true });
    return () => scroller.removeEventListener("scroll", measure);
  }, [scrollerRef, listRef, messageCount]);

  const jump = () => {
    const scroller = scrollerRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;
    const below = list.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
    scroller.scrollBy({ top: below + 16, behavior: "smooth" });
  };
  return { far, jump };
}
