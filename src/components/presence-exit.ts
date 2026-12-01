/**
 * Waiting for a closing layer's exit animations, apart from React so it can be
 * tested on its own.
 *
 * The exits are whatever finite animations are running in the layer's subtree
 * once the `closing` mark is in place. Infinite ones (a spinner) are skipped:
 * they would never finish. Nothing found means nothing to wait for, which is
 * also the answer on an engine without `getAnimations` — the layer goes at once,
 * exactly as it did before exits existed.
 */

interface AnimationLike {
  finished: Promise<unknown>;
  effect: { getComputedTiming(): { endTime?: number | CSSNumberish } } | null;
}

interface AnimatedNode {
  getAnimations?: (options?: { subtree?: boolean }) => AnimationLike[];
}

function isFinite(animation: AnimationLike): boolean {
  const end = animation.effect?.getComputedTiming().endTime;
  return typeof end === "number" && Number.isFinite(end);
}

/** Collect the finite animations under `nodes`. */
export function exitAnimations(nodes: readonly AnimatedNode[]): AnimationLike[] {
  return nodes.flatMap((node) =>
    typeof node.getAnimations === "function" ? node.getAnimations({ subtree: true }).filter(isFinite) : [],
  );
}

/**
 * Call `done` once every exit animation under `nodes` has finished (or been
 * cancelled), or after `fallbackMs`, whichever is first — or right away when
 * there is nothing to wait for or the system asks for reduced motion. Returns a cancel: the layer reopened.
 */
export function waitForExit(
  nodes: readonly AnimatedNode[],
  { fallbackMs, reducedMotion }: { fallbackMs: number; reducedMotion: boolean },
  done: () => void,
): () => void {
  // Reduced motion has no exits to wait for: the layer goes the frame it closes.
  const animations = reducedMotion ? [] : exitAnimations(nodes);
  if (animations.length === 0) {
    done();
    return () => {};
  }
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done();
  };
  const timer = setTimeout(finish, fallbackMs);
  // A cancelled animation rejects `finished`; that is an end too.
  Promise.all(animations.map((animation) => animation.finished.catch(() => undefined))).then(finish);
  return () => {
    settled = true;
    clearTimeout(timer);
  };
}
