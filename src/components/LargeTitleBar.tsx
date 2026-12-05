import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { findLargeTitle, isTitleCollapsed } from "./large-title";

/**
 * The compact bar half of large-title collapse (see `large-title.ts`). Touch
 * only: a desktop window has no large-title convention and its header stays put.
 *
 * No bar of its own: an edge fade (`.edge-fade-top`, page colour + a blur on
 * its upper half, ~118px with the status bar) that rises as soon as the page
 * holding the large title scrolls, so text never runs hard into the status
 * bar; the compact title joins it once the heading has gone off the top.
 */
export default function LargeTitleBar() {
  const coarse = useCoarsePointer();
  const { pathname } = useLocation();
  const [title, setTitle] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    setTitle(null);
    setScrolled(false);
    if (!coarse || typeof IntersectionObserver === "undefined") return;
    let target: Element | null = null;
    let observer: IntersectionObserver | null = null;

    const attach = () => {
      const next = findLargeTitle(document);
      if (next === target) return;
      observer?.disconnect();
      target = next;
      if (!next) { setTitle(null); return; }
      observer = new IntersectionObserver(([entry]) => {
        if (!entry) return;
        const rect = entry.boundingClientRect;
        setTitle(isTitleCollapsed({ isIntersecting: entry.isIntersecting, top: rect.top, bottom: rect.bottom })
          ? (next.textContent ?? "").trim() || null
          : null);
      });
      observer.observe(next);
    };

    attach();
    // Pages mount their heading late (data loads, tabs swap it), so keep looking.
    const mutations = new MutationObserver(attach);
    // Attributes too: switching back to a workspace already visited only
    // flips its container's display (React <Activity>), no node is added.
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "hidden"] });
    // Any scroller can move, but only the one carrying the large title runs
    // under the status bar; a page whose title sits in a fixed header (notes,
    // discussions) scrolls a list below it and must not get the fade.
    const onScroll = (event: Event) => {
      const scroller = event.target;
      if (!(scroller instanceof Element) || !target || !scroller.contains(target)) return;
      setScrolled(scroller.scrollTop > 0);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      mutations.disconnect();
      observer?.disconnect();
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [coarse, pathname]);

  if (!coarse) return null;
  const shown = scrolled || title !== null;
  return (
    <div
      aria-hidden="true"
      className={`edge-fade-top fixed inset-x-0 top-0 z-40 flex h-[calc(var(--spacing-safe-top)+71px)] items-start justify-center px-16 pt-[calc(var(--spacing-safe-top)+10px)] transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-in-out-soft)] [--edge-fade-solid:calc(var(--spacing-safe-top)+22px)] ${
        shown ? "opacity-100" : "opacity-0"
      }`}
    >
      <span
        className={`truncate text-subhead font-semibold text-text-primary transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-in-out-soft)] ${
          title ? "translate-y-0 opacity-100" : "-translate-y-1 opacity-0"
        }`}
      >
        {title}
      </span>
    </div>
  );
}
