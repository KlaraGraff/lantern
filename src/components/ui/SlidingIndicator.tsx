import { useLayoutEffect, useRef } from "react";
import { motionDuration, prefersReducedMotion } from "../motion";

interface SlidingIndicatorProps {
  /** Finds the selected item inside the container, e.g. `[aria-current="page"]`. */
  activeSelector: string;
  /** Changes when the selection does; a change slides, anything else jumps. */
  watch: unknown;
  /** The look of the selection: background, shadow, radius. */
  className?: string;
}

/** `--motion-fast` × 1.15, a little longer than a menu so the travel reads. */
const slideMs = () => Math.round(motionDuration("fast") * 1.15);

/**
 * The selection background of a nav, tab strip or segmented control, drawn
 * once and moved from item to item rather than repainted on each.
 *
 * It measures the selected item's offset box and moves there with `transform`
 * (plus `width`/`height`, since neighbours rarely share a size) on the bouncy
 * spring. The first placement, a resize, and reduced motion place it without
 * a transition. A resize that lands mid-slide (a label re-measured by
 * `FitLabel`, the weight change of the newly selected item) retargets the
 * running slide instead of cutting it short. Clicking again mid-slide simply
 * starts from wherever it is.
 *
 * Render it as the first child of the positioned (`relative`) element the
 * items sit in; that element is where it looks for the selected item. The
 * items must be painted above it: give them `position: relative` (the
 * indicator is positioned and comes first, so any positioned sibling after it
 * draws on top).
 */
export default function SlidingIndicator({ activeSelector, watch, className = "" }: SlidingIndicatorProps) {
  const ref = useRef<HTMLDivElement>(null);
  const placed = useRef(false);
  const slidingUntil = useRef(0);

  useLayoutEffect(() => {
    // The parent rather than a ref handed in: a child's layout effect runs
    // before the parent's own ref is attached, so a ref would still be null on
    // the first commit.
    const indicator = ref.current;
    const container = indicator?.parentElement;
    if (!container || !indicator) return;

    const place = (animate: boolean) => {
      const target = container.querySelector<HTMLElement>(activeSelector);
      if (!target) {
        indicator.style.opacity = "0";
        placed.current = false;
        return;
      }
      const slide = animate && placed.current && !prefersReducedMotion();
      const ms = slideMs();
      indicator.style.transition = slide
        ? `transform ${ms}ms var(--spring-bouncy), width ${ms}ms var(--spring-bouncy), height ${ms}ms var(--spring-bouncy)`
        : "none";
      indicator.style.transform = `translate(${target.offsetLeft}px, ${target.offsetTop}px)`;
      indicator.style.width = `${target.offsetWidth}px`;
      indicator.style.height = `${target.offsetHeight}px`;
      indicator.style.opacity = "1";
      placed.current = true;
    };

    slidingUntil.current = performance.now() + slideMs();
    place(true);

    const observer = new ResizeObserver(() => place(performance.now() < slidingUntil.current));
    observer.observe(container);
    for (const child of container.children) if (child !== indicator) observer.observe(child);
    return () => observer.disconnect();
  }, [activeSelector, watch]);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      className={`pointer-events-none absolute left-0 top-0 opacity-0 ${className}`}
    />
  );
}
