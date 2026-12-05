import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { pushKeyLayer } from "../layer-stack";
import { focusFirstElement, trapTabKey } from "../focus-trap";
import { motionDuration } from "../motion";
import { presencePortal } from "../presence";
import { HALF_FRACTION, resolveSheetRelease, sheetRecedeProgress, type SheetDetent } from "./bottom-sheet-drag";
import { setSheetRecede, SheetHostContext } from "./sheet-recede";

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  /** Heading above the option list. Omitted entirely when the caller has no good title text — see `Select`. */
  title?: string;
  /** Second, muted line under the title. */
  description?: string;
  /**
   * Off for a caller that already traps focus on its own root — the learning
   * card does, on the wrapper it puts `tabIndex={-1}` on. Two traps over one
   * dialog is not twice as safe: this one listens on `document` in the capture
   * phase, so it would eat the Escape the caller's own listener is waiting for,
   * and Tab would be answered by whichever trap ran first.
   */
  manageFocus?: boolean;
  /**
   * Off when the children own their scrolling. The default single scroll
   * region is right for a list of options; a card with its own sticky header
   * and internal panes needs the height handed to it instead.
   */
  scroll?: boolean;
  /**
   * Two heights instead of "as tall as the content": about half the screen and
   * nearly all of it. The grabber drags between them, and below half closes.
   * For panels that are a place to work (the reader's assistant, contents,
   * notes) rather than a list to pick one thing from.
   */
  detents?: boolean;
  /** Where a detented sheet opens. */
  initialDetent?: SheetDetent;
  /**
   * Render where it is declared instead of portaling to `document.body`. The
   * reader sets its theme as CSS variables on its own shell, and a sheet
   * portaled past that shell would wear the app's colours over the book's.
   * When the screen provides a `SheetHostContext` box (the reader does), the
   * sheet goes there: still inside the shell, but outside the page that
   * recedes behind it.
   */
  inline?: boolean;
  /**
   * Stay mounted (hidden) while closed, so whatever the children hold — a
   * scroll position, search results, a half-typed question — is still there
   * the next time the sheet opens.
   */
  keepMounted?: boolean;
  /** The dialog element itself, for callers that layer their own Escape handling against it. */
  sheetRef?: (node: HTMLDivElement | null) => void;
  children: ReactNode;
}


/**
 * A sheet that rises from the bottom edge: the touch presentation for pickers
 * that are a dropdown (`OptionMenu`) under a mouse — see `Select` — and for
 * anything else that is a floating box on a desktop and has nowhere to float
 * on a phone. Scrim + sheet, portaled to `document.body` the same way every
 * other dialog in the app is (`ConfirmDialog`, `DensityHelpDialog`): there is
 * no shared portal-root component to route through, just
 * `createPortal(..., document.body)` called at the point of use.
 *
 * Everything a sheet looks like — the scrim, the corner radius, the grabber,
 * the height ceiling, the layer it sits on, how it moves — lives here and only
 * here. What callers genuinely differ on (focus, scrolling, one height or two,
 * where it mounts) are props rather than a second copy of this file: sheets
 * that disagree about their own geometry are sheets a reader can tell apart,
 * which is the one thing they must never be.
 */
