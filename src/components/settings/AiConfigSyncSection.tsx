import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Toggle from "../ui/Toggle";
import Row, { SettingsGroup } from "./SettingsRow";
import { platform } from "../../services/platform";

/** `credential_sync::SyncStatus`. */
interface AiConfigSyncStatus {
  enabled: boolean;
  available: boolean | null;
  lastSyncedAt: number | null;
  lastError: string | null;
}

/**
 * The one switch for syncing AI services and their keys between the reader's
 * own devices (`docs/impls/credential-sync.md`). Apple platforms only until
 * the WebDAV channel ships.
 */
export default function AiConfigSyncSection() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AiConfigSyncStatus | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await invoke<AiConfigSyncStatus>("ai_config_sync_status"));
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    if (!platform.hasKeychainSync) return;
    void refresh();
    // The first pass runs in the background; show its answer when it lands.
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  if (!platform.hasKeychainSync || !status) return null;

  const setEnabled = async (enabled: boolean) => {
    setStatus({ ...status, enabled });
    try {
      await invoke("ai_config_sync_set_enabled", { enabled });
    } finally {
      void refresh();
    }
  };

  const hint = status.available === false
    ? t("settings.ai.syncUnavailable")
    : status.enabled && status.lastError
      ? t("settings.ai.syncFailed")
      : t("settings.ai.syncHint");

  return (
    <SettingsGroup label={t("settings.ai.syncGroup")}>
      <Row
        title={t("settings.ai.sync")}
        hint={hint}
        control={(
          <Toggle
            checked={status.enabled && status.available !== false}
            disabled={status.available === false}
            onChange={(enabled) => void setEnabled(enabled)}
            label={t("settings.ai.sync")}
          />
        )}
      />
    </SettingsGroup>
  );
}
