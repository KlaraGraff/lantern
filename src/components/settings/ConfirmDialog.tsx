import { useId, useRef } from "react";
import { presencePortal } from "../presence";
import { useModalKeys } from "../use-modal-keys";
import Button from "../ui/Button";

interface ConfirmDialogProps {
  title: string;
  description?: string;
  primaryLabel: string;
  primaryDisabled?: boolean;
  onPrimary: () => void;
  secondaryLabel: string;
  onSecondary: () => void;
  tertiaryLabel?: string;
  onTertiary?: () => void;
}

export default function ConfirmDialog({
  title,
  description,
  primaryLabel,
  primaryDisabled = false,
  onPrimary,
  secondaryLabel,
  onSecondary,
  tertiaryLabel,
  onTertiary,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const continueEditing = onTertiary ?? onSecondary;

  // It can open on top of a settings section that runs its own Tab logic.
  useModalKeys(dialogRef, continueEditing, { stopTabPropagation: true });

  return presencePortal(
    <div
      className="motion-scrim fixed inset-0 z-[100] flex items-center justify-center bg-overlay p-4"
      onPointerDown={(event) => event.target === event.currentTarget && continueEditing()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        className="motion-dialog surface-dialog w-[min(420px,calc(100vw-32px))] p-5"
      >
        <h2 id={titleId} className="break-words text-subhead font-semibold text-text-primary">{title}</h2>
        {description && (
          <p id={descriptionId} className="mt-1.5 break-words text-caption leading-5 text-text-muted">
            {description}
          </p>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {tertiaryLabel && onTertiary && (
            <Button variant="ghost" size="sm" onClick={onTertiary}>{tertiaryLabel}</Button>
          )}
          <Button variant="secondary" size="sm" onClick={onSecondary}>{secondaryLabel}</Button>
          <Button size="sm" disabled={primaryDisabled} onClick={onPrimary}>{primaryLabel}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
