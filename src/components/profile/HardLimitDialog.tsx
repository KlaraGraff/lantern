import { useTranslation } from "react-i18next";
import { AiMark } from "../icons.ts";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";

interface HardLimitDialogProps {
  softLimit: number;
  hardLimit: number;
  onBackToEdit: () => void;
  onCompress: () => void;
}

/**
 * State ③ — blocking confirm once the user text passes the hard limit
 * (soft × 2). Both manual save and autosave land here; there is no silent
 * truncation path. "回去修改" just closes the dialog — the draft underneath
 * is untouched either way, since the hook never persists text over the hard
 * limit in the first place.
 *
 * This is the **only** place "压缩" ever appears (步骤 3): compressing is
 * allowed to merge near-duplicate requirements, which is a stronger move
 * than the editor's own always-available "整理" button is allowed to make —
 * it only belongs here, gated on actually being over the hard limit.
 */
export default function HardLimitDialog({ softLimit, hardLimit, onBackToEdit, onCompress }: HardLimitDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      size="sm"
      title={t("profile.hardLimit.title")}
      description={t("profile.hardLimit.body", { softLimit, hardLimit })}
      onClose={onBackToEdit}
      footer={(
        <>
          <Button variant="secondary" size="sm" onClick={onBackToEdit}>{t("profile.hardLimit.backToEdit")}</Button>
          <Button size="sm" onClick={onCompress}>
            <AiMark size={14} />
            {t("profile.compressNow")}
          </Button>
        </>
      )}
    >
      <p className="rounded-lg bg-bg-muted px-3 py-2.5 text-caption leading-[1.6] text-text-secondary">
        {t("profile.hardLimit.keep")}
      </p>
    </Dialog>
  );
}
