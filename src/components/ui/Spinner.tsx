import type { ReactNode } from "react";
import { Loader2 } from "../icons";
import { SPINNER_MOTION, SPINNER_PX, WAIT_DELAY_MS, useWaitDelay, type SpinnerSize } from "./wait-delay";

export interface SpinnerProps {
  /** sm 12 beside a caption · md 16 in body text or a button · lg 24 for a whole area. */
  size?: SpinnerSize;
  /** What is being waited for, for screen readers (an i18n string). Without it the spinner is decoration. */
  label?: string;
  /** How long to wait before it shows. Default 400 ms, so a quick answer never flashes it. */
  delay?: number;
  /**
   * What stands in its place until it shows: a button's own icon, so the
   * button neither blinks nor changes width when its work finishes quickly.
   * Without one, an invisible box the spinner's size holds the space.
   */
  fallback?: ReactNode;
  /** Colour and placement only (`text-text-muted`, `ml-auto` …). */
  className?: string;
}

/**
 * The one loading spinner (docs/design/ui.md, «Same kind, same look»). One
 * shape, three sizes, and only after the wait is long enough to notice.
 * Under reduced motion it holds still.
 */
export default function Spinner({ size = "md", label, delay = WAIT_DELAY_MS, fallback, className = "" }: SpinnerProps) {
  const visible = useWaitDelay(delay);
  const px = SPINNER_PX[size];
  if (!visible) {
    if (fallback !== undefined) return <>{fallback}</>;
    return <span aria-hidden="true" className={`inline-block shrink-0 ${className}`} style={{ width: px, height: px }} />;
  }
  return (
    <Loader2
      size={px}
      className={`shrink-0 ${SPINNER_MOTION} ${className}`}
      {...(label ? { role: "status", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
