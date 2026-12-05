/**
 * Whether a press on a dialog's dimmed backdrop closes it (docs/design/ui.md,
 * «Dialogs»). Apart from the component so it can be tested on its own.
 *
 * - Only a press on the backdrop itself, not one that started inside the panel.
 * - Not while the form holds unsaved changes: a stray click must not throw
 *   away what the reader typed. Escape and 取消 still close.
 * - Not while work runs that cannot be abandoned.
 */
export function backdropCloses({
  onBackdrop,
  dirty,
  dismissible,
}: {
  onBackdrop: boolean;
  dirty: boolean;
  dismissible: boolean;
}): boolean {
  return onBackdrop && dismissible && !dirty;
}
