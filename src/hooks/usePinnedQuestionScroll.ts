import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { planPinnedLayout } from "./pinnedQuestionLayout";

/**
 * Scroll behaviour for a streaming chat transcript.
 *
 * Following the bottom means every streamed token drags the text the reader is
 * looking at upwards. Instead this pins the newest question to the top of the
 * view once — on send, and when a chat is opened — and reserves a screenful
 * below it for the answer to grow into. The reservation shrinks by exactly what
 * the answer gains, so the scrollable height stays put and nothing moves while
 * the answer streams; past a screenful the answer simply continues below the
 * fold, where the reader reaches it in their own time.
 *
 * Wire the returned refs to: the scroll container, the message list (the spacer
 * must sit outside it, or the reservation feeds on itself), the element holding
 * the message at `lastQuestionIndex`, and a trailing spacer element.
 */
export function usePinnedQuestionScroll(
  chatId: string | null | undefined,
  messages: readonly { role: string }[],
) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const questionAnchorRef = useRef<HTMLDivElement>(null);
  const tailSpacerRef = useRef<HTMLDivElement>(null);
  const pinQuestionRef = useRef(true);

  const lastQuestionIndex = messages.reduce(
    (found, message, index) => (message.role === "user" ? index : found),
    -1,
  );

  /** Call when sending: the question being asked becomes the pinned one. */
  const pinLatestQuestion = useCallback(() => {
    pinQuestionRef.current = true;
  }, []);

  // Opening a chat starts the reader at its newest question.
  useEffect(() => {
    pinQuestionRef.current = true;
  }, [chatId]);

  const apply = useCallback(() => {
    const scroller = scrollerRef.current;
    const list = listRef.current;
    const spacer = tailSpacerRef.current;
    const anchor = questionAnchorRef.current;
    if (!scroller || !list || !spacer) return;
    // A panel kept mounted but hidden has no layout; planPinnedLayout then
    // returns null and the pin stays armed until the observer below fires.
    const anchorTop = anchor?.getBoundingClientRect().top;
    const plan = planPinnedLayout({
      viewportHeight: scroller.clientHeight,
      questionToListEnd: anchorTop === undefined ? undefined : list.getBoundingClientRect().bottom - anchorTop,
      questionOffset: anchorTop === undefined ? undefined : anchorTop - scroller.getBoundingClientRect().top,
      pinArmed: pinQuestionRef.current,
    });
    if (!plan) return;
    spacer.style.height = `${plan.reserve}px`;
    pinQuestionRef.current = plan.pinArmed;
    if (plan.scrollBy !== null) scroller.scrollTop += plan.scrollBy;
  }, []);

  useLayoutEffect(apply, [apply, messages, chatId]);

  // Messages can load while the panel is still hidden (a cold start restores
  // the chat before it is first opened); pin once it gets a size.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinQuestionRef.current) apply();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [apply]);

  return { scrollerRef, listRef, questionAnchorRef, tailSpacerRef, lastQuestionIndex, pinLatestQuestion };
}
