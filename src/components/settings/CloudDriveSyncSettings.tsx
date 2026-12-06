import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Trash2 } from "../icons.ts";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Input from "../ui/Input";
import Segmented from "../ui/Segmented";
import Toggle from "../ui/Toggle";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { useUnsavedForm } from "./unsaved-forms";
import { cleanText } from "../../utils/cleanInput";
import { ROW_CONTROL_WIDTH } from "./types";
import { platform } from "../../services/platform";
import {
  cloudSyncNotices,
  remoteErrorKey,
  unreadablePeers,
  type CloudProvider,
  type RemoteSyncView,
} from "./cloud-sync-status";
import Spinner from "../ui/Spinner";

interface PeerInfo {
  device_uuid: string;
  name: string;
  platform: string;
  app_version: string;
  last_seen: number;
  newer_than_this?: boolean;
  /** Synced through the other channel and relayed here: removing it would not hold. */
  relayed?: boolean;
}

interface SyncStatusLite {
  peers: PeerInfo[];
  /** The channels sync runs through: iCloud, the drive, or both. */
  channels?: ("icloud" | "webdav")[];
}

interface Props {
  /**
   * Show the cloud drive as a switch beside iCloud (macOS, iOS). Off on
   * Windows, where the drive is the only channel and the block is the whole
   * story (docs/impls/sync-channel-switches.md).
   */
  switchRow?: boolean;
}

/** Refresh while the pane is open, in case no pass event arrives (offline). */
const REFRESH_MS = 30_000;

/**
 * 网盘同步 (Windows, and beside iCloud on macOS and iOS; Android later): sign
 * in to 坚果云 or another WebDAV server, and see and act on what the transfer
 * reports. On an Apple device it is a switch: turning it on opens the sign-in
 * rows, and signing in while iCloud is on keeps iCloud and relays between the
 * two (docs/impls/sync-channel-switches.md). The transfer's rules
 * and what this screen owes them are in docs/impls/webdav-transport.md
 * ("Wiring conventions"): held deletions, own-file conflicts and files that
 * cannot sync are each shown with the one action that resolves them.
 */
