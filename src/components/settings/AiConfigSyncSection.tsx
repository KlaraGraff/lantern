import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Toggle from "../ui/Toggle";
import Button from "../ui/Button";
import Input from "../ui/Input";
import Row, { SettingsGroup } from "./SettingsRow";
import { platform } from "../../services/platform";

/** `credential_sync::SyncStatus`. */
interface AiConfigSyncStatus {
  enabled: boolean;
  /** iCloud Keychain; `false` when this build or platform has none. */
  available: boolean | null;
  lastSyncedAt: number | null;
  lastError: string | null;
  /** The cloud drive, when this device syncs through one. */
  drive: "ready" | "needsPairing" | "error" | null;
  driveSyncedAt: number | null;
  driveError: string | null;
}

/**
 * Syncing AI services and their keys between the reader's own devices
 * (`docs/impls/credential-sync.md`): iCloud Keychain on Apple devices, and
 * the cloud drive, sealed under a sync key that only the devices hold, where
 * the drive is on. One switch for both; the drive adds the pairing rows.
 */
export default function AiConfigSyncSection() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AiConfigSyncStatus | null>(null);
  const offered = platform.hasKeychainSync || platform.syncChannels.includes("webdav");

  const refresh = useCallback(async () => {
    try {
      setStatus(await invoke<AiConfigSyncStatus>("ai_config_sync_status"));
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    if (!offered) return;
    void refresh();
    // Passes run in the background; show their answer when it lands.
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [offered, refresh]);

  if (!offered || !status) return null;

  const keychain = status.available !== false && platform.hasKeychainSync;
  const drive = status.drive !== null;
  const usable = keychain || drive;

  const setEnabled = async (enabled: boolean) => {
    setStatus({ ...status, enabled });
    try {
      await invoke("ai_config_sync_set_enabled", { enabled });
    } finally {
      void refresh();
    }
  };

  const failed = status.enabled && (
    (keychain && status.lastError) || status.drive === "error"
  );
  const hint = !usable
    ? (platform.hasKeychainSync ? t("settings.ai.syncUnavailable") : t("settings.ai.syncNeedsDrive"))
    : failed
      ? t("settings.ai.syncFailed")
      : keychain && drive
        ? t("settings.ai.syncHintBoth")
        : drive
          ? t("settings.ai.syncHintDrive")
          : t("settings.ai.syncHint");

  return (
    <SettingsGroup label={t("settings.ai.syncGroup")}>
      <Row
        title={t("settings.ai.sync")}
        hint={hint}
        control={(
          <Toggle
            checked={status.enabled && usable}
            disabled={!usable}
            onChange={(enabled) => void setEnabled(enabled)}
            label={t("settings.ai.sync")}
          />
        )}
      />
      {status.enabled && status.drive === "ready" && <PairingCodeRow />}
      {status.enabled && status.drive === "needsPairing" && <PairRow onPaired={refresh} />}
      {status.enabled && (status.drive === "ready" || status.drive === "needsPairing") && (
        <StartOverRow onDone={refresh} />
      )}
    </SettingsGroup>
  );
}

/** Shows this device's pairing code, only when asked. */
function PairingCodeRow() {
  const { t } = useTranslation();
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const reveal = async () => {
    try {
      setCode(await invoke<string>("ai_config_sync_pairing_code"));
    } catch {
      setCode(null);
    }
  };

  const copy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // The code stays on screen to copy by hand.
    }
  };

  if (!code) {
    return (
      <Row
        title={t("settings.ai.pairingCode")}
        hint={t("settings.ai.pairingCodeHint")}
        control={(
          <Button variant="secondary" size="sm" onClick={() => void reveal()}>
            {t("settings.ai.pairingCodeShow")}
          </Button>
        )}
      />
    );
  }
  return (
    <Row
      stacked
      title={t("settings.ai.pairingCode")}
      hint={t("settings.ai.pairingCodeSecret")}
      control={(
        <div className="flex items-center gap-2">
          <code
            className="min-w-0 flex-1 select-all break-all font-mono text-callout text-text-primary"
            data-testid="ai-sync-pairing-code"
          >
            {code}
          </code>
          <Button variant="secondary" size="sm" onClick={() => void copy()}>
            {copied ? t("settings.ai.pairingCodeCopied") : t("settings.ai.pairingCodeCopy")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setCode(null)}>
            {t("settings.ai.pairingCodeHide")}
          </Button>
        </div>
      )}
    />
  );
}

/** Takes the pairing code from a device that already syncs. */
function PairRow({ onPaired }: { onPaired: () => Promise<void> }) {
  const { t } = useTranslation();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pair = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke("ai_config_sync_pair", { code });
      setCode("");
      await onPaired();
    } catch (cause) {
      const message = String(cause);
      setError(
        message.includes("PAIRING_CODE_INVALID") || message.includes("PAIRING_CODE_WRONG")
          ? t("settings.ai.pairWrong")
          : t("settings.ai.pairFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      stacked
      title={t("settings.ai.pair")}
      hint={error ?? t("settings.ai.pairHint")}
      control={(
        <div className="flex items-center gap-2">
          <Input
            className="min-w-0 flex-1 font-mono"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder={t("settings.ai.pairPlaceholder")}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            aria-label={t("settings.ai.pair")}
            data-testid="ai-sync-pair-input"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={busy || code.trim().length < 40}
            onClick={() => void pair()}
          >
            {t("settings.ai.pairButton")}
          </Button>
        </div>
      )}
    />
  );
}

/**
 * A new pairing code for everything: when no device with the code is left,
 * or one was given away. Asks once more before it does it.
 */
function StartOverRow({ onDone }: { onDone: () => Promise<void> }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const startOver = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await invoke("ai_config_sync_start_over");
      setConfirming(false);
      await onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      title={t("settings.ai.startOver")}
      hint={failed
        ? t("settings.ai.pairFailed")
        : confirming ? t("settings.ai.startOverConfirm") : t("settings.ai.startOverHint")}
      control={confirming
        ? (
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
              {t("settings.ai.startOverCancel")}
            </Button>
            <Button variant="primary" size="sm" onClick={() => void startOver()} disabled={busy}>
              {t("settings.ai.startOverYes")}
            </Button>
          </div>
        )
        : (
          <Button variant="secondary" size="sm" onClick={() => setConfirming(true)}>
            {t("settings.ai.startOverButton")}
          </Button>
        )}
    />
  );
}
