/**
 * The safe-area insets in CSS pixels, for the few places that position
 * something with JavaScript and so cannot reach `--spacing-safe-bottom` /
 * `--spacing-safe-top` from a stylesheet.
 *
 * Measured with a probe element rather than read off `getComputedStyle`: the
 * custom property's value is the literal `env(safe-area-inset-bottom, 0px)`,
 * and engines hand that token stream back unresolved. Giving a real element a
 * height of it and reading the height back makes the engine resolve it, which
 * is the only portable way to get the number.
 *
 * Cached, because the callers run inside layout effects and a probe forces a
 * reflow. The inset only changes when the viewport does — a rotation, a split
 * view, a window resize — so those events drop the cache.
 */
const cached = new Map<string, number>();

if (typeof window !== "undefined") {
  const invalidate = () => cached.clear();
  window.addEventListener("resize", invalidate);
  window.addEventListener("orientationchange", invalidate);
}

/**
 * Drops the cache for a change no window event announces: the Android shell
 * rewriting `--native-safe-*` when a system bar appears or the keyboard
 * rises (`services/android-shell.ts`).
 */
export function invalidateSafeInsets(): void {
  cached.clear();
}

/** `null` before there is a body to hang the probe on — nothing to cache yet. */
function measure(token: string): number | null {
  if (typeof document === "undefined" || !document.body) return null;
  const probe = document.createElement("div");
  // Android's back logic ignores this coming and going (android-shell.ts).
  probe.setAttribute("data-layout-probe", "");
  probe.style.cssText = [
    "position:fixed",
    "left:0",
    "bottom:0",
    "width:0",
    `height:var(${token})`,
    "pointer-events:none",
    "visibility:hidden",
  ].join(";");
  document.body.appendChild(probe);
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  return height;
}

function read(token: string): number {
  const hit = cached.get(token);
  if (hit !== undefined) return hit;
  const value = measure(token);
  if (value === null) return 0;
  cached.set(token, value);
  return value;
}

export function readSafeInsetBottom(): number {
  return read("--spacing-safe-bottom");
}

export function readSafeInsetTop(): number {
  return read("--spacing-safe-top");
}

export function readSafeInsetLeft(): number {
  return read("--spacing-safe-left");
}

export function readSafeInsetRight(): number {
  return read("--spacing-safe-right");
}

/**
 * The macOS title-bar strip (where the traffic lights sit), in CSS pixels at
 * the current app zoom. Measured rather than hardcoded because the strip is
 * defined as `44px / --app-zoom`. Callers decide whether the platform has one.
 */
export function readTitlebarInset(): number {
  return read("--spacing-titlebar");
}
