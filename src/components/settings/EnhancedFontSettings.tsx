import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import Toggle from "../ui/Toggle";
import { installEnhancedFontFace } from "../enhanced-fonts";
import SettingsRow from "./SettingsRow";

type FontStatus = {
  state: "not_downloaded" | "downloading" | "verifying" | "enabled" | "disabled_retained" | "failed";
  enabled: boolean;
  downloadSize: number | null;
  downloadedBytes: number | null;
  version: string | null;
  errorCode: string | null;
};

type Availability = {
  status: FontStatus;
  manifest: { downloadSize: number } | null;
  localPath: string | null;
};

export default function EnhancedFontSettings() {
  const { t } = useTranslation();
  const [value, setValue] = useState<Availability | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    void invoke<Availability>("enhanced_font_status").then((next) => {
      setValue(next);
      installEnhancedFontFace(next.localPath);
    }).catch(() => setFailed(true));
    const unlisten = listen<FontStatus>("enhanced-font-status-changed", (event) => {
      setValue((current) => current ? { ...current, status: event.payload } : current);
    });
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  const apply = async (enabled: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      // Only a package already on disk can just be switched on. After a failed
      // download there is none, and the switch is the retry.
      const hasPackage = value?.status.state === "enabled" || value?.status.state === "disabled_retained";
      const command = enabled && !hasPackage
        ? "enhanced_font_download"
        : "enhanced_font_set_enabled";
      const next = await invoke<Availability>(command, command.endsWith("set_enabled") ? { enabled } : {});
      setValue(next);
      installEnhancedFontFace(next.localPath);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const status = value?.status;
  const total = status?.downloadSize ?? value?.manifest?.downloadSize ?? null;
  const downloaded = status?.downloadedBytes ?? 0;
  const progress = total ? Math.min(100, Math.round(downloaded / total * 100)) : 0;
  const packageUnavailable = (status?.state === "not_downloaded" || status?.state === "failed") && !value?.manifest;

  const downloading = status?.state === "downloading" || status?.state === "verifying";
  const hint = status?.state === "verifying"
    ? t("settings.enhancedFonts.verifying")
    : status?.state === "downloading"
      ? t("settings.enhancedFonts.downloading", { progress })
      : packageUnavailable
        ? t("settings.enhancedFonts.unavailable")
        : total
          ? t("settings.enhancedFonts.hintWithSize", { size: (total / 1024 / 1024).toFixed(1) })
          : t("settings.enhancedFonts.hint");

  return (
    <SettingsRow
      title={t("settings.enhancedFonts.title")}
      hint={hint}
      control={<Toggle label={t("settings.enhancedFonts.title")} checked={Boolean(status?.enabled)} disabled={busy || !value || packageUnavailable} onChange={(enabled) => { void apply(enabled); }} />}
    >
      {(downloading || failed || status?.state === "disabled_retained") && (
        <div className="settings-row-extra pb-1">
          {downloading && (
            <div role="status" aria-label={hint} className="h-1.5 overflow-hidden rounded-full bg-bg-input">
              <div className="h-full bg-accent" style={{ width: `${status?.state === "verifying" ? 100 : progress}%` }} />
            </div>
          )}
          {failed && <p role="alert" className="mt-2 text-caption text-danger-text">{t("settings.enhancedFonts.failed")}</p>}
          {status?.state === "disabled_retained" && <div className="mt-2 rounded-lg bg-bg-input p-3">
            <p className="text-caption text-text-muted">{t("settings.enhancedFonts.retained")}</p>
            {!confirmRemove ? <button type="button" className="mt-2 text-caption text-danger-text underline" onClick={() => setConfirmRemove(true)}>{t("settings.enhancedFonts.remove")}</button> : <div className="mt-2 flex items-center justify-end gap-2">
              <button type="button" className="text-caption text-text-muted" onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</button>
              <button type="button" className="rounded-md bg-danger px-2 py-1 text-caption text-on-danger" onClick={() => { setBusy(true); void invoke<Availability>("enhanced_font_remove").then((next) => { setValue(next); installEnhancedFontFace(null); setConfirmRemove(false); }).catch(() => setFailed(true)).finally(() => setBusy(false)); }}>{t("settings.enhancedFonts.confirmRemove")}</button>
            </div>}
          </div>}
        </div>
      )}
    </SettingsRow>
  );
}
