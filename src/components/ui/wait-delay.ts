import { useEffect, useState } from "react";

/**
 * How long a wait may run before anything says so. A local read or a quick
 * command answers well inside this, and a spinner, bar or 「加载中」 note that
 * shows for a frame or two only to be replaced reads as a flash, not as
 * information. One value for every loading sign (docs/design/ui.md, «Loading»).
 */
export const WAIT_DELAY_MS = 400;

/**
 * False until `delay` ms after mount, then true. A delay of 0 or less is true
 * from the first render (a server render, too), for a sign that must show at
 * once.
 */
export function useWaitDelay(delay: number = WAIT_DELAY_MS): boolean {
  const [visible, setVisible] = useState(delay <= 0);
  useEffect(() => {
    if (delay <= 0) return;
    const timer = window.setTimeout(() => setVisible(true), delay);
    return () => window.clearTimeout(timer);
  }, [delay]);
  return visible;
}

/** The spinner's three sizes: beside a caption · in body text or a button · a whole area. */
export const SPINNER_PX = { sm: 12, md: 16, lg: 24 } as const;
export type SpinnerSize = keyof typeof SPINNER_PX;

/**
 * Turns, unless the system asks for reduced motion: then it holds still and
 * reads as a static mark (docs/design/motion.md, «Reduced motion»).
 */
export const SPINNER_MOTION = "animate-spin motion-reduce:animate-none";

/** A determinate bar's fill, moved by transform (motion rule 1), from a 0–1 value. */
export function progressFillTransform(value: number): string {
  const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  return `translateX(${((v - 1) * 100).toFixed(2)}%)`;
}
