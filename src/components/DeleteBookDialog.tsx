import { useRef, useState } from "react";
import { FileText, Trash2 } from "./icons.ts";
import { useTranslation } from "react-i18next";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import Spinner from "./ui/Spinner";

export type DeleteBookNotePolicy = "delete" | "preserve";

interface DeleteBookDialogProps {
  title: string;
  onCancel: () => void;
  onConfirm: (policy: DeleteBookNotePolicy) => Promise<void>;
}

export default function DeleteBookDialog({ title, onCancel, onConfirm }: DeleteBookDialogProps) {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<DeleteBookNotePolicy | null>(null);
  const [error, setError] = useState(false);

  const confirm = async (policy: DeleteBookNotePolicy) => {
    setBusy(policy);
    setError(false);
    try {
      await onConfirm(policy);
    } catch {
      setError(true);
      setBusy(null);
    }
  };

  // Two ways to delete, so the choice is the body and the only button in the
  // corner is 取消, which also takes focus: Enter out of habit deletes nothing.
  return (
    <Dialog
      size="sm"
      title={t("bookDelete.title")}
      description={t("bookDelete.message", { title })}
      onClose={onCancel}
      dismissible={busy === null}
      initialFocus={cancelRef}
      footer={(
        <Button ref={cancelRef} type="button" variant="secondary" size="sm" disabled={busy !== null} onClick={onCancel}>{t("common.cancel")}</Button>
      )}
    >
        <div className="grid gap-2">
          <button type="button" disabled={busy !== null} onClick={() => confirm("preserve")} className="flex items-start gap-3 rounded-md border border-border p-3 text-left transition-colors hover:bg-bg-input disabled:opacity-50">
            {busy === "preserve" ? <Spinner size="md" className="mt-0.5" fallback={<FileText size={17} className="mt-0.5 shrink-0 text-accent-text" />} /> : <FileText size={17} className="mt-0.5 shrink-0 text-accent-text" />}
            <span>
              <span className="block text-body font-medium text-text-primary">{t("bookDelete.preserve")}</span>
              <span className="mt-1 block text-caption leading-4 text-text-muted">{t("bookDelete.preserveHint")}</span>
            </span>
          </button>
          <button type="button" disabled={busy !== null} onClick={() => confirm("delete")} className="flex items-start gap-3 rounded-md border border-danger-text/30 p-3 text-left transition-colors hover:bg-danger-bg disabled:opacity-50">
            {busy === "delete" ? <Spinner size="md" className="mt-0.5" fallback={<Trash2 size={17} className="mt-0.5 shrink-0 text-danger-text" />} /> : <Trash2 size={17} className="mt-0.5 shrink-0 text-danger-text" />}
            <span>
              <span className="block text-body font-medium text-danger-text">{t("bookDelete.deleteNotes")}</span>
              <span className="mt-1 block text-caption leading-4 text-text-muted">{t("bookDelete.deleteNotesHint")}</span>
            </span>
          </button>
        </div>

        {error && <p role="alert" className="mt-3 text-caption text-danger-text">{t("bookDelete.error")}</p>}
    </Dialog>
  );
}
