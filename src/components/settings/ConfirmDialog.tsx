import Button from "../ui/Button";
import Dialog from "../ui/Dialog";

interface ConfirmDialogProps {
  title: string;
  description?: string;
  primaryLabel: string;
  primaryDisabled?: boolean;
  /** The primary destroys something: it is red. */
  danger?: boolean;
  onPrimary: () => void;
  secondaryLabel: string;
  onSecondary: () => void;
  tertiaryLabel?: string;
  onTertiary?: () => void;
}

/** A small yes/no question: the `sm` dialog with up to three buttons. */
export default function ConfirmDialog({
  title,
  description,
  primaryLabel,
  primaryDisabled = false,
  danger = false,
  onPrimary,
  secondaryLabel,
  onSecondary,
  tertiaryLabel,
  onTertiary,
}: ConfirmDialogProps) {
  const continueEditing = onTertiary ?? onSecondary;

  return (
    <Dialog
      size="sm"
      title={title}
      description={description}
      onClose={continueEditing}
      footer={(
        <>
          {tertiaryLabel && onTertiary && (
            <Button variant="ghost" size="sm" onClick={onTertiary}>{tertiaryLabel}</Button>
          )}
          <Button variant="secondary" size="sm" onClick={onSecondary}>{secondaryLabel}</Button>
          <Button variant={danger ? "danger" : "primary"} size="sm" disabled={primaryDisabled} onClick={onPrimary}>{primaryLabel}</Button>
        </>
      )}
    />
  );
}
