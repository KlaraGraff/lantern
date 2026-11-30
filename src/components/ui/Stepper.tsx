import { useState } from "react";
import { Minus, Plus } from "lucide-react";
import { acceptedNumberDraft } from "../settings/number-draft";

interface StepperProps {
  value: number;
  /** Every value the reader lands on, typed or stepped. */
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  /** Shown after the number, inside the control ("px", "%", "x"). */
  suffix?: string;
  /** Names the number field and, with −/+, both buttons. */
  label: string;
  /** Typing into the number: focus in and out. A typed value commits on blur (Enter blurs). */
  onFocus?: () => void;
  onBlur?: () => void;
  /** A −/+ press: the value is final at once, so the caller can save it. */
  onStep?: (value: number) => void;
  className?: string;
}

function decimalsOf(step: number): number {
  const text = String(step);
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : text.length - dot - 1;
}

/** `value` moved by one step, kept on the step grid and inside the bounds. */
function steppedValue(value: number, direction: 1 | -1, step: number, min: number, max: number): number {
  const next = Number((value + direction * step).toFixed(decimalsOf(step)));
  return Math.min(max, Math.max(min, next));
}

/**
 * − value + for a bounded number. The value in the middle is still a text
 * field: a tap there types a number directly, and a keystroke that leaves a
 * valid value goes straight to `onChange` while an incomplete one ("2" on the
 * way to "24") stays on screen as a draft and is dropped at blur.
 */
export default function Stepper({
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
  label,
  onFocus,
  onBlur,
  onStep,
  className = "",
}: StepperProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const press = (direction: 1 | -1) => {
    const next = steppedValue(value, direction, step, min, max);
    if (next === value) return;
    onChange(next);
    onStep?.(next);
  };
  const buttonClass =
    "flex h-full w-8 shrink-0 items-center justify-center text-text-secondary transition-colors hover:bg-black/5 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent dark:hover:bg-white/5 touch:w-10";
  return (
    <div
      className={`field-soft flex h-8 shrink-0 items-stretch overflow-hidden rounded-[10px] bg-bg-input touch:h-10 ${className}`}
    >
      <button
        type="button"
        aria-label={`${label} −`}
        data-haptic="light"
        disabled={value <= min}
        onClick={() => press(-1)}
        className={buttonClass}
      >
        <Minus className="size-3.5" />
      </button>
      <label className="flex min-w-[52px] items-center justify-center gap-0.5 border-x border-black/[0.06] px-1 dark:border-white/[0.06]">
        <input
          type="number"
          inputMode="decimal"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={draft ?? value}
          // Sized to what it holds, so the suffix sits right after the digits.
          style={{ width: `${Math.max(1, String(draft ?? value).length) + 0.6}ch` }}
          onChange={(e) => {
            setDraft(e.target.value);
            const next = acceptedNumberDraft(e.target.value, min, max);
            if (next !== null) onChange(next);
          }}
          onFocus={onFocus}
          onBlur={() => {
            setDraft(null);
            onBlur?.();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="min-w-0 bg-transparent text-center text-[13px] font-medium tabular-nums text-text-primary outline-none [appearance:textfield] touch:text-[15px] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        {suffix && <span className="text-[11px] text-text-muted touch:text-[12px]">{suffix}</span>}
      </label>
      <button
        type="button"
        aria-label={`${label} +`}
        data-haptic="light"
        disabled={value >= max}
        onClick={() => press(1)}
        className={buttonClass}
      >
        <Plus className="size-3.5" />
      </button>
    </div>
  );
}
