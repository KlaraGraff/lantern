import { useEffect, useRef, type RefObject } from "react";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import { pushKeyLayer } from "./layer-stack";
import { usePresenceState } from "./presence";

/**
 * A modal layer's keyboard contract: focus its first control (or
 * `initialFocus`) when it opens, keep Tab inside it, and answer Esc with
 * `onEscape` — only while it is the topmost layer (`layer-stack.ts`), so Esc
 * in a confirm over settings closes the confirm and nothing else.
 *
 * `onEscape` is read through a ref, so a caller passing an inline arrow —
 * which is every caller — does not re-run the effect on each render. That
 * re-run was the bug: it put focus back on the first button whenever the
 * parent re-rendered, under the reader's hand.
 *
 * A layer on its way out (`<Presence>` closing) has already let go: its Tab
 * trap and Esc handler come off the moment it starts closing, not when the
 * exit animation ends, so the keyboard belongs to whatever is underneath.
 * With `restoreFocus`, focus goes back to whatever had it before the layer
 * opened (the button that opened it) at that same moment.
 */
export function useModalKeys(
  container: RefObject<HTMLElement | null>,
  onEscape: () => void,
  {
    active = true,
    stopTabPropagation = false,
    initialFocus,
    restoreFocus = false,
  }: {
    active?: boolean;
    stopTabPropagation?: boolean;
    initialFocus?: RefObject<HTMLElement | null>;
    restoreFocus?: boolean;
  } = {},
): void {
  const closing = usePresenceState() === "closing";
  const onEscapeRef = useRef(onEscape);
  useEffect(() => {
    onEscapeRef.current = onEscape;
  });

  const live = active && !closing;
  useEffect(() => {
    if (!live) return;
    const element = container.current;
    if (!element) return;
    const opener = typeof document.activeElement === "object" ? document.activeElement as HTMLElement | null : null;
    const first = initialFocus?.current;
    if (first) first.focus();
    else focusFirstElement(element);
    const pop = pushKeyLayer({
      onEscape: () => onEscapeRef.current(),
      onTab: (event) => trapTabKey(event, element, { stopPropagation: stopTabPropagation }),
    });
    return () => {
      pop();
      if (!restoreFocus || !opener || !opener.isConnected) return;
      const now = document.activeElement;
      // Only take focus back if it is still ours to give: inside the layer, or
      // dropped on the body. Somewhere else means the reader already moved on.
      if (!now || now === document.body || element.contains(now)) opener.focus?.();
    };
  }, [live, container, stopTabPropagation, initialFocus, restoreFocus]);
}
