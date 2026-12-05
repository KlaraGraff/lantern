import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { motionDuration, motionEasing, prefersReducedMotion } from "./motion";

const ToastStackContext = createContext<HTMLElement | null>(null);

/**
 * Where a `<Toast>` lands when it is not on its own: the library window's
 * bottom-right corner (design v2 §5, "同步、更新、提示，统一在右下角").
 *
 * One container rather than one position per toast, because two notices up at
 * once — an import finishing while an update downloads — would otherwise sit
 * on top of each other. Here they stack, newest on top.
 *
 * `enabled` is the caller's to decide. Off, the context is `null` and every
 * toast keeps the top-centre position it always had: a reader window (where
 * the corner belongs to the chat composer) and a phone (where the bottom edge
 * belongs to the home indicator).
 */
export function ToastStackProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [stack, setStack] = useState<HTMLDivElement | null>(null);
  useMakeWay(stack);
  return (
    <ToastStackContext.Provider value={enabled ? stack : null}>
      {children}
      {enabled && (
        <div
          ref={setStack}
          className="pointer-events-none fixed bottom-5 right-5 z-(--layer-toast) flex max-w-[calc(100vw-2.5rem)] flex-col-reverse items-end gap-2"
        />
      )}
    </ToastStackContext.Provider>
  );
}

export function useToastStack(): HTMLElement | null {
  return useContext(ToastStackContext);
}

/**
 * When a toast arrives or leaves, the others glide to their new places instead
 * of jumping there (FLIP: note where each one was, let the layout change,
 * animate `translate` from the old place to the new). `translate` rather than
 * `transform`, so it never meets the toast's own entrance or exit, which run
 * on the surface inside.
 */
function useMakeWay(stack: HTMLElement | null) {
  useEffect(() => {
    if (!stack) return;
    const toasts = () => [...stack.querySelectorAll<HTMLElement>('[role="status"]')];
    let last = new Map(toasts().map((toast) => [toast, toast.getBoundingClientRect().top]));
    const observer = new MutationObserver(() => {
      const next = new Map(toasts().map((toast) => [toast, toast.getBoundingClientRect().top]));
      if (!prefersReducedMotion()) {
        for (const [toast, top] of next) {
          const before = last.get(toast);
          if (before === undefined || before === top) continue;
          toast.animate(
            [{ translate: `0 ${before - top}px` }, { translate: "0 0" }],
            { duration: motionDuration("fast"), easing: motionEasing("spring-smooth") },
          );
        }
      }
      last = next;
    });
    // The toasts are portaled in, each inside its own presence mark, so the
    // list changes a level below the stack's own children.
    observer.observe(stack, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [stack]);
}
