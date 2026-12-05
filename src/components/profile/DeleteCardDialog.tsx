import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "../icons.ts";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";

interface DeleteCardDialogProps {
  slotLabel: string;
  onCancel: () => void;
  /**
   * "移动到上段修改" — the escape hatch, since most delete clicks really mean
   * this. Synchronous: it only closes this dialog and opens the move-edit
   * flow (state ⑤) in the editor above — no network call happens here. The
   * move itself only reaches the backend when the reader explicitly presses
   * "保存" in that editor.
   */
  onMoveInstead: () => void;
  onConfirmDelete: () => Promise<void>;
  /** Only one move-edit can be pending at a time — disables this escape hatch while another card's move is already open in the editor above. */
  moveDisabled?: boolean;
}

/**
 * State ⑥ — deleting a single system card. Framed around the watermark
 * mechanic (docs/impls/archive/user-profile.md §7 `profile_delete_card`): deleting
 * only stops *past* follow-ups from feeding this dimension again, it doesn't
 * blacklist the dimension forever. The dialog leads with "移动" as the
 * better fit for "it's just worded wrong" — deletion is for "stop tracking
 * this," which is a narrower ask than most delete clicks turn out to mean.
 */
export default function DeleteCardDialog({ slotLabel, onCancel, onMoveInstead, onConfirmDelete, moveDisabled }: DeleteCardDialogProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<"delete" | null>(null);

  const runDelete = async () => {
    setBusy("delete");
    try {
      await onConfirmDelete();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      size="sm"
      title={t("profile.deleteCard.title", { slot: slotLabel })}
      description={t("profile.deleteCard.body")}
      onClose={onCancel}
      dismissible={busy === null}
      footer={(
        <>
          <Button variant="secondary" size="sm" disabled={busy !== null} onClick={onCancel}>{t("common.cancel")}</Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null || moveDisabled}
            title={moveDisabled ? t("profile.move.alreadyPending") : undefined}
            onClick={onMoveInstead}
          >
            {t("profile.moveToText")}
          </Button>
          <Button variant="danger" size="sm" disabled={busy !== null} onClick={() => void runDelete()}>
            {busy === "delete" && <Loader2 size={14} className="animate-spin" />}
            {t("common.delete")}
          </Button>
        </>
      )}
    >
          <ul className="border-t border-border-light">
            <li className="flex gap-2.5 border-b border-border-light py-2.5 text-caption leading-[1.55]">
              <b className="w-[92px] shrink-0 font-semibold text-text-primary">{t("profile.deleteCard.comeBackQ")}</b>
              <span className="text-text-secondary">{t("profile.deleteCard.comeBackA")}</span>
            </li>
            <li className="flex gap-2.5 border-b border-border-light py-2.5 text-caption leading-[1.55]">
              <b className="w-[92px] shrink-0 font-semibold text-text-primary">{t("profile.deleteCard.untouchedQ")}</b>
              <span className="text-text-secondary">{t("profile.deleteCard.untouchedA")}</span>
            </li>
          </ul>

          <p className="mt-3.5 rounded-lg bg-bg-muted px-3 py-2.5 text-caption leading-[1.6] text-text-secondary">
            {t("profile.deleteCard.suggestMove")}
          </p>
    </Dialog>
  );
}
