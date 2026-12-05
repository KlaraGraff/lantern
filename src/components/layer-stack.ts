/**
 * Which open layer the keyboard belongs to.
 *
 * Dialogs, menus and sheets stack: a confirm opens over settings, a dropdown
 * opens inside a dialog. Each used to listen for Escape on `document` by
 * itself, and listeners on the same node run in the order they were added, so
 * the layer underneath (added first) answered first: Escape in a dropdown
 * closed the dialog it sat in, and some dialogs over settings never saw the
 * key at all.
 *
 * Now every such layer pushes itself here when it opens and comes off when it
 * closes. One capture listener hands each key to the layer on top, and only
 * to it: Escape always closes the topmost layer and goes no further.
 *
 * Plain module, no React, so the order can be tested on its own.
 */

export interface KeyLayer {
  /** Escape pressed while this layer is on top. The key is already swallowed. */
  onEscape(): void;
  /** Tab pressed while this layer is on top (keep focus inside). */
  onTab?(event: KeyboardEvent): void;
}

const layers: KeyLayer[] = [];

function handleKeyDown(event: KeyboardEvent) {
  // Escape that ends an IME composition belongs to the input method.
  if (event.isComposing) return;
  const top = layers[layers.length - 1];
  if (!top) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    top.onEscape();
    return;
  }
  if (event.key === "Tab") top.onTab?.(event);
}

/** Put `layer` on top of the stack. Returns the call that takes it off again. */
export function pushKeyLayer(layer: KeyLayer): () => void {
  layers.push(layer);
  // Capture phase, ahead of every surface that still listens on `document`
  // itself (the settings modal, the reader): the top layer answers first.
  if (layers.length === 1) document.addEventListener("keydown", handleKeyDown, true);
  return () => {
    const index = layers.lastIndexOf(layer);
    if (index === -1) return;
    layers.splice(index, 1);
    if (layers.length === 0) document.removeEventListener("keydown", handleKeyDown, true);
  };
}

/** How many layers are open (for tests and for a layer that wants to know it is not alone). */
export function keyLayerDepth(): number {
  return layers.length;
}
