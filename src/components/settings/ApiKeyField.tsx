import { forwardRef, useState } from "react";
import { Eye, EyeOff } from "../icons.ts";
import { useTranslation } from "react-i18next";
import { useKeyCommit } from "../../hooks/useKeyCommit";

interface ApiKeyFieldProps {
  value: string;
  onChange: (value: string) => void;
  /**
   * Save the key the moment it is in: when it is pasted into the field, when
   * the field is left, on Enter. Gets the cleaned key, once per value; a
   * rejected promise lets the same value be tried again. Without it the
   * field only cleans what it holds when it is left.
   */
  onCommit?: (value: string) => unknown;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * The one field in settings that is typed by pasting, and the one whose
 * contents cannot be checked by reading them back.
 *
 * **Why it is not `Input` with `type="password"`.** Pasting a key on a phone
 * goes wrong often — a character short, a trailing space, the clipboard holding
 * the thing before the key — and every one of those failures surfaces minutes
 * later as `401 invalid api key`, with nothing on screen to compare against.
 * The eye is what turns that into something the reader can see. It appears
 * under `touch:` only: a mouse-driven window keeps the plain masked field it
 * has today, because whether desktop should reveal keys in a room with other
 * people in it is a separate question from whether a thumb can paste.
 *
 * Revealing lasts for this editing session and no longer. The state lives in
 * the component, so leaving the page — or collapsing the card — re-masks by
 * unmounting, with nothing to remember to reset.
 *
 * 48px tall and 16px under touch: anything under 16px makes iOS zoom the page
 * in on focus and never zoom back out. `src/index.css` already floors every
 * field at 16px for that reason; this one says it locally too, because a field
 * that silently depends on a global rule is one refactor from breaking.
 *
 * **Saved when pasted.** A key is pasted, not typed, and a reader who pasted
 * one has said what they wanted: with `onCommit` the paste is the save, and
 * leaving the field or pressing Enter saves what was typed, after what came
 * along with the key is dropped (`useKeyCommit`). The model page and
 * onboarding use this same field.
 */
const ApiKeyField = forwardRef<HTMLInputElement, ApiKeyFieldProps>(
  ({ value, onChange, onCommit, placeholder, disabled, className = "", ariaLabel }, ref) => {
    const { t } = useTranslation();
    const [revealed, setRevealed] = useState(false);
    const commitHandlers = useKeyCommit(onChange, onCommit);

    return (
      <div className={`relative ${className}`}>
        <input
          ref={ref}
          type={revealed ? "text" : "password"}
          value={value}
          disabled={disabled}
          aria-label={ariaLabel}
          onChange={(event) => onChange(event.target.value)}
          {...commitHandlers}
          placeholder={placeholder}
          autoComplete="new-password"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          className="field-soft h-9 w-full rounded-lg bg-bg-surface px-3 font-mono text-callout tracking-[-0.15px] text-text-primary outline-none placeholder:font-sans placeholder:text-text-placeholder touch:h-12 touch:pr-12 touch:text-subhead"
        />
        <button
          type="button"
          // Showing what was typed is not leaving the field: focus stays in
          // it, so a half-typed key is not saved on the way.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setRevealed((shown) => !shown)}
          aria-pressed={revealed}
          title={revealed ? t("settings.ai.hideKey") : t("settings.ai.showKey")}
          aria-label={revealed ? t("settings.ai.hideKey") : t("settings.ai.showKey")}
          className={`absolute right-0 top-0 hidden h-full w-11 items-center justify-center rounded-r-lg touch:flex ${
            revealed ? "text-accent-text" : "text-text-muted"
          }`}
        >
          {revealed ? <Eye size={16} /> : <EyeOff size={16} />}
        </button>
      </div>
    );
  },
);

ApiKeyField.displayName = "ApiKeyField";

export default ApiKeyField;
