import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Select from "../ui/Select";
import { useSettings } from "../../hooks/useSettings";
import { pickedFilePath } from "../../utils/picked-file";
import { ROW_CONTROL_WIDTH } from "./types";
import SettingsRow, { SettingsGroup } from "./SettingsRow";

type EcdictState = "not_downloaded" | "waiting" | "downloading" | "installing" | "installed" | "failed";

export interface OfflineDictionaryStatus {
  ecdict: {
    state: EcdictState;
    downloadSize: number;
    downloadedBytes: number;
    installedBytes: number | null;
    errorCode: string | null;
  };
  imported: { id: string; title: string; entries: number; bytes: number; importedAt: number }[];
}

/** Device-local (off the sync whitelist): `online` (default) or `local`. */
const SOURCE_KEY = "dictionary_source";

const megabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(0);

/**
 * The single-click lookup's local half: the ECDICT download and the reader's
 * own MDict files. Both stay on this device; neither is synced.
 */
export default function OfflineDictionarySettings() {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  const [status, setStatus] = useState<OfflineDictionaryStatus | null>(null);
  const [importing, setImporting] = useState(false);
  const [importFailed, setImportFailed] = useState(false);

  useEffect(() => {
    void invoke<OfflineDictionaryStatus>("offline_dictionary_status").then(setStatus).catch(() => {});
    const unlisten = listen<OfflineDictionaryStatus>("offline-dictionary-status-changed", (event) => {
      setStatus(event.payload);
    });
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  const run = (command: string, args?: Record<string, unknown>) =>
    invoke<OfflineDictionaryStatus>(command, args).then(setStatus).catch(() => {});

  const importMdx = async () => {
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "MDict", extensions: ["mdx"] }],
    });
    if (!selected || Array.isArray(selected)) return;
    setImporting(true);
    setImportFailed(false);
    try {
      setStatus(await invoke<OfflineDictionaryStatus>("offline_dictionary_import_mdx", {
        path: pickedFilePath(selected),
      }));
    } catch {
      setImportFailed(true);
    } finally {
      setImporting(false);
    }
  };

  const ecdict = status?.ecdict;
  const progress = ecdict && ecdict.downloadSize
    ? Math.min(100, Math.round(ecdict.downloadedBytes / ecdict.downloadSize * 100))
    : 0;
  const hasLocal = Boolean(ecdict?.state === "installed" || status?.imported.length);

  const ecdictLine = !ecdict
    ? ""
    : ecdict.state === "installed"
      ? t("settings.offlineDictionary.installed", { size: megabytes(ecdict.installedBytes ?? 0) })
      : ecdict.state === "waiting"
        ? t("settings.offlineDictionary.waiting")
        : ecdict.state === "downloading"
          ? t("settings.offlineDictionary.downloading", { progress })
          : ecdict.state === "installing"
            ? t("settings.offlineDictionary.installing")
            : ecdict.state === "failed"
              ? t("settings.offlineDictionary.failed")
              : t("settings.offlineDictionary.size", { size: megabytes(ecdict.downloadSize) });

  const ecdictHint = ecdict?.state === "not_downloaded"
    ? t("settings.offlineDictionary.sizeLine", { size: megabytes(ecdict.downloadSize) })
    : ecdictLine;

  return (
    <SettingsGroup label={t("settings.lookup.groupDictionaries")}>
      <SettingsRow
        title={t("settings.offlineDictionary.title")}
        hint={
          <span role="status" className={ecdict?.state === "failed" ? "text-danger-text" : undefined}>
            {ecdictHint}
          </span>
        }
        control={
          ecdict?.state === "installed" ? (
            <Button size="sm" variant="secondary" className="min-w-16 justify-center" onClick={() => void run("offline_dictionary_remove_ecdict")}>
              {t("settings.offlineDictionary.remove")}
            </Button>
          ) : ecdict?.state === "waiting" || ecdict?.state === "downloading" ? (
            <Button size="sm" variant="secondary" className="min-w-16 justify-center" onClick={() => void run("offline_dictionary_cancel")}>
              {t("common.cancel")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              className="min-w-16 justify-center"
              disabled={!ecdict || ecdict.state === "installing"}
              onClick={() => void run("offline_dictionary_download")}
            >
              {ecdict?.state === "failed" ? t("settings.offlineDictionary.retry") : t("settings.offlineDictionary.download")}
            </Button>
          )
        }
      >
        {ecdict && (ecdict.state === "downloading" || ecdict.state === "installing") ? (
          <div className="settings-row-extra mb-1.5 h-1 w-full basis-full overflow-hidden rounded-full bg-bg-input">
            <div className="h-full bg-accent" style={{ width: `${ecdict.state === "installing" ? 100 : progress}%` }} />
          </div>
        ) : null}
      </SettingsRow>

      <SettingsRow
        title={t("settings.offlineDictionary.mdxTitle")}
        hint={
          importFailed
            ? <span role="alert" className="text-danger-text">{t("settings.offlineDictionary.mdxImportFailed")}</span>
            : t("settings.offlineDictionary.mdxShort")
        }
        control={
          <Button size="sm" variant="secondary" className="min-w-16 justify-center" disabled={importing} onClick={() => void importMdx()}>
            {importing ? t("settings.offlineDictionary.mdxImporting") : t("settings.offlineDictionary.mdxImportShort")}
          </Button>
        }
      />
      {status?.imported.map((dictionary) => (
        <SettingsRow
          key={dictionary.id}
          title={<span className="block truncate">{dictionary.title}</span>}
          hint={`${t("settings.offlineDictionary.mdxEntries", { count: dictionary.entries })} · ${megabytes(dictionary.bytes)} MB`}
          control={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void run("offline_dictionary_remove_mdx", { id: dictionary.id })}
            >
              {t("settings.offlineDictionary.remove")}
            </Button>
          }
        />
      ))}

      {hasLocal ? (
        <SettingsRow
          title={t("settings.offlineDictionary.order")}
          hint={t("settings.offlineDictionary.orderShort")}
          control={
            <Select
              className={ROW_CONTROL_WIDTH}
              value={settings[SOURCE_KEY] === "local" ? "local" : "online"}
              onChange={(value) => void save(SOURCE_KEY, value).catch(() => {})}
              options={[
                { value: "online", label: t("settings.offlineDictionary.orderOnline") },
                { value: "local", label: t("settings.offlineDictionary.orderLocal") },
              ]}
            />
          }
        />
      ) : null}
    </SettingsGroup>
  );
}
