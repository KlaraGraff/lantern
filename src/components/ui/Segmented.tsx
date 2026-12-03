import type { ReactNode } from "react";
import SlidingIndicator from "./SlidingIndicator";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  /** Shown after the label in a muted tone, e.g. how many items the view holds. */
  count?: number;
}

interface SegmentedProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Names the group for screen readers, when the options alone do not. */
  label?: string;
  /** Icon-only options: the label becomes the button's accessible name and tooltip. */
  iconOnly?: boolean;
  /** Spread across the full width, options sharing it evenly (a stacked settings row). */
  fill?: boolean;
  className?: string;
}

/**
 * The capsule switch (`.segmented` in index.css): one track, the chosen
 * option a raised chip that slides from option to option (`SlidingIndicator`). The one control for picking between two to four views
 * of the same content — list/grid, words/history, a stats view — and, in
 * settings, for any single choice of two to five short options and for a
 * page's tabs. Selection is tone only: never a border or ring.
 */
export default function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  iconOnly = false,
  fill = false,
  className = "",
}: SegmentedProps<T>) {
  return (
    <div role="group" aria-label={label} className={`segmented ${fill ? "segmented-fill" : ""} ${className}`}>
      <SlidingIndicator activeSelector='[aria-pressed="true"]' watch={value} className="segmented-indicator" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          aria-label={iconOnly ? option.label : undefined}
          title={iconOnly ? option.label : undefined}
          onClick={() => onChange(option.value)}
          className={iconOnly ? "!px-2" : undefined}
        >
          {option.icon}
          {!iconOnly && <span>{option.label}</span>}
          {option.count !== undefined && (
            <span className="tabular-nums text-text-muted">{option.count}</span>
          )}
        </button>
      ))}
    </div>
  );
}
