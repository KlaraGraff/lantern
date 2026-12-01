import { useEffect, useState, type ReactNode } from "react";

/**
 * How long a read may take before its 「加载中」 note is worth painting. A
 * local read answers well inside this, and a note that shows for a frame or two
 * only to be replaced by the real list — left-aligned where the list is not —
 * reads as a flash, not as information.
 */
export const LOADING_NOTE_DELAY_MS = 400;

/**
 * A page's "still loading" line, shown only once the wait is long enough to
 * notice. Until then it renders nothing, so a quick read goes straight from
 * nothing to the page.
 */
export default function LoadingNote({ children, className = "" }: { children: ReactNode; className?: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), LOADING_NOTE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return <p className={className}>{children}</p>;
}
