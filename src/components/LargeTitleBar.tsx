import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { findLargeTitle, isTitleCollapsed } from "./large-title";

/**
 * The compact bar half of large-title collapse (see `large-title.ts`). Touch
 * only: a desktop window has no large-title convention and its header stays put.
 */
export default function LargeTitleBar() {
  const coarse = useCoarsePointer();
  const { pathname } = useLocation();
  const [title, setTitle] = useState<string | null>(null);

  useEffect(() => {
    setTitle(null);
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
    return () => { mutations.disconnect(); observer?.disconnect(); };
  }, [coarse, pathname]);

  if (!coarse) return null;
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none fixed inset-x-0 top-0 z-40 flex h-[calc(var(--spacing-safe-top)+44px)] items-end justify-center glass-bar px-16 pb-2.5 transition-[opacity,transform] duration-200 ease-out ${
        title ? "translate-y-0 opacity-100" : "-translate-y-1 opacity-0"
      }`}
    >
      <span className="truncate text-subhead font-semibold text-text-primary">{title}</span>
    </div>
  );
}
