import { useEffect, useState, type RefObject } from "react";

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
