import { useLayoutEffect, useRef } from "react";
import { FIT_LABEL_MIN_PX, fitFontSize } from "./fit-label";

interface FitLabelProps {
  children: string;
  /** The design size, in px. The label only ever shrinks from here. */
  maxPx: number;
  minPx?: number;
  className?: string;
}

/**
 * A one-line label inside a fixed-width slot that shrinks its own font until it
 * shows in full, instead of ellipsizing. For the navigation rail and the phone
 * tab bar, whose slots are fixed and whose words come from every locale — a
 * per-word fix ("call it Words in English") breaks again with the next
 * language or rename, a rule does not.
 *
 * Only the label that does not fit shrinks; the rest keep the design size.
 * Re-fits when the slot resizes (app zoom, window width on the phone bar) and
 * when the text changes (language switch).
 */
export default function FitLabel({ children, maxPx, minPx = FIT_LABEL_MIN_PX, className = "" }: FitLabelProps) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      const size = fitFontSize((px) => {
        el.style.fontSize = `${px}px`;
        return el.scrollWidth <= el.clientWidth;
      }, maxPx, minPx);
      el.style.fontSize = `${size}px`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el.parentElement ?? el);
    return () => observer.disconnect();
  }, [children, maxPx, minPx]);

  return (
    <span ref={ref} className={`block max-w-full truncate ${className}`} style={{ fontSize: maxPx }}>
      {children}
    </span>
  );
}
