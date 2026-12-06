import { useCallback, useEffect, useRef } from "react";

/** A top-up that takes longer than this is no longer the one the reader set off to do. */
const RETURN_WINDOW_MS = 30 * 60_000;

/**
 * Run `onReturn` once when the reader comes back to Lantern after leaving it.
 *
 * Call the returned `arm` when a top-up page opens in the browser. The next
 * time Lantern is in front again — its window focused, or the app back from
 * the background on a phone — `onReturn` runs, once. Focus moving into the
 * book's own frame is not leaving: only losing the whole window counts.
 */
export function useRetryOnReturn(onReturn: (() => void) | undefined): () => void {
  const onReturnRef = useRef(onReturn);
  useEffect(() => {
    onReturnRef.current = onReturn;
  }, [onReturn]);
  const armedRef = useRef<{ at: number; left: boolean } | null>(null);

  useEffect(() => {
    let leaveCheck: number | undefined;
    const markLeft = () => {
      if (armedRef.current) armedRef.current.left = true;
    };
    const leave = () => {
      // `blur` also fires when focus moves into an iframe; the document still
      // has focus then. Ask once the focus has settled.
      window.clearTimeout(leaveCheck);
      leaveCheck = window.setTimeout(() => {
        if (!document.hasFocus()) markLeft();
      }, 0);
    };
    const back = () => {
      const armed = armedRef.current;
      if (!armed?.left) return;
      armedRef.current = null;
      if (Date.now() - armed.at > RETURN_WINDOW_MS) return;
      onReturnRef.current?.();
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") markLeft();
      else back();
    };
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearTimeout(leaveCheck);
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", visibility);
      armedRef.current = null;
    };
  }, []);

  return useCallback(() => {
    if (onReturnRef.current) armedRef.current = { at: Date.now(), left: false };
  }, []);
}
