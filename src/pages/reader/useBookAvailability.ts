import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import {
  checkBookAvailable,
  getBook,
  type Book,
  type BookAvailabilityStatus,
} from "../../hooks/useBooks";
import { isCellularConsentError } from "../../hooks/cellular-consent";

/** `cellular_denied`: the file is in iCloud and the reader said not to use cellular for it. */
export type ReaderAvailability = BookAvailabilityStatus | "checking" | "timeout" | "error" | "cellular_denied";

/**
 * Wait for a book that is not on this device yet. Each check also asks iCloud
 * for it, so on cellular the check is refused until D-016's question has an
 * answer (`requestConsent`): "allow" carries on polling — the stored answer
 * now lets the download start — and "deny" stops with a screen that says why.
 */
export function useBookAvailability(
  book: Book | null,
  setBook: Dispatch<SetStateAction<Book | null>>,
  requestConsent: () => Promise<"allow" | "deny">,
) {
  const [availabilityState, setAvailabilityState] = useState<ReaderAvailability | null>(null);
  const [availabilityRetry, setAvailabilityRetry] = useState(0);

  useEffect(() => {
    if (!book || book.available !== false) {
      setAvailabilityState(null);
      return;
    }

    setAvailabilityState("checking");
    let cancelled = false;
    let startTime = Date.now();

    const poll = async () => {
      while (!cancelled) {
        if (Date.now() - startTime >= 60_000) {
          setAvailabilityState("timeout");
          return;
        }
        let result;
        try {
          result = await checkBookAvailable(book.id);
        } catch (error) {
          if (cancelled) return;
          if (!isCellularConsentError(error)) {
            setAvailabilityState("error");
            return;
          }
          const answer = await requestConsent();
          if (cancelled) return;
          if (answer === "deny") {
            setAvailabilityState("cellular_denied");
            return;
          }
          // Time spent on the question is not time spent downloading.
          startTime = Date.now();
          continue;
        }
        if (cancelled) return;
        if (result.available) {
          const updated = await getBook(book.id).catch(() => null);
          if (cancelled) return;
          if (updated?.id === book.id && updated.available === true) {
            setBook((current) => current?.id === book.id ? updated : current);
            setAvailabilityState(null);
          } else {
            setAvailabilityState("error");
          }
          return;
        }
        if (result.status === "missing") {
          setAvailabilityState("missing");
          return;
        }
        if (result.status === "cloud_drive_failed") {
          setAvailabilityState("cloud_drive_failed");
          return;
        }
        if (result.status === "cloud_drive") {
          // A drive download always ends, as ready, missing or failed: no
          // clock of our own (a large book on mobile data takes minutes).
          startTime = Date.now();
          setAvailabilityState("cloud_drive");
        } else {
          setAvailabilityState("icloud_placeholder");
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };

    void poll();
    return () => { cancelled = true; };
  }, [book, availabilityRetry, setBook, requestConsent]);

  const retryAvailability = useCallback(() => {
    setAvailabilityRetry((value) => value + 1);
  }, []);

  return { availabilityState, retryAvailability };
}
