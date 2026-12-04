import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Presence } from "../presence";
import Button from "../ui/Button";
import Toggle from "../ui/Toggle";
import TransferImportDialog from "./TransferImportDialog";
import {
  countsParams,
  formatBytes,
  transferErrorKey,
  type ChosenImport,
  type ExportReport,
  type ImportReport,
} from "./transfer";
import { SETTINGS_ROW } from "./types";

/**
 * 导出到其他设备 / 从其他设备导入 — the manual bridge between devices that
 * do not share a sync (iCloud on one side, a cloud drive on the other) or
 * have none. Unlike 从备份恢复 it merges: nothing on this device is replaced.
 */
export default function TransferSection() {
  const { t, i18n } = useTranslation();
  // Sync on: the confirm dialog says the rest of the group gets the import too.
  const [syncOn, setSyncOn] = useState(false);
  useEffect(() => {
    invoke<{ sync_enabled: boolean }>("sync_status")
      .then((status) => setSyncOn(status.sync_enabled))
      .catch(() => {});
  }, []);
  const [includeBooks, setIncludeBooks] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportLine, setExportLine] = useState<string | null>(null);
  const [exportMissing, setExportMissing] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ChosenImport | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importLine, setImportLine] = useState<string | null>(null);
  const [importRowError, setImportRowError] = useState<string | null>(null);

  const runExport = async () => {
    setExportError(null);
    setExportLine(null);
    setExporting(true);
    try {
      const report = await invoke<ExportReport | null>("transfer_export", { includeBooks });
      if (report) {
        setExportLine(
          t("settings.transfer.exported", {
            size: formatBytes(report.bytes, i18n.language),
            ...countsParams(report.counts),
          }),
        );
        setExportMissing(report.missingFiles);
      }
    } catch (err) {
      setExportError(t(transferErrorKey(err)));
    } finally {
      setExporting(false);
    }
  };

  const chooseImport = async () => {
    setImportRowError(null);
    setImportLine(null);
    try {
      const picked = await invoke<ChosenImport | null>("transfer_choose_import");
      if (picked) {
        setImportError(null);
        setChosen(picked);
      }
    } catch (err) {
      setImportRowError(t(transferErrorKey(err)));
    }
  };

  const cancelImport = () => {
    setChosen(null);
    void invoke("transfer_cancel_import").catch(() => {});
  };

  const confirmImport = async () => {
    setImportError(null);
    setImporting(true);
    try {
      const report = await invoke<ImportReport>("transfer_import");
      setChosen(null);
      setImportLine(t("settings.transfer.imported", countsParams(report.counts)));
    } catch (err) {
      setImportError(t(transferErrorKey(err, syncOn)));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div>
      <div className={SETTINGS_ROW}>
        <div className="min-w-0 flex-1">
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
            {t("settings.transfer.exportTitle")}
          </p>
          <p className="text-caption text-text-muted mt-0.5 leading-[1.45]">
            {exporting ? t("settings.transfer.exporting") : (exportLine ?? t("settings.transfer.exportHint"))}
          </p>
          {!exporting && exportLine && exportMissing > 0 && (
            <p className="text-caption text-warning mt-0.5 leading-[1.45]">
              {t("settings.transfer.exportedMissing", { count: exportMissing })}
            </p>
          )}
          {exportError && (
            <p role="alert" className="text-caption text-danger-text mt-0.5 leading-[1.45]">{exportError}</p>
          )}
        </div>
        <Button
          variant="secondary"
          size="md"
          className="shrink-0 touch:h-11"
          onClick={() => void runExport()}
          disabled={exporting}
        >
          {t("settings.transfer.exportButton")}
        </Button>
      </div>
      <div className="settings-divider h-px bg-border-light" />
      <div className={SETTINGS_ROW}>
        <div className="min-w-0 flex-1">
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
            {t("settings.transfer.includeBooks")}
          </p>
          <p className="text-caption text-text-muted mt-0.5 leading-[1.45]">{t("settings.transfer.includeBooksHint")}</p>
        </div>
        <Toggle
          label={t("settings.transfer.includeBooks")}
          checked={includeBooks}
          onChange={setIncludeBooks}
          disabled={exporting}
        />
      </div>
      <div className="settings-divider h-px bg-border-light" />
      <div className={SETTINGS_ROW}>
        <div className="min-w-0 flex-1">
          <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
            {t("settings.transfer.importTitle")}
          </p>
          <p className="text-caption text-text-muted mt-0.5 leading-[1.45]">
            {importLine ?? t("settings.transfer.importHint")}
          </p>
          {importRowError && (
            <p role="alert" className="text-caption text-danger-text mt-0.5 leading-[1.45]">{importRowError}</p>
          )}
        </div>
        <Button
          variant="secondary"
          size="md"
          className="shrink-0 touch:h-11"
          onClick={() => void chooseImport()}
          disabled={importing}
        >
          {t("settings.transfer.importButton")}
        </Button>
      </div>
      <Presence>{chosen && (
        <TransferImportDialog
          chosen={chosen}
          syncOn={syncOn}
          busy={importing}
          error={importError}
          onCancel={cancelImport}
          onConfirm={() => void confirmImport()}
        />
      )}</Presence>
    </div>
  );
}
