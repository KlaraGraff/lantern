import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";

/**
 * The end of a list that grows as it is scrolled: calls `loadMore` when it
 * comes within 200px of view. The observer is rebuilt whenever `loadMore`
 * changes identity, and a fresh observer reports at once if the sentinel is
 * still in view — so a caller whose `loadMore` changes after each step keeps
 * filling a tall window without waiting for another scroll.
 */
export default function LoadMoreSentinel({ loadMore, loadingMore }: { loadMore?: () => void; loadingMore?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !loadMore) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) loadMore(); },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore]);

  return (
    <div ref={ref} className="flex justify-center py-4">
      {loadingMore && <Loader2 size={20} className="text-text-muted animate-spin" />}
    </div>
  );
}
