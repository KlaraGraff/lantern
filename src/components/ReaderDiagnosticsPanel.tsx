import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { Copy, Check, FolderOpen, RefreshCw } from "./icons.ts";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import { COPIED_FEEDBACK_MS } from "../utils/clipboard";
import { getReaderDiagnosticReport } from "../utils/readerDiagnostics";
import { platform } from "../services/platform";

interface ReaderDiagnosticsPanelProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Always-reachable dump of the reader diagnostic trail + runtime capability
 * snapshot. Its point is the case that has no error screen: a book stuck on
 * "Preparing book…". The user can open this (spinner hint or Cmd/Ctrl+Shift+D),
 * copy the report, and send it — or reveal the on-disk logs.
 */
export default function ReaderDiagnosticsPanel({ open, onClose }: ReaderDiagnosticsPanelProps) {
  const { t } = useTranslation();
  const [report, setReport] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) setReport(getReaderDiagnosticReport());
  }, [open]);

  const copy = () => {
    void navigator.clipboard
      .writeText(report)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
      })
      .catch(() => {});
  };

  return (
    <Dialog
      open={open}
      size="lg"
      title={t("reader.diagnostics.title")}
      description={t("reader.diagnostics.description")}
      closeLabel={t("reader.diagnostics.close")}
      onClose={onClose}
      className="h-[min(640px,calc(100dvh-32px))]"
      bodyClassName="flex flex-1 flex-col"
      footer={(
        <>
          <Button variant="secondary" size="sm" onClick={() => setReport(getReaderDiagnosticReport())}>
            <RefreshCw size={14} />
            {t("reader.diagnostics.refresh")}
          </Button>
          {platform.hasFileReveal && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                invoke("reveal_logs").catch(() => {});
              }}
            >
              <FolderOpen size={14} />
              {t("reader.diagnostics.reveal")}
            </Button>
          )}
          <Button size="sm" onClick={copy}>
            {copied ? <Check size={14} className="motion-check-pop" /> : <Copy size={14} />}
            {copied ? t("reader.diagnosticsCopied") : t("reader.copyDiagnostics")}
          </Button>
        </>
      )}
    >
      <pre className="min-h-0 flex-1 overflow-auto rounded-md bg-bg-input px-3 py-2 font-mono text-caption leading-5 text-text-muted whitespace-pre-wrap break-words">
        {report}
      </pre>
    </Dialog>
  );
}
