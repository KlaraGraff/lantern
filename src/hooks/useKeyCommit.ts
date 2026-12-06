import { useRef, type ClipboardEvent, type FocusEvent, type KeyboardEvent } from "react";
import { cleanApiKey } from "../utils/cleanInput";

/**
 * A key field that saves itself: the paste is the save, and leaving the field
 * or pressing Enter saves what was typed. Spread the handlers on any
 * `<input>`; `ApiKeyField` does, and so do the read-aloud and search-model key
 * fields.
 *
 * What came along with the key (spaces, line breaks, zero-width characters,
 * `Bearer `, quotes) is dropped first, and the field shows the cleaned key.
 * `onCommit` gets each cleaned value once; a rejected promise lets the same
 * value be tried again. A paste into the middle of a half-typed key lands
 * where it was put and is saved on leaving. Without `onCommit` the field only
 * cleans what it holds when it is left.
 */
export function useKeyCommit(
  onChange: (value: string) => void,
  onCommit?: (value: string) => unknown,
) {
  // The value last handed to `onCommit`, so leaving the field right after a
  // paste does not save the same key twice.
  const committedRef = useRef<string | null>(null);

  const commit = (raw: string) => {
    const cleaned = cleanApiKey(raw);
    if (cleaned !== raw) onChange(cleaned);
    if (!onCommit || !cleaned || cleaned === committedRef.current) return;
    committedRef.current = cleaned;
    Promise.resolve()
      .then(() => onCommit(cleaned))
      .catch(() => {
        if (committedRef.current === cleaned) committedRef.current = null;
      });
  };

  return {
    onPaste: (event: ClipboardEvent<HTMLInputElement>) => {
      if (!onCommit) return;
      const input = event.currentTarget;
      const replacesAll = (input.selectionStart ?? 0) === 0 && (input.selectionEnd ?? 0) === input.value.length;
      const text = event.clipboardData.getData("text");
      if (!replacesAll || !text) return;
      event.preventDefault();
      const cleaned = cleanApiKey(text);
      onChange(cleaned);
      commit(cleaned);
    },
    onBlur: (event: FocusEvent<HTMLInputElement>) => commit(event.currentTarget.value),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      commit(event.currentTarget.value);
    },
  };
}
