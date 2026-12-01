import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import Toast from "./Toast";
import { Presence } from "../presence";

const VISIBLE_MS = 3200;

/**
 * Say that something the reader just asked for did not happen.
 *
 * For actions the reader started — delete, save, load more, export — whose
 * failure would otherwise leave the page looking as if it had worked. The
 * caller keeps whatever lets them try again (the confirm stays open, the draft
 * stays in the editor); this only puts the sentence on screen. Same danger
 * toast `ProfileContent` and `DictionaryContent` show for their own failures.
 */
export function useFailureToast() {
  const [message, setMessage] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFailure = useCallback((next: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setMessage(next);
    timerRef.current = setTimeout(() => setMessage(null), VISIBLE_MS);
  }, []);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const failureToast = (
    <Presence>
      {message ? <Toast icon={<AlertTriangle size={14} className="shrink-0 text-danger-text" />}>{message}</Toast> : null}
    </Presence>
  );

  return { showFailure, failureToast };
}