export default function CloudDriveSyncSettings({ switchRow = false }: Props) {
  const { t } = useTranslation();
  const [view, setView] = useState<RemoteSyncView | null>(null);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<PeerInfo | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** The switch is on but this device has not signed in yet. */
  const [formOpen, setFormOpen] = useState(false);
  const [icloudOn, setIcloudOn] = useState(false);

  const [provider, setProvider] = useState<CloudProvider>("nutstore");
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const refresh = useCallback(async () => {
    try {
      const next = await invoke<RemoteSyncView>("remote_sync_status");
      setView(next);
      if (next.signed_in || switchRow) {
        const status = await invoke<SyncStatusLite>("sync_status");
        setPeers(next.signed_in ? status.peers : []);
        setIcloudOn(status.channels?.includes("icloud") ?? false);
      } else {
        setPeers([]);
      }
      setNow(Date.now());
    } catch (err) {
      setError(String(err));
    }
  }, [switchRow]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    const unlisten = listen("remote-sync-status", () => void refresh());
    // iCloud turned on or off in the block above changes what signing in does.
    const unlistenSync = listen("sync-status-changed", () => void refresh());
    const unlistenTick = listen("sync-initial-tick-done", () => void refresh());
    return () => {
      window.clearInterval(timer);
      void unlisten.then((stop) => stop());
      void unlistenSync.then((stop) => stop());
      void unlistenTick.then((stop) => stop());
    };
  }, [refresh]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(String(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  // Signing in while iCloud is on keeps it: this device relays between the
  // two.
  const keepsIcloud = switchRow && icloudOn;

  const signIn = async () => {
    let connected = false;
    await run(async () => {
      await invoke("remote_sync_enable", {
        provider,
        serverUrl: cleanText(serverUrl),
        username: cleanText(username),
        password: cleanText(password),
        keepIcloud: keepsIcloud,
      });
      connected = true;
      setPassword("");
      setFormOpen(false);
    });
    return connected;
  };

  const signOut = () => {
    setConfirmSignOut(false);
    return run(() => invoke("remote_sync_disable"));
  };

  const removePeer = () => {
    const peer = pendingRemoval;
    setPendingRemoval(null);
    if (!peer) return;
    const deleteUnreadable = unreadablePeers(view?.status ?? null).has(peer.device_uuid);
    return run(() => invoke("sync_remove_peer", { deviceUuid: peer.device_uuid, deleteUnreadable }));
  };

  const errorNotice = error && (
    <SettingsNotice tone="danger">
      <p className="text-body">{t(remoteErrorKey(error))}</p>
    </SettingsNotice>
  );

  const switchOn = Boolean(view?.signed_in) || formOpen;
  const onSwitch = (next: boolean) => {
    if (next) {
      setFormOpen(true);
    } else if (view?.signed_in) {
      setConfirmSignOut(true);
    } else {
      setFormOpen(false);
      setError(null);
    }
  };
  const switchBlock = switchRow && (
    <SettingsGroup>
      <SettingsRow
        title={t("settings.cloudSync.switchTitle")}
        hint={t("settings.cloudSync.switchHint")}
        control={
          <Toggle
            label={t("settings.cloudSync.switchTitle")}
            checked={switchOn}
            onChange={onSwitch}
            disabled={busy || !view}
          />
        }
      />
    </SettingsGroup>
  );

  // Address, account and password only count together, so the form keeps
  // its 连接 — and leaving settings with something typed into it asks first.
  const formShown = Boolean(view && !view.signed_in && (!switchRow || formOpen));
  const canSubmit = !busy && cleanText(username) !== "" && cleanText(password) !== ""
    && (provider === "nutstore" || cleanText(serverUrl) !== "");
  useUnsavedForm(formShown && (cleanText(serverUrl) || cleanText(username) || password) ? {
    name: t(provider === "nutstore" ? "settings.cloudSync.providerNutstore" : "settings.cloudSync.providerWebdav"),
    canSave: canSubmit,
    saveLabel: t("settings.cloudSync.connect"),
    save: signIn,
    discard: () => {
      setServerUrl("");
      setUsername("");
      setPassword("");
    },
  } : null);

  if (!view) {
    if (switchRow) return switchBlock;
    return (
      <div className="flex items-center gap-2 py-3 text-body text-text-muted">
        <Spinner size="md" />
        {t("settings.cloudSync.loading")}
      </div>
    );
  }

  if (!view.signed_in) {
    if (switchRow && !formOpen) return switchBlock;
    return (
      <>
      {switchBlock}
      <SettingsGroup footnote={t("settings.cloudSync.signedOutFootnote")}>
        {errorNotice}
        {keepsIcloud && (
          <SettingsNotice tone="neutral">
            <p className="text-body">{t("settings.cloudSync.alongsideIcloud")}</p>
          </SettingsNotice>
        )}
        <SettingsRow
          title={t("settings.cloudSync.provider")}
          control={
            <Segmented<CloudProvider>
              label={t("settings.cloudSync.provider")}
              value={provider}
              onChange={setProvider}
              options={[
                { value: "nutstore", label: t("settings.cloudSync.providerNutstore") },
                { value: "webdav", label: t("settings.cloudSync.providerWebdav") },
              ]}
            />
          }
        />
        {provider === "webdav" && (
          <SettingsRow
            title={t("settings.cloudSync.server")}
            hint={t("settings.cloudSync.serverHint")}
            control={
              <Input
                className={ROW_CONTROL_WIDTH}
                value={serverUrl}
                placeholder="https://"
                onChange={(event) => setServerUrl(event.target.value)}
                aria-label={t("settings.cloudSync.server")}
              />
            }
          />
        )}
        <SettingsRow
          title={t("settings.cloudSync.account")}
          control={
            <Input
              className={ROW_CONTROL_WIDTH}
              value={username}
              autoComplete="username"
              onChange={(event) => setUsername(event.target.value)}
              aria-label={t("settings.cloudSync.account")}
            />
          }
        />
        <SettingsRow
          title={t(provider === "nutstore" ? "settings.cloudSync.appPassword" : "settings.cloudSync.password")}
          hint={provider === "nutstore" ? t("settings.cloudSync.appPasswordHint") : undefined}
          control={
            <Input
              className={ROW_CONTROL_WIDTH}
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(event) => setPassword(event.target.value)}
              aria-label={t("settings.cloudSync.password")}
            />
          }
        />
        <SettingsRow
          title={t("settings.cloudSync.connectTitle")}
          hint={t("settings.cloudSync.connectHint")}
          control={
            <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => void signIn()}>
              {busy ? t("settings.cloudSync.connecting") : t("settings.cloudSync.connect")}
            </Button>
          }
        />
      </SettingsGroup>
      </>
    );
  }

  const status = view.status;
  const notices = cloudSyncNotices(view, peers, now);
  const providerName =
    view.provider === "nutstore" ? t("settings.cloudSync.providerNutstore") : view.server_url ?? "";

  return (
    <>
      {switchBlock}
      <SettingsGroup footnote={t("settings.cloudSync.signedInFootnote")}>
        {errorNotice}
        {notices.map((notice) => (
          <SettingsNotice
            key={notice.key}
            tone={notice.tone}
            action={
              notice.action && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => run(() => invoke(notice.action!.command))}
                >
                  {t(notice.action.labelKey)}
                </Button>
              )
            }
          >
            <p className="text-body">{t(notice.key, notice.values)}</p>
          </SettingsNotice>
        ))}
        <SettingsRow
          title={t("settings.cloudSync.signedInAs", { provider: providerName })}
          hint={view.username ?? undefined}
          control={
            confirmSignOut ? (
              <div className="flex shrink-0 gap-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirmSignOut(false)}>
                  {t("settings.cloudSync.cancel")}
                </Button>
                <Button variant="primary" size="sm" disabled={busy} onClick={signOut}>
                  {t("settings.cloudSync.signOutConfirm")}
                </Button>
              </div>
            ) : (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirmSignOut(true)}>
                {t("settings.cloudSync.signOut")}
              </Button>
            )
          }
        >
          {confirmSignOut && <p className="settings-hint">{t("settings.cloudSync.signOutHint")}</p>}
        </SettingsRow>
        <SettingsRow
          title={t("settings.cloudSync.syncNow")}
          hint={
            status?.last_success_ms
              ? t("settings.cloudSync.lastSync", { time: relative(status.last_success_ms, now, t) })
              : t("settings.cloudSync.neverSynced")
          }
          control={
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !view.running}
              onClick={() => run(() => invoke("remote_sync_now"))}
            >
              {t("settings.cloudSync.syncNowButton")}
            </Button>
          }
        />
      </SettingsGroup>

      {/* A phone (package 10): books wait for Wi-Fi unless the reader says
          otherwise, and stay on the drive until opened. */}
      {platform.isMobile && (
        <SettingsGroup label={t("settings.cloudSync.booksGroup")}>
          <SettingsRow
            title={t("settings.cloudSync.booksOnMetered")}
            hint={
              view.metered && !view.books_on_metered
                ? t("settings.cloudSync.booksOnMeteredWaiting")
                : t("settings.cloudSync.booksOnMeteredHint")
            }
            control={
              <Toggle
                label={t("settings.cloudSync.booksOnMetered")}
                checked={Boolean(view.books_on_metered)}
                disabled={busy}
                onChange={(allowed) => run(() => invoke("remote_sync_set_books_on_metered", { allowed }))}
              />
            }
          />
          {view.books_on_demand && (
            <SettingsRow
              title={t("settings.cloudSync.booksOnDemand")}
              hint={
                (status?.remote_only_books ?? 0) > 0
                  ? t("settings.cloudSync.booksOnDrive", { count: status?.remote_only_books ?? 0 })
                  : undefined
              }
            />
          )}
        </SettingsGroup>
      )}

      {/* Alongside iCloud the devices are listed once, in the iCloud block:
          the drive's devices are relayed into that folder. */}
      {!view.alongside_icloud && <SettingsGroup label={t("settings.cloudSync.otherDevices")}>
        {peers.length === 0 ? (
          <SettingsRow title={t("settings.cloudSync.noPeers")} />
        ) : (
          peers.map((peer) =>
            pendingRemoval?.device_uuid === peer.device_uuid ? (
              <SettingsRow
                key={peer.device_uuid}
                title={t("settings.cloudSync.removeDeviceTitle", { name: peer.name })}
                hint={t(
                  unreadablePeers(status).has(peer.device_uuid)
                    ? "settings.cloudSync.removeDeviceUnreadableHint"
                    : "settings.cloudSync.removeDeviceHint",
                )}
                control={
                  <div className="flex shrink-0 gap-2">
                    <Button variant="ghost" size="sm" onClick={() => setPendingRemoval(null)}>
                      {t("settings.cloudSync.cancel")}
                    </Button>
                    <Button variant="primary" size="sm" disabled={busy} onClick={removePeer}>
                      {t("settings.cloudSync.removeDeviceConfirm")}
                    </Button>
                  </div>
                }
              />
            ) : (
              <SettingsRow
                key={peer.device_uuid}
                title={peer.name}
                hint={
                  peer.newer_than_this
                    ? t("settings.cloudSync.peerNewer", { version: peer.app_version })
                    : t("settings.cloudSync.lastSeen", { time: relative(peer.last_seen, now, t) })
                }
                control={
                  peer.relayed ? undefined : <Button
                    variant="icon"
                    size="sm"
                    disabled={busy || !view.running}
                    onClick={() => setPendingRemoval(peer)}
                    aria-label={t("settings.cloudSync.removeDevice")}
                    title={t("settings.cloudSync.removeDevice")}
                  >
                    <Trash2 size={14} />
                  </Button>
                }
              />
            ),
          )
        )}
      </SettingsGroup>}
    </>
  );
}

function relative(ms: number, now: number, t: (key: string, values?: Record<string, unknown>) => string): string {
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes < 1) return t("settings.cloudSync.justNow");
  if (minutes < 60) return t("settings.cloudSync.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("settings.cloudSync.hoursAgo", { count: hours });
  return t("settings.cloudSync.daysAgo", { count: Math.floor(hours / 24) });
}
