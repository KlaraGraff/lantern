import { useId, useRef, type FormEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { X } from "../icons.ts";
import { Presence, presencePortal } from "../presence";
import { useModalKeys } from "../use-modal-keys";
import Button from "./Button";
import { backdropCloses } from "./dialog-backdrop";

/**
 * Every dialog: one shell, three widths (docs/design/ui.md, «Dialogs»).
 *
 * - `sm` 400: a confirmation, a delete. `md` 520: a form, a choice.
 *   `lg` 760: a tool or an explanation; only `lg` has a × in the corner.
 * - Title top left, no icon. A dangerous action says so with a red primary
 *   button (`<Button variant="danger">`), not with a picture.
 * - Buttons bottom right, cancel first, the one primary last.
 * - Escape closes the topmost layer only (`layer-stack.ts`). A click on the
 *   dimmed backdrop closes too, unless `dirty` says the reader has typed
 *   something they would lose. `dismissible={false}` (work in progress that
 *   cannot be stopped) ignores both.
 * - Focus moves in when it opens and back to the opener when it closes.
 * - It leaves with the dialog exit; for that the caller mounts it inside
 *   `<Presence>` (`<Presence>{open && <XDialog/>}</Presence>`), or passes
 *   `open` and keeps it mounted.
 */

export type DialogSize = "sm" | "md" | "lg";

const WIDTH: Record<DialogSize, string> = {
  sm: "w-[min(400px,calc(100vw-32px))]",
  md: "w-[min(520px,calc(100vw-32px))]",
  lg: "w-[min(760px,calc(100vw-32px))]",
};

const PHONE_FULL_SCREEN =
  "max-md:h-full max-md:max-h-none max-md:w-full max-md:rounded-none max-md:pt-[calc(var(--spacing-safe-top)+1.25rem)] max-md:pb-[calc(var(--spacing-safe-bottom)+1.25rem)]";

export interface DialogProps {
  /** Leave out when the caller mounts the dialog only while open, inside `<Presence>`. */
  open?: boolean;
  onClose: () => void;
  size: DialogSize;
  title: ReactNode;
  /** One or two lines under the title, read out with it. */
  description?: ReactNode;
  children?: ReactNode;
  /** The button row, bottom right: cancel first, the primary last. */
  footer?: ReactNode;
  /** Something on the left of the button row (a short note). */
  footerStart?: ReactNode;
  /** The form has unsaved changes: a backdrop click does not close it. */
  dirty?: boolean;
  /** False while work runs that cannot be abandoned: Escape and the backdrop do nothing. */
  dismissible?: boolean;
  /** Where focus lands when it opens; the first control otherwise. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Wrap body and buttons in a form; a submit button in `footer` submits it. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  /** `alertdialog` for a dialog that reports progress or demands an answer. */
  role?: "dialog" | "alertdialog";
  /** `system` for the few that must cover everything (MCP approval). */
  layer?: "dialog" | "system";
  /** Extra classes on the panel (a fixed height for a tool). */
  className?: string;
  /** Extra classes on the scrolling body. */
  bodyClassName?: string;
  /**
   * `lg` only: on a phone, take the whole screen instead of floating as a card
   * (a tool with a lot in it; insets keep the × and the buttons clear of the
   * notch and the home indicator).
   */
  fullScreenOnPhone?: boolean;
  /** Hide the title visually (the body draws its own heading); it is still the accessible name. */
  hideTitle?: boolean;
  /** Override the × button's label (lg only). */
  closeLabel?: string;
  "aria-busy"?: boolean;
}

export default function Dialog({ open, ...props }: DialogProps) {
  // Mounted only while open: the caller's <Presence> owns the exit, and the
  // layer must read that Presence's state, so no second one goes in between.
  if (open === undefined) return <DialogLayer {...props} />;
  return <Presence open={open}>{open && <DialogLayer {...props} />}</Presence>;
}

function DialogLayer({
  onClose,
  size,
  title,
  description,
  children,
  footer,
  footerStart,
  dirty = false,
  dismissible = true,
  initialFocus,
  onSubmit,
  role = "dialog",
  layer = "dialog",
  className = "",
  bodyClassName = "",
  hideTitle = false,
  closeLabel,
  fullScreenOnPhone = false,
  "aria-busy": ariaBusy,
}: Omit<DialogProps, "open">) {
  const { t } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  useModalKeys(panelRef, () => dismissible && onClose(), {
    // It can open over a settings section that runs its own Tab logic.
    stopTabPropagation: true,
    initialFocus,
    restoreFocus: true,
  });

  const body = (
    <>
      {children !== undefined && children !== null && (
        <div className={`mt-4 min-h-0 overflow-y-auto ${bodyClassName}`}>{children}</div>
      )}
      {(footer || footerStart) && (
        <div className="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2">
          {footerStart && <div className="mr-auto min-w-0 flex-1">{footerStart}</div>}
          {footer}
        </div>
      )}
    </>
  );

  return presencePortal(
    <div
      className={`motion-scrim fixed inset-0 flex items-center justify-center bg-overlay p-4 ${
        layer === "system" ? "z-(--layer-system)" : "z-(--layer-dialog)"
      } ${fullScreenOnPhone ? "max-md:p-0" : ""}`}
      data-dialog-scrim=""
      onPointerDown={(event) => {
        if (backdropCloses({ onBackdrop: event.target === event.currentTarget, dirty, dismissible })) onClose();
      }}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        aria-busy={ariaBusy}
        tabIndex={-1}
        data-dialog-size={size}
        className={`motion-dialog surface-dialog relative flex max-h-[calc(100dvh-32px)] flex-col p-5 outline-none ${WIDTH[size]} ${
          fullScreenOnPhone ? PHONE_FULL_SCREEN : ""
        } ${className}`}
      >
        <h2
          id={titleId}
          className={hideTitle ? "sr-only" : `shrink-0 break-words text-subhead font-semibold text-text-primary ${size === "lg" ? "pr-10" : ""}`}
        >
          {title}
        </h2>
        {description && (
          <p id={descriptionId} className="mt-1.5 shrink-0 break-words text-body leading-5 text-text-secondary">
            {description}
          </p>
        )}
        {onSubmit ? (
          <form className="flex min-h-0 flex-col" onSubmit={onSubmit}>{body}</form>
        ) : (
          body
        )}
        {size === "lg" && (
          <Button
            type="button"
            variant="icon"
            size="sm"
            className={`absolute right-3 top-3 ${fullScreenOnPhone ? "max-md:top-[calc(var(--spacing-safe-top)+0.75rem)]" : ""}`}
            aria-label={closeLabel ?? t("common.close")}
            disabled={!dismissible}
            onClick={onClose}
          >
            <X size={16} />
          </Button>
        )}
      </div>
    </div>,
    document.body,
  );
}
