import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";
import { isResetConfirmed, type ResetDataSummary, type ResetStep } from "./reset-data";

interface ResetDataDialogProps {
  step: Exclude<ResetStep, "closed">;
  summary: ResetDataSummary;
  error: string | null;
  onCancel: () => void;
  onContinue: () => void;
  onConfirm: (typed: string) => void;
  /** Present only where library backup exists (desktop). */
  onOpenBackup?: () => void;
}

/**
 * The two confirmation steps of 重置全部数据, then the "resetting" screen the
 * app sits on until it relaunches. Focus starts on 取消 in both steps, so an
 * Enter pressed out of habit backs out instead of going further.
 */
export default function ResetDataDialog({
  step,
  summary,
  error,
  onCancel,
  onContinue,
  onConfirm,
  onOpenBackup,
}: ResetDataDialogProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [typed, setTyped] = useState("");
  const busy = step === "resetting";

  // A new step starts empty, with focus back on 取消.
  useEffect(() => {
    setTyped("");
    cancelRef.current?.focus();
  }, [step]);

  const confirmed = isResetConfirmed(typed);

  const title = step === "explain"
    ? t("settings.reset.step1Title")
    : step === "confirm" ? t("settings.reset.step2Title") : t("settings.reset.progressTitle");

  return (
    <Dialog
      size="sm"
      title={title}
      onClose={onCancel}
      dismissible={!busy}
      dirty={step === "confirm" && typed !== ""}
      initialFocus={cancelRef}
      role={busy ? "alertdialog" : "dialog"}
      aria-busy={busy}
      onSubmit={step === "confirm" ? (event) => {
        event.preventDefault();
        if (confirmed) onConfirm(typed);
      } : undefined}
      footer={step === "explain" ? (
        <>
          <Button ref={cancelRef} variant="secondary" size="sm" onClick={onCancel}>{t("settings.reset.cancel")}</Button>
          <Button variant="danger" size="sm" onClick={onContinue}>{t("settings.reset.continue")}</Button>
        </>
      ) : step === "confirm" ? (
        <>
          <Button ref={cancelRef} type="button" variant="secondary" size="sm" onClick={onCancel}>{t("settings.reset.cancel")}</Button>
          <Button type="submit" variant="danger" size="sm" disabled={!confirmed}>
            {t("settings.reset.confirm")}
          </Button>
        </>
      ) : undefined}
    >
        {step === "explain" && (
          <>
            <p className="text-body leading-5 text-text-secondary">{t("settings.reset.step1Lead")}</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-body leading-5 text-text-primary">
              <li>{t("settings.reset.itemBooks", { count: summary.bookCount })}</li>
              <li>{t("settings.reset.itemAnnotations")}</li>
              <li>{t("settings.reset.itemAi")}</li>
              <li>{t("settings.reset.itemSettings")}</li>
            </ul>
            {summary.syncEnabled && (
              <p className="mt-3 rounded-md border border-border bg-bg-input px-3 py-2 text-caption leading-5 text-text-secondary">
                {t("settings.reset.syncNote")}
              </p>
            )}
            {onOpenBackup && (
              <p className="mt-3 text-caption leading-5 text-text-secondary">
                {t("settings.reset.backupHint")}{" "}
                <button type="button" onClick={onOpenBackup} className="text-accent-text hover:underline cursor-pointer">
                  {t("settings.reset.backupLink")}
                </button>
              </p>
            )}
          </>
        )}

        {step === "confirm" && (
          <>
            <label htmlFor={inputId} className="block text-body leading-5 text-text-secondary">
              {t("settings.reset.step2Body")}
            </label>
            <input
              id={inputId}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              aria-label={t("settings.reset.inputLabel")}
              className="field-soft mt-2 h-9 w-full rounded-full bg-white px-3 font-mono text-callout tracking-[0.08em] text-text-primary outline-none dark:bg-bg-input"
            />
            {error && <p role="alert" className="mt-2 text-caption leading-5 text-danger-text">{error}</p>}
          </>
        )}

        {step === "resetting" && (
          <p className="text-body leading-5 text-text-secondary">{error ?? t("settings.reset.progressBody")}</p>
        )}
    </Dialog>
  );
}
