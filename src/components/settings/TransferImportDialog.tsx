import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";
import { blockKey, countsParams, type ChosenImport } from "./transfer";

interface TransferImportDialogProps {
  chosen: ChosenImport;
  syncOn: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Confirmation for 从其他设备导入: where the file came from, what it holds,
 * and what merging does. A file that cannot be merged shows why instead of
 * the merge button. Focus starts on 取消, as in 从备份恢复.
 */
export default function TransferImportDialog({
  chosen,
  syncOn,
  busy,
  error,
  onCancel,
  onConfirm,
}: TransferImportDialogProps) {
  const { t, i18n } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { manifest, block, counts, deletedHere, duplicateBooks, newBooks } = chosen.preview;

  useEffect(() => {
    cancelRef.current?.focus();
  }, [busy]);

  const time = new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(manifest.exportedAt),
  );
  const device = manifest.deviceName;

  return (
    <Dialog
      size="md"
      title={busy ? t("settings.transfer.dialog.working") : t("settings.transfer.dialog.title")}
      onClose={onCancel}
      dismissible={!busy}
      initialFocus={cancelRef}
      role={busy ? "alertdialog" : "dialog"}
      aria-busy={busy}
      footer={busy ? undefined : (
        <>
          <Button ref={cancelRef} variant="secondary" size="sm" onClick={onCancel}>
            {block ? t("settings.transfer.dialog.close") : t("settings.transfer.dialog.cancel")}
          </Button>
          {!block && (
            <Button size="sm" onClick={onConfirm}>
              {t("settings.transfer.dialog.confirm")}
            </Button>
          )}
        </>
      )}
    >
        <p className="text-caption leading-5 text-text-muted break-all">{chosen.fileName}</p>
        <div className="mt-3 rounded-md border border-border px-3 py-2">
          <p className="text-body leading-5 text-text-primary">
            {t("settings.transfer.dialog.source", { device, time })}
          </p>
          {counts && (
            <p className="text-caption leading-5 text-text-muted">
              {t("settings.transfer.dialog.counts", countsParams(counts))}
            </p>
          )}
        </div>

        {block ? (
          <p role="alert" className="mt-3 rounded-md border border-border bg-bg-input px-3 py-2 text-caption leading-5 text-text-secondary">
            {t(blockKey(block, syncOn), { device })}
          </p>
        ) : (
          !busy && (
            <>
              {newBooks > 0 && (
                <p className="mt-3 text-caption leading-5 text-text-secondary">
                  {t("settings.transfer.dialog.newBooks", { count: newBooks })}
                  {!manifest.includesBooks && ` ${t("settings.transfer.dialog.noBookFiles")}`}
                </p>
              )}
              {deletedHere > 0 && (
                <p className="mt-2 text-caption leading-5 text-text-secondary">
                  {t("settings.transfer.dialog.deletedHere", { count: deletedHere })}
                </p>
              )}
              {duplicateBooks > 0 && (
                <p className="mt-2 text-caption leading-5 text-warning">
                  {t("settings.transfer.dialog.duplicates", { count: duplicateBooks })}
                </p>
              )}
              <div className="mt-3 rounded-md border border-border bg-bg-input px-3 py-2 text-caption leading-5 text-text-secondary">
                <p>{t("settings.transfer.dialog.mergeNote")}</p>
                <p className="mt-1">{t("settings.transfer.dialog.deleteNote")}</p>
                {syncOn && <p className="mt-1">{t("settings.transfer.dialog.syncNote")}</p>}
              </div>
              <p className="mt-2 text-caption leading-5 text-text-secondary">{t("settings.transfer.dialog.keyNote")}</p>
            </>
          )
        )}

        {error && (
          <p role="alert" className="mt-2 text-caption leading-5 text-danger-text">
            {error}
          </p>
        )}
    </Dialog>
  );
}
