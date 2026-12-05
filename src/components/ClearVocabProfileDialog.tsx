import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import {
  clearVocabProfile,
  CLEAR_PROGRESS_EVENT,
  previewVocabProfileClear,
  type ClearProgress,
  type VocabProfileClearPreview,
} from "../hooks/useBookCoverage";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/**
 * 09 / 09b — clearing the automatically-derived vocabulary profile.
 *
 * Both columns are on the same screen and both carry counts, because the
 * question a reader actually has here is not "what does this do" but "does my
 * word list go with it". A category name cannot answer that; a row count can.
 *
 * The delete is a batched pass over a table that can hold hundreds of thousands
 * of rows, so it is not instant. Cancel stays live until the first write goes
 * out, and after that the dialog stops offering an exit it cannot honour.
 */
export default function ClearVocabProfileDialog({
  onClose,
  onCleared,
}: {
  onClose(): void;
  onCleared?(): void;
}) {
  const { t, i18n } = useTranslation();
  const numbers = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<VocabProfileClearPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ClearProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    previewVocabProfileClear()
      .then((rows) => {
        if (alive) setPreview(rows);
      })
      .catch((reason) => {
        if (alive) setError(String(reason));
      });
    return () => {
      alive = false;
    };
  }, []);

  // Escape and the backdrop are the same exit as Cancel, and go away for the
  // same reason (`dismissible`). Escape is swallowed either way, so it cannot
  // fall through to the settings modal underneath and take this dialog out
  // from under a delete that has already started writing.
  useEffect(() => {
    if (!busy) return;
    let alive = true;
    let stop: UnlistenFn | undefined;
    listen<ClearProgress>(CLEAR_PROGRESS_EVENT, (event) => {
      if (!alive) return;
      setProgress(event.payload);
      if (event.payload.done) {
        onCleared?.();
        onClose();
      }
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      alive = false;
      stop?.();
    };
  }, [busy, onClose, onCleared]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await clearVocabProfile();
    } catch (reason) {
      setError(String(reason));
      setBusy(false);
    }
  };

  const gone = [
    preview
      ? t("vocabProfileClear.gone.mastery", { words: numbers.format(preview.autoMasteryWords) })
      : null,
    preview
      ? t("vocabProfileClear.gone.exposures", { records: numbers.format(preview.exposureRecords) })
      : null,
    preview
      ? t("vocabProfileClear.gone.coverage", { books: numbers.format(preview.computedBooks) })
      : null,
  ].filter((line): line is string => line !== null);

  const kept = [
    preview ? t("vocabProfileClear.kept.manual", { words: numbers.format(preview.manualWords) }) : null,
    preview ? t("vocabProfileClear.kept.vocab", { words: numbers.format(preview.vocabWords) }) : null,
    t("vocabProfileClear.kept.records"),
    t("vocabProfileClear.kept.bands"),
  ].filter((line): line is string => line !== null);

  return (
    <Dialog
      size="sm"
      title={busy ? t("vocabProfileClear.busyTitle") : t("vocabProfileClear.title")}
      description={busy
        ? progress && progress.total > 0
          ? t("vocabProfileClear.busyMessage", {
            total: numbers.format(progress.total),
            cleared: numbers.format(progress.cleared),
          })
          : t("vocabProfileClear.busyMessageUnknown")
        : t("vocabProfileClear.message")}
      onClose={onClose}
      dismissible={!busy}
      initialFocus={cancelRef}
      role={busy ? "alertdialog" : "dialog"}
      aria-busy={busy}
      footer={(
        <>
          <Button ref={cancelRef} type="button" variant="secondary" size="sm" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="danger" size="sm" disabled={busy || preview === null} onClick={() => void start()}>
            {busy ? t("vocabProfileClear.busyConfirm") : t("vocabProfileClear.confirm")}
          </Button>
        </>
      )}
    >
        {busy ? (
          <div
            className="h-[3px] overflow-hidden rounded-full bg-bg-input"
            role="progressbar"
            aria-valuetext={t("vocabProfileClear.busyTitle")}
          >
            <div className="difficulty-scan h-full w-1/3 rounded-full bg-accent/75" />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <ClearColumn
              heading={t("vocabProfileClear.gone.heading")}
              lines={gone}
              placeholder={t("vocabProfileClear.counting")}
              danger
            />
            <ClearColumn
              heading={t("vocabProfileClear.kept.heading")}
              lines={kept}
              placeholder={t("vocabProfileClear.counting")}
            />
          </div>
        )}

        {error ? (
          <p role="alert" className="mt-3 text-caption text-danger-text">
            {error}
          </p>
        ) : null}

        <p className="mt-3 text-caption leading-[1.6] text-text-muted">
          {t("vocabProfileClear.deviceNote")}
        </p>
    </Dialog>
  );
}

function ClearColumn({
  heading,
  lines,
  placeholder,
  danger = false,
}: {
  heading: string;
  lines: string[];
  placeholder: string;
  danger?: boolean;
}) {
  return (
    <div className={`rounded-lg border p-3 ${danger ? "border-danger-border" : "border-border"}`}>
      <h3 className={`text-caption font-semibold ${danger ? "text-danger-text" : "text-text-primary"}`}>
        {heading}
      </h3>
      <ul>
        {lines.length === 0 ? (
          <li className="mt-[7px] text-caption leading-[1.6] text-text-muted">{placeholder}</li>
        ) : (
          lines.map((line) => (
            <li key={line} className="relative mt-[7px] pl-3 text-caption leading-[1.6] text-text-muted">
              <span
                className="absolute left-0 top-[7px] size-1 rounded-full bg-current opacity-50"
                aria-hidden="true"
              />
              {line}
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