export default function BottomSheet({
  open,
  onClose,
  title,
  description,
  manageFocus = true,
  scroll = true,
  detents = false,
  initialDetent = "half",
  inline = false,
  keepMounted = false,
  sheetRef: sheetRefProp,
  children,
}: BottomSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const host = useContext(SheetHostContext);

  // `present`: in the DOM and visible (open, or still falling away).
  // `raised`: at its resting place rather than below the edge. The two are
  // split so the sheet can mount below the edge and rise on the next frame,
  // and fall below the edge before it unmounts.
  const [present, setPresent] = useState(open);
  const [raised, setRaised] = useState(false);
  const [detent, setDetent] = useState<SheetDetent>(initialDetent);
  // The live drag: where the finger started and how far it has come (px, down
  // positive), plus the sheet's height when it started so a drag never jumps.
  const [drag, setDrag] = useState<{ startY: number; startHeight: number; container: number; dy: number; lastY: number; lastT: number; velocity: number } | null>(null);

  useEffect(() => {
    if (open) {
      setPresent(true);
      setDetent(initialDetent);
      const frame = requestAnimationFrame(() => requestAnimationFrame(() => setRaised(true)));
      return () => cancelAnimationFrame(frame);
    }
    setRaised(false);
    setDrag(null);
    const timer = window.setTimeout(() => setPresent(false), motionDuration("travel"));
    return () => window.clearTimeout(timer);
  }, [open, initialDetent]);

  // Capture the trigger on open and hand focus back to it on close, the same
  // shape as ReaderExportDialog's openerRef — a cleanup function fires on both
  // unmount and on the next run of this effect, which for a boolean dependency
  // means exactly "when `open` goes back to false".
  useEffect(() => {
    if (!open || !manageFocus) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstElement(sheetRef.current);
    return () => openerRef.current?.focus();
  }, [open, manageFocus]);

  useEffect(() => {
    if (!open || !manageFocus) return;
    // A layer of its own (layer-stack.ts), like OptionMenu: Escape dismisses
    // the sheet and goes no further; Tab stays inside it.
    return pushKeyLayer({
      onEscape: onClose,
      onTab: (event) => trapTabKey(event, sheetRef.current),
    });
  }, [open, onClose, manageFocus]);

  // A detented sheet is a place to work, and the page behind it steps back
  // (`.motion-recede`): by how far the sheet has risen, following the finger
  // while it drags. Pickers (no detents) leave the page where it is.
  const geometry = drag ? sheetDragGeometry(drag, detents) : null;
  const recede = !detents || !present
    ? null
    : {
        progress: !raised ? 0 : sheetRecedeProgress(detent, drag && geometry ? { startHeight: drag.startHeight, visibleHeight: geometry.height - geometry.shift } : undefined),
        dragging: drag !== null,
      };
  const [recedeOwner] = useState(() => ({}));
  const recedeProgress = recede?.progress;
  const recedeDragging = recede?.dragging;
  useLayoutEffect(() => {
    if (recedeProgress === undefined) return;
    setSheetRecede(recedeOwner, { progress: recedeProgress, dragging: recedeDragging ?? false });
  }, [recedeOwner, recedeProgress, recedeDragging]);
  const receding = recede !== null;
  useEffect(() => {
    if (!receding) return;
    return () => setSheetRecede(recedeOwner, null);
  }, [recedeOwner, receding]);

  if (!present && !keepMounted) return null;

  const visible = open || present;

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || (event.pointerType === "mouse" && event.button !== 0)) return;
    const height = sheetRef.current?.getBoundingClientRect().height ?? 0;
    const container = scrimRef.current?.getBoundingClientRect().height ?? window.innerHeight;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks; the drag still works while
      // the finger stays on the handle.
    }
    setDrag({ startY: event.clientY, startHeight: height, container, dy: 0, lastY: event.clientY, lastT: event.timeStamp, velocity: 0 });
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const dt = Math.max(1, event.timeStamp - drag.lastT);
    setDrag({
      ...drag,
      dy: event.clientY - drag.startY,
      lastY: event.clientY,
      lastT: event.timeStamp,
      velocity: (event.clientY - drag.lastY) / dt,
    });
  };
  const handlePointerEnd = () => {
    if (!drag) return;
    const outcome = resolveSheetRelease({
      detents,
      detent,
      startHeight: drag.startHeight,
      dy: drag.dy,
      velocity: drag.velocity,
      containerHeight: drag.container,
    });
    setDrag(null);
    if (outcome === "close") onClose();
    else setDetent(outcome);
  };

  // While dragging, the sheet follows the finger: upward grows it (detented
  // sheets only, up to the tall stop), downward first shrinks a detented sheet
  // to its half stop and past that slides the whole card down.
  const dragHeight = geometry && detents ? geometry.height : undefined;
  const dragShift = geometry?.shift ?? 0;

  const heightClass = detents
    ? detent === "full" ? "h-[calc(100%-var(--spacing-safe-top)-12px)]" : "h-[55%]"
    : "max-h-[85vh]";
  const transitionClass = drag
    ? ""
    : "transition-[translate,height] duration-[var(--motion-travel)] ease-[var(--spring-smooth)] motion-reduce:transition-none";

  const sheet = (
    <div
      ref={scrimRef}
      className={visible
        ? `fixed inset-0 z-(--layer-popover) bg-overlay transition-opacity duration-[var(--motion-travel)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${raised ? "opacity-100" : "opacity-0"}`
        : "hidden"}
      onPointerDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        ref={(node) => {
          sheetRef.current = node;
          sheetRefProp?.(node);
        }}
        // A kept-mounted sheet that is closed is not a dialog: other layers
        // look for `[role="dialog"][aria-modal="true"]` to decide whether
        // something sits above them (ReaderSettings' Escape, for one).
        role={visible ? "dialog" : undefined}
        aria-modal={visible || undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        data-sheet-detent={detents ? detent : undefined}
        // Stops a tap inside the sheet from reading as an outside click to an
        // ancestor popover it happens to be portaled past (e.g. ReaderSettings) —
        // the same defensive stopPropagation OptionMenu uses for the same reason,
        // now on `pointerdown` to match what those ancestors listen for.
        onPointerDown={(event) => event.stopPropagation()}
        style={{
          height: dragHeight,
          translate: `0 ${raised ? `${dragShift}px` : "100%"}`,
        }}
        className={`absolute inset-x-0 bottom-0 flex ${heightClass} flex-col rounded-t-[20px] bg-bg-surface shadow-context ${transitionClass}${
          scroll ? "" : " overflow-hidden pb-[calc(var(--spacing-safe-bottom)+8px)]"
        }`}
      >
        {/* The handle: grabber plus title, a strip tall enough to catch a
            thumb. `touch-none` so the browser hands the vertical drag to us
            instead of scrolling the page behind the sheet. */}
        <div
          data-sheet-handle
          data-haptic={detents ? "select" : undefined}
          className="shrink-0 cursor-grab touch-none select-none pt-2 active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        >
          <div className="mx-auto h-1 w-[38px] rounded-full bg-border" aria-hidden="true" />
          {title ? (
            <h2 id={titleId} className="px-[18px] pb-1 pt-2 text-subhead font-semibold tracking-[-0.2px] text-text-primary">
              {title}
            </h2>
          ) : (
            <div className="h-2" aria-hidden="true" />
          )}
        </div>
        {description && (
          <p id={descriptionId} className="shrink-0 px-[18px] pb-2.5 text-body leading-[1.6] text-text-muted">
            {description}
          </p>
        )}
        <div
          className={
            scroll
              ? "min-h-0 overflow-y-auto overscroll-contain pb-[calc(var(--spacing-safe-bottom)+8px)]"
              : "flex min-h-0 flex-1 flex-col"
          }
        >
          {children}
        </div>
      </div>
    </div>
  );

  if (!inline) return createPortal(sheet, document.body);
  return host ? presencePortal(sheet, host) : sheet;
}

/**
 * The sheet's size under the finger: its height (detented sheets grow and
 * shrink between their stops) and how far it has slid down past the lowest
 * one. A sheet without detents keeps its height, so `height` is where it
 * started.
 */
function sheetDragGeometry(
  drag: { startHeight: number; container: number; dy: number },
  detents: boolean,
): { height: number; shift: number } {
  if (!detents) return { height: drag.startHeight, shift: Math.max(0, drag.dy) };
  const half = drag.container * HALF_FRACTION;
  const target = Math.min(drag.container - FULL_TOP_GAP, drag.startHeight - drag.dy);
  const height = Math.max(Math.min(half, drag.startHeight), target);
  return { height, shift: Math.max(0, height - target) };
}

/** What the tall stop leaves uncovered at the top, on top of the safe area. */
const FULL_TOP_GAP = 12;
