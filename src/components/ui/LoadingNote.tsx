import type { ReactNode } from "react";
import { WAIT_DELAY_MS, useWaitDelay } from "./wait-delay";

/** Kept for callers that name it; the same wait as every other loading sign. */
export const LOADING_NOTE_DELAY_MS = WAIT_DELAY_MS;

/**
 * A page's "still loading" line, shown only once the wait is long enough to
 * notice. Until then it renders nothing, so a quick read goes straight from
 * nothing to the page.
 */
export default function LoadingNote({ children, className = "" }: { children: ReactNode; className?: string }) {
  const visible = useWaitDelay();
  if (!visible) return null;
  return <p className={className}>{children}</p>;
}
