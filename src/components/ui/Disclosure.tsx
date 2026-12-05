import type { ReactNode } from "react";
import { ChevronRight } from "../icons.ts";

/**
 * The summary row of a native `<details>`: a chevron that turns when it opens,
 * never the browser's own triangle. Put `group` on the `<details>`.
 *
 * ```tsx
 * <details className="group">
 *   <DisclosureSummary>{t("indexManager.advanced")}</DisclosureSummary>
 *   …
 * </details>
 * ```
 */
export default function DisclosureSummary({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <summary className={`inline-flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden ${className}`}>
      <ChevronRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
      {children}
    </summary>
  );
}
