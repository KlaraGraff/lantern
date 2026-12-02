import { createContext, useContext, useEffect, useState } from "react";
import type { MarkData, MarkStore } from "./mark-store";

/**
 * The reader's mark store, for the panels beside the book (notes, chapters,
 * search, vocabulary). Inside an open reader the store is the one source of
 * the book's highlights and vocabulary: a panel follows it and never lists
 * them itself. `store` is null for the moment before the reader creates it;
 * no provider (or `null`) means no reader store, and a panel reads for itself.
 */
export interface ReaderMarkSource {
  bookId: string;
  store: MarkStore | null;
}

export const ReaderMarkStoreContext = createContext<ReaderMarkSource | null>(null);

/**
 * The reader's lists for `bookId`, kept current. `followed` is false when no
 * reader store covers that book; the caller then reads for itself.
 */
export function useReaderMarkData(bookId: string): { followed: boolean; store: MarkStore | null; data: MarkData | null } {
  const source = useContext(ReaderMarkStoreContext);
  const followed = source !== null && source.bookId === bookId;
  const store = followed ? source.store : null;
  const [data, setData] = useState<MarkData | null>(() => store?.data ?? null);
  useEffect(() => {
    if (!store) {
      setData(null);
      return;
    }
    setData(store.data);
    return store.subscribe(setData);
  }, [store]);
  return { followed, store, data: store ? data ?? store.data : null };
}
