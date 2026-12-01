import { useLayoutEffect, useRef } from "react";
import { FIT_LABEL_MIN_PX, fitFontSize, floorWidth, measureFit } from "./fit-label";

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
 * Only the label that does not fit shrinks; the rest keep the design size. A
 * slot that flexes (no `min-width: 0`) grows to hold its label at the floor
 * size, so the floor is a guarantee rather than a hope.
 * Re-fits when the slot resizes (app zoom, window width on the phone bar), when
 * the text changes (language switch) and when a font finishes loading.
 *
 * Fit is judged on fractional widths (`measureFit`), never on the rounded
 * `scrollWidth`/`clientWidth`: those call text a fraction of a pixel too wide
 * "fitting" while the ellipsis still cuts it, which is how "Vocabulary" came
 * back as "Vocabula…" on macOS once the rail's labels went to 11px.
 */
export default function FitLabel({ children, maxPx, minPx = FIT_LABEL_MIN_PX, className = "" }: FitLabelProps) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      // The slot may not squeeze the label below what it needs at the floor
      // size: in a row of flexible slots (the phone tab bar on a 320pt screen)
      // the long label's slot takes that much and its neighbours give way,
      // instead of every slot staying equal and the long word getting cut.
      // A fixed-width slot (the rail) is unaffected while the floor fits it.
      el.style.minWidth = "";
      el.style.fontSize = `${minPx}px`;
      el.style.minWidth = `${floorWidth(el)}px`;
      const size = fitFontSize((px) => {
        el.style.fontSize = `${px}px`;
        return measureFit(el);
      }, maxPx, minPx);
      el.style.fontSize = `${size}px`;
    };
    fit();
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", fit);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(el.parentElement ?? el);
    return () => {
      observer?.disconnect();
      fonts?.removeEventListener?.("loadingdone", fit);
    };
  }, [children, maxPx, minPx]);

  return (
    <span ref={ref} data-fit-label="" className={`block max-w-full truncate ${className}`} style={{ fontSize: maxPx }}>
      {children}
    </span>
  );
}
