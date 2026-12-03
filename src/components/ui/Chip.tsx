import { Check } from "lucide-react";

interface ChipProps {
  label: string;
  selected: boolean;
  onChange: (selected: boolean) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * One option of a multiple choice (docs/impls/settings-redesign.md S1): tone
 * alone says it is on — the accent tint and a check — and neither state draws
 * a border. A single choice is a `Segmented`, not a row of these.
 */
export default function Chip({ label, selected, onChange, disabled = false, className = "" }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={() => onChange(!selected)}
      className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-caption transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-default disabled:opacity-50 touch:h-9 touch:px-3.5 touch:text-body ${
        selected
          ? "bg-accent-bg font-medium text-accent-text"
          : "bg-bg-input text-text-secondary hover:text-text-primary"
      } ${className}`}
    >
      {selected && <Check size={12} strokeWidth={2.4} className="shrink-0" aria-hidden="true" />}
      {label}
    </button>
  );
}
