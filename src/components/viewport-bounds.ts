import { platform } from "../services/platform";
import {
  readSafeInsetBottom,
  readSafeInsetLeft,
  readSafeInsetRight,
  readSafeInsetTop,
  readTitlebarInset,
} from "../utils/safe-inset";
import { EDGE_MARGIN, safeBounds, type Box, type Insets, type RectLike } from "./anchored-placement";

/**
 * The space the window's own chrome claims, for floating surfaces.
 *
 * Top is the larger of the phone's status bar / notch and the macOS title-bar
 * strip — never both at once in practice, but taking the max means neither
 * platform needs a branch at the call site. The traffic lights only occupy
 * the left of that strip, but the rest of it is the window's drag region, so
 * a card has no business there either; one number for the whole edge keeps
 * the rule simple enough to hold everywhere.
 */
export function readWindowInsets(): Insets {
  const titlebar = platform.hasTitleBarInset ? readTitlebarInset() : 0;
  return {
    top: Math.max(readSafeInsetTop(), titlebar),
    right: readSafeInsetRight(),
    bottom: readSafeInsetBottom(),
    left: readSafeInsetLeft(),
  };
}

/**
 * Where a floating card may stand right now: the window, less its chrome,
 * less `margin`, optionally narrowed to `within`. See `safeBounds`.
 */
export function readFloatingBounds(within?: RectLike | null, margin = EDGE_MARGIN): Box {
  return safeBounds(
    { width: window.innerWidth, height: window.innerHeight },
    readWindowInsets(),
    within,
    margin,
  );
}
