import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "../icons.ts";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";

interface DeleteAllDialogProps {
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

/**
 * Confirms "删除整份画像" (the footer button in the mockup's default state).
 * The mockup doesn't render this dialog explicitly, but wiping `user_text`
 * together with every card, event and revision is a heavier, less reversible
 * action than a single card's watermark delete (`profile_delete_all` per
 * docs/impls/archive/user-profile.md §7), so it gets the same confirm-before-destroy
 * treatment as `DeleteBookDialog` rather than firing on one click.
 */
export default function DeleteAllDialog({ onCancel, onConfirm }: DeleteAllDialogProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      size="sm"
      title={t("profile.deleteAll.title")}
      description={t("profile.deleteAll.body")}
      onClose={onCancel}
      dismissible={!busy}
      footer={(
        <>
          <Button variant="secondary" size="sm" disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
          <Button variant="danger" size="sm" disabled={busy} onClick={() => void confirm()}>
            {busy && <Loader2 size={14} className="animate-spin" />}
            {t("profile.deleteAll.confirm")}
          </Button>
        </>
      )}
    />
  );
}
