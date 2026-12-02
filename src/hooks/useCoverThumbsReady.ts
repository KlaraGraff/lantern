import { useEffect, useLayoutEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { COVER_THUMBS_READY_EVENT, type CoverThumbReady } from "../utils/book-cover";

/**
 * Calls `onReady` when the backend has backfilled cover thumbnails (books
 * listed before their thumbnail existed show their title until then). Patch
 * the books already on screen with `withCoverThumbs` — no list refetch.
 */
export function useCoverThumbsReady(onReady: (ready: CoverThumbReady[]) => void): void {
  const handler = useRef(onReady);
  useLayoutEffect(() => {
    handler.current = onReady;
  });
  useEffect(() => {
    const unlisten = listen<CoverThumbReady[]>(COVER_THUMBS_READY_EVENT, (event) => handler.current(event.payload));
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
}
