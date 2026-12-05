// The page behind a work sheet steps back while the sheet is up.
//
// A detented `BottomSheet` (the reader's discussion, contents, search and
// layout sheets on a phone) reports how far it has risen, 0 to 1; the element
// marked `.motion-recede` scales down a little and rounds its corners by that
// much (index.css, Motion). The value lives on the document root as
// `--sheet-recede`, so the sheet never needs a reference to the page and the
// page never needs to know which sheet is up.
//
// The receding element must not contain the sheet: a transform on an ancestor
// would scale the sheet with it and pin its `position: fixed` to the scaled
// box. Inline sheets therefore render into a host beside the receding element
// (`SheetHostContext`) instead of where they are declared.

import { createContext } from "react";

interface RecedeState {
  /** How far the sheet has risen: 0 closed, 1 at its tall stop. */
  progress: number;
  /** A finger is on the grabber: follow it frame by frame, no transition. */
  dragging: boolean;
}

const sheets = new Map<object, RecedeState>();

function apply() {
  const root = document.documentElement;
  if (sheets.size === 0) {
    root.removeAttribute("data-sheet-receding");
    root.removeAttribute("data-sheet-dragging");
    root.style.removeProperty("--sheet-recede");
    return;
  }
  let progress = 0;
  let dragging = false;
  for (const state of sheets.values()) {
    progress = Math.max(progress, state.progress);
    dragging ||= state.dragging;
  }
  root.setAttribute("data-sheet-receding", "");
  root.toggleAttribute("data-sheet-dragging", dragging);
  root.style.setProperty("--sheet-recede", progress.toFixed(4));
}

/**
 * Report one sheet's state, or `null` once it has left the screen. Several
 * sheets may be up at once; the page follows the one risen furthest.
 */
export function setSheetRecede(owner: object, state: RecedeState | null): void {
  if (typeof document === "undefined") return;
  if (state) sheets.set(owner, state);
  else sheets.delete(owner);
  apply();
}

/**
 * Where an `inline` sheet renders when a screen provides one: a box inside the
 * screen's colour scope (so the sheet wears the reader theme) but outside the
 * element that recedes. Without a provider an inline sheet renders in place.
 */
export const SheetHostContext = createContext<HTMLElement | null>(null);
