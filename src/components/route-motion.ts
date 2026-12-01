/**
 * Page push / pop for touch devices: going deeper slides the new page in from
 * the right, going back slides it in from the left, the way every native
 * navigation stack does. One rule for every route, decided from the router's
 * own navigation type — a page never has to know it is being animated.
 *
 * The reader is left out on both sides: opening a book already has its own
 * hand-off animation (`book-transition`), and stacking a second slide on top
 * of it would fight for the same frames.
 */
export type RouteDirection = "push" | "pop";

const isReader = (path: string) => path.startsWith("/reader");

export function routeDirection(
  navigationType: "PUSH" | "POP" | "REPLACE",
  fromPath: string,
  toPath: string,
): RouteDirection | null {
  if (fromPath === toPath || navigationType === "REPLACE") return null;
  if (isReader(fromPath) || isReader(toPath)) return null;
  return navigationType === "POP" ? "pop" : "push";
}

export const ROUTE_MOTION_MS = 320;
/** How far the incoming page travels. A full-width slide hides the page it came
 *  from; a short one keeps it legible under the new one, as UIKit does. */
const TRAVEL = "28%";

export function routeKeyframes(direction: RouteDirection): Keyframe[] {
  const from = direction === "push" ? TRAVEL : `-${TRAVEL}`;
  return [
    { transform: `translateX(${from})`, opacity: 0 },
    { transform: "translateX(0)", opacity: 1 },
  ];
}
