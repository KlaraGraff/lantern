import { useEffect, useRef, type RefObject } from "react";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import { usePresenceState } from "./presence";

/**
 * A modal layer's keyboard contract: focus its first control when it opens,
 * keep Tab inside it, and answer Esc with `onEscape`.
 *
 * `onEscape` is read through a ref, so a caller passing an inline arrow —
 * which is every caller — does not re-run the effect on each render. That
 * re-run was the bug: it put focus back on the first button whenever the
 * parent re-rendered, under the reader's hand.
 *
 * A layer on its way out (`<Presence>` closing) has already let go: its Tab
 * trap and Esc handler come off the moment it starts closing, not when the
 * exit animation ends, so the keyboard belongs to whatever is underneath.
 */
export function useModalKeys(
  container: RefObject<HTMLElement | null>,
  onEscape: () => void,
  { active = true, stopTabPropagation = false }: { active?: boolean; stopTabPropagation?: boolean } = {},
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
    focusFirstElement(element);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onEscapeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      trapTabKey(event, element, { stopPropagation: stopTabPropagation });
    };
    // Capture phase, ahead of any ancestor layer listening on `document`.
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [live, container, stopTabPropagation]);
}
