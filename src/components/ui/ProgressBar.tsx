import { WAIT_DELAY_MS, progressFillTransform, useWaitDelay } from "./wait-delay";

export interface ProgressBarProps {
  /** 0–1. Leave it out (or null) when how far along is not known: a short segment then sweeps back and forth. */
  value?: number | null;
  /** What is in progress, for screen readers (an i18n string). */
  label: string;
  /** How long to wait before it shows; the space is held meanwhile. Default 400 ms. */
  delay?: number;
  /** Width and placement only (`w-full`, `mt-2`, `max-w-[220px]` …). */
  className?: string;
}

/**
 * The one progress bar for work under way (docs/design/ui.md, «Same kind,
 * same look»): 4px, a capsule, amber, because amber is for what is being done
 * and how far it has got. Not for showing a value (reading progress, a
 * review's position, a share of words): those are measures, not waits.
 */
export default function ProgressBar({ value, label, delay = WAIT_DELAY_MS, className = "" }: ProgressBarProps) {
  const visible = useWaitDelay(delay);
  const known = typeof value === "number" && Number.isFinite(value);
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? 100 : undefined}
      aria-valuenow={known ? Math.round(Math.min(1, Math.max(0, value)) * 100) : undefined}
      className={`relative block h-1 overflow-hidden rounded-full bg-progress-track ${visible ? "" : "invisible"} ${className}`}
    >
      {known ? (
        <span
          className="block h-full w-full rounded-full bg-accent transition-transform duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none"
          style={{ transform: progressFillTransform(value) }}
        />
      ) : (
        <span className="motion-progress-sweep block h-full w-2/5 rounded-full bg-accent" />
      )}
    </span>
  );
}
