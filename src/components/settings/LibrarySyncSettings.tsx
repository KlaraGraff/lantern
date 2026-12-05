import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FolderOpen, Loader2, Monitor, Smartphone, Laptop, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Toggle from "../ui/Toggle";
import Select from "../ui/Select";
import { platform } from "../../services/platform";
import { SETTINGS_ROW_TEXT, SETTINGS_ROW, ROW_CONTROL_WIDTH, type SettingsProps } from "./types";
import { CELLULAR_CONSENT_SETTING_KEY, type CellularDownloadConsent } from "../../hooks/useBooks";
import { createSettingsSaveFeedback, runSettingsSave } from "./settings-save-feedback";
import { syncDataView, type UploadPausedReason } from "./sync-upload-status";

interface PeerInfo {
  device_uuid: string;
  name: string;
  platform: string;
  app_version: string;
  max_event_schema: number;
  newer_than_this?: boolean;
  older_than_this?: boolean;
  snapshot_problem?: "waiting" | "unreadable" | "too_large" | null;
  snapshot_problem_since?: number | null;
  last_seen: number;
  pending_events: number;
  /** Synced through the other channel and relayed here: removing it would not hold. */
  relayed?: boolean;
}

interface SyncStatus {
  enabled: boolean;
  available: boolean;
  sync_enabled: boolean;
  shared_dir: string | null;
  device_uuid: string;
  device_name: string;
  peers: PeerInfo[];
  pending_events: number;
  last_replay_at: number | null;
  upload_paused?: UploadPausedReason | null;
  sync_data_bytes?: number | null;
  sync_data_limit_bytes?: number;
  /** The channels sync runs through: iCloud, the cloud drive, or both. */
  channels?: ("icloud" | "webdav")[];
  /** Devices that left this iCloud folder for the cloud drive. */
  moved_peers?: MovedPeer[];
}

interface MovedPeer {
  device_uuid: string;
  name: string;
  platform: string;
  moved_to: string;
  moved_at: number;
}

interface SyncNowResult {
  outbox_flushed: number;
  snapshots_applied: number;
  events_applied: number;
  peers_seen: number;
}

interface SyncCompactResult {
  events_folded: number;
  snapshot_written: boolean;
  bytes_freed: number;
}

interface SyncDisableProgress {
  phase: "preparing" | "downloading" | "copying" | "skipped" | "done";
  copied: number;
  total: number;
  current: string | null;
}

function formatRelative(ts: number | null, now: number): string {
  if (ts == null) return "—";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function platformIcon(platform: string) {
  if (platform === "ios") return Smartphone;
  if (platform === "macos") return Laptop;
  return Monitor;
}

function progressPercent(progress: SyncDisableProgress): number {
  if (progress.total <= 0) return progress.phase === "done" ? 100 : 0;
  return Math.min(100, Math.round((progress.copied / progress.total) * 100));
}

function syncErrorMessage(error: unknown, t: (key: string) => string): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = Object.keys({
    SYNC_FOLDER_NOT_CONFIGURED: true,
    SYNC_FOLDER_NOT_FOUND: true,
    ICLOUD_DRIVE_UNAVAILABLE: true,
    SYNC_FOLDER_NOT_WRITABLE: true,
  }).find((candidate) => message.includes(candidate));
  return code ? t(`settings.librarySync.error.${code}`) : t("settings.librarySync.error.unknown");
}

/// Errors the user can clear outside Lantern — turn iCloud Drive on, restore
/// the folder, fix its permissions — and then get somewhere by trying again.
function isRetryableSyncError(error: string | null): boolean {
  return (
    error?.includes("SYNC_FOLDER_NOT_FOUND") ||
    error?.includes("SYNC_FOLDER_NOT_WRITABLE") ||
    error?.includes("ICLOUD_DRIVE_UNAVAILABLE") ||
    false
  );
}

const CELLULAR_CONSENT_OPTIONS: readonly CellularDownloadConsent[] = ["ask", "allow", "deny"];

export default function LibrarySyncSettings({ settings, save, showSavedToast }: SettingsProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"enable" | "disable" | null>(null);
  // Tracks the toggle action that returned an error so the Retry
  // button can re-invoke it. Without this, after a failed enable
  // that committed the marker, the next toggle click would open the
  // Disable flow (because `sync_enabled` is now true), leaving
  // the user with no UI path to finish the half-completed enable.
  const [lastFailedAction, setLastFailedAction] = useState<"enable" | "disable" | null>(null);
  // Peer the user clicked the trash icon on; opens a confirmation
  // modal until cleared (cancel) or acted on (remove).
  const [pendingRemoval, setPendingRemoval] = useState<PeerInfo | null>(null);
  // Tick once a minute so "Last seen 2m ago" stays fresh while the modal
  // is open. Cheap; the component re-renders are bounded.
  const [now, setNow] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [disableProgress, setDisableProgress] = useState<SyncDisableProgress | null>(null);

  const refresh = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const next = await invoke<SyncStatus>("sync_status");
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    const unProgress = listen<{ applied: number; total: number }>("sync-progress", () => setSyncing(true));
    const unDone = listen("sync-initial-tick-done", () => {
      setSyncing(false);
      refresh();
    });
    const unStatusChanged = listen("sync-status-changed", () => refresh());
    // The cloud-drive block below can move this device off iCloud.
    const unRemoteStatus = listen("remote-sync-status", () => refresh());
    const unDisableProgress = listen<SyncDisableProgress>("sync-disable-progress", (e) => {
      setDisableProgress(e.payload);
    });
    return () => {
      unProgress.then((fn) => fn());
      unDone.then((fn) => fn());
      unStatusChanged.then((fn) => fn());
      unRemoteStatus.then((fn) => fn());
      unDisableProgress.then((fn) => fn());
    };
  }, [refresh]);

  useEffect(() => {
    refresh();
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, [refresh]);

  // On iCloud, not merely on: an Apple device may sync through the cloud
  // drive alone, or through both (docs/impls/sync-channel-switches.md).
  const channels = status?.channels ?? [];
  const onDrive = channels.includes("webdav");
  const onDriveAlone = onDrive && !channels.includes("icloud");
  const syncOn = (status?.sync_enabled ?? false) && !onDriveAlone;
  const movedPeers = syncOn ? status?.moved_peers ?? [] : [];

  const onToggleClick = () => {
    if (!status) return;
    // Action mirrors the rendered toggle, which reflects persisted
    // intent (`sync_enabled`) not runtime state (`enabled`).
    // Using `enabled` here meant a queue-only/offline session showed
    // the toggle as on but opened the Enable flow on click.
    setConfirm(syncOn ? "disable" : "enable");
  };

  const revealSharedDirectory = async () => {
    setError(null);
    try {
      await invoke("sync_reveal_folder");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runToggle = async (action: "enable" | "disable") => {
    setBusy(true);
    setError(null);
    try {
      const minDelay = new Promise((r) => setTimeout(r, 1500));
      if (action === "disable") {
        setDisableProgress({ phase: "preparing", copied: 0, total: 0, current: null });
        // With the drive on too, this device keeps the drive alone.
        await Promise.all([invoke(onDrive ? "remote_sync_leave_icloud" : "sync_disable"), minDelay]);
      } else if (onDriveAlone) {
        // Join iCloud and keep the drive: books come back from the drive
        // folder and move into iCloud; this device then relays.
        setDisableProgress({ phase: "preparing", copied: 0, total: 0, current: null });
        await Promise.all([invoke("remote_sync_add_icloud"), minDelay]);
      } else {
        await Promise.all([invoke("sync_enable"), minDelay]);
      }
      setLastFailedAction(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLastFailedAction(action);
    } finally {
      // Always refresh — sync_enable's Phase 2 may have committed
      // the marker before erroring on the binary move, so a failed
      // call can still flip the durable "sync on" state. Without
      // refreshing here the toggle would lie about reality and the
      // user wouldn't see they can retry to finish the move.
      await refresh();
      setDisableProgress(null);
      setBusy(false);
    }
  };

  const onConfirmToggle = async () => {
    const action = confirm;
    setConfirm(null);
    if (!action) return;
    await runToggle(action);
  };

  const onRetry = async () => {
    if (lastFailedAction) {
      // Re-invoke the operation that errored. `sync_enable` is
      // idempotent — the early `engine_snapshot()` guard returns
      // None after a failed move (engine wasn't stored), so we
      // re-enter Phase 1, then Phase 2 skips the already-done
      // small-file writes (idempotent) and retries the move.
      // Same shape for `sync_disable`.
      await runToggle(lastFailedAction);
    } else {
      // No tracked action — just clear the error and pull fresh
      // status so the user can decide what to do next.
      setError(null);
      await refresh();
    }
  };

  const onSyncNow = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke<SyncNowResult>("sync_now");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onConfirmRemovePeer = async () => {
    const peer = pendingRemoval;
    setPendingRemoval(null);
    if (!peer) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("sync_remove_peer", { deviceUuid: peer.device_uuid });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onCompact = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke<SyncCompactResult>("sync_compact");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Two orthogonal states surfaced by the backend:
  //  - `sync_enabled` is the user's durable intent ("sync is on
  //    for this install"). This drives the Toggle and the visibility
  //    of the "Other devices" / actions sections — if the user said
  //    they want sync, those affordances should stay put even when
  //    the engine happens to be paused this session.
  //  - `enabled` is the per-session runtime state ("engine + watcher
  //    booted in this process"). False during a queue-only session
  //    (iCloud unreachable at launch); new writes still persist into
  //    `_pending_publish` and drain on the next successful boot.
  // Splitting the two keeps a user with sync on but iCloud temporarily
  // offline from seeing the toggle flip itself off — and from being
  // re-offered `sync_enable` as if they never turned it on.
  const engineRunning = status?.enabled ?? false;
  const available = status?.available ?? false;
  const peers = status?.peers ?? [];
  const dataView = syncDataView(status ?? { pending_events: 0 }, t);
  const initialStatusLoading = loadingStatus && !status;
  const disableProgressValue = disableProgress ? progressPercent(disableProgress) : 0;
  // D-016. Absent settings row reads the same as an explicit "ask" — the
  // backend's `CellularConsent::from_stored` treats anything but "allow"/
  // "deny" as unset, and this mirrors that on the display side.
  const cellularConsent =
    (settings[CELLULAR_CONSENT_SETTING_KEY] as CellularDownloadConsent | undefined) ?? "ask";
  const saveFeedbackRef = useRef(createSettingsSaveFeedback());
  const saveCellularConsent = (value: string) => runSettingsSave(
    saveFeedbackRef.current,
    [CELLULAR_CONSENT_SETTING_KEY],
    () => save(CELLULAR_CONSENT_SETTING_KEY, value),
    () => showSavedToast(t("readerSettings.scope.actionFailed")),
    () => showSavedToast(),
  );

  return (
    <>
      <div>
        {/* The folder is Lantern's own and cannot be moved, so this row
            reports rather than offers. The button is the whole reason the
            path is still worth showing: it is the answer to "where are my
            books", which is what the folder picker used to answer by
            accident. Take the button away and the row is a container path
            nobody can act on — on iOS that is forty characters of
            `/private/var/mobile/Containers/…` that would blow the row open
            to say nothing. So the whole row goes with the button, not just
            the button. Screen 19 of the mockup has no folder row at all. */}
        {platform.hasFileReveal && !onDriveAlone && (
          <>
            <div className={SETTINGS_ROW}>
              <div className={SETTINGS_ROW_TEXT}>
                <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
                  {t("settings.librarySync.folder")}
                </p>
                <p className="text-caption text-text-muted mt-0.5 truncate" title={status?.shared_dir ?? undefined}>
                  {status?.shared_dir ?? t("settings.librarySync.folderPending")}
                </p>
              </div>
              <button
                type="button"
                onClick={revealSharedDirectory}
                disabled={!status?.shared_dir}
                className="shrink-0 flex items-center gap-1.5 text-body font-medium text-accent-text hover:bg-accent-bg rounded-md px-2.5 py-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <FolderOpen size={14} />
                {t("settings.librarySync.openLocation")}
              </button>
            </div>
            <div className="settings-divider h-px bg-border-light" />
          </>
        )}
        {/* Sync toggle */}
        <div className={SETTINGS_ROW}>
          {busy || initialStatusLoading ? (
            <div className="flex items-center gap-2">
              <Loader2 size={16} className="text-text-muted animate-spin" />
              <p className="text-body text-text-muted">
                {t("settings.librarySync.working")}
              </p>
            </div>
          ) : (
            <>
              {/* `min-w-0 flex-1` because the sub-line is a sentence, not a
                  label: at 390px 「已暂停 — iCloud 当前不可用…」 wraps to two
                  lines, and without this the flex row would rather crush the
                  Toggle than let the text wrap. */}
              <div className="min-w-0 flex-1">
                <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
                  {t("settings.librarySync.toggleIcloud")}
                </p>
                <p className="text-caption text-text-muted mt-0.5 leading-[1.45]">
                  {!available
                    ? t("settings.librarySync.defaultFolderHint")
                    : syncOn && !engineRunning
                      ? t("settings.librarySync.paused")
                      : onDriveAlone
                      ? t("settings.librarySync.toggleSubOnDrive")
                      : t("settings.librarySync.toggleSub")}
                </p>
              </div>
              <Toggle
                label={t("settings.librarySync.toggleIcloud")}
                checked={syncOn}
                onChange={onToggleClick}
                disabled={busy || initialStatusLoading}
              />
            </>
          )}
        </div>

        {/* Apple devices that moved to the cloud drive: say where they went,
            since they no longer show as devices here. */}
        {movedPeers.map((peer) => (
          <div key={peer.device_uuid} role="status" className="my-3 flex items-start gap-3 rounded-md bg-bg-muted px-3 py-2.5">
            <p className="min-w-0 flex-1 text-body leading-[1.6] text-text-secondary">
              {t("settings.librarySync.peerMovedToDrive", { name: peer.name })}
            </p>
            <button
              type="button"
              onClick={() => setPendingRemoval({
                device_uuid: peer.device_uuid,
                name: peer.name,
                platform: peer.platform,
                app_version: "",
                max_event_schema: 0,
                last_seen: peer.moved_at,
                pending_events: 0,
              })}
              disabled={busy}
              aria-label={t("settings.librarySync.removeDevice")}
              title={t("settings.librarySync.removeDevice")}
              className="shrink-0 flex items-center justify-center rounded-lg p-1 -m-1 touch:m-0 touch:size-11 touch:p-0 text-text-muted hover:text-danger-text disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}

        {/* This device's sync data: its size against the snapshot limit, and
            why uploads are held back when they are. Only here — no banner,
            no badge elsewhere (package 11). */}
        {syncOn && status && (dataView.size || dataView.paused) && (
          <>
            <div className="settings-divider h-px bg-border-light" />
            {dataView.paused && (
              <div role="status" className="my-3 rounded-md bg-warning/10 px-3 py-2.5">
                <p className="text-body leading-[1.6] text-warning">{dataView.paused}</p>
                {dataView.pending && (
                  <p className="text-caption text-text-muted mt-1">{dataView.pending}</p>
                )}
              </div>
            )}
            {dataView.size && (
              <div className={SETTINGS_ROW}>
                <p className="min-w-0 text-callout font-medium text-text-primary tracking-[-0.15px]">
                  {t("settings.librarySync.dataSize")}
                </p>
                <p className="shrink-0 text-body text-text-muted tabular-nums">{dataView.size}</p>
              </div>
            )}
          </>
        )}

        {/* Other devices — visible whenever the user has sync on,
            including queue-only sessions where the engine hasn't
            booted this launch. The peer list reads from manifest
            files on disk, not from the running engine, so it's still
            meaningful offline. The empty state still renders so a
            single-device user understands why the list is empty. */}
        {syncOn && (
          <>
            <div className="settings-divider h-px bg-border-light" />
            <div className="pt-4 pb-2">
              <p className="text-caption font-semibold text-text-muted tracking-[0.6px]">
                {t("settings.librarySync.otherDevices").toUpperCase()}
              </p>
              {peers.length === 0 ? (
                <p className="text-caption text-text-muted mt-2 leading-[1.5]">
                  {t("settings.librarySync.noPeers")}
                </p>
              ) : (
                <div className="flex flex-col gap-2 mt-3">
                  {peers.map((p) => {
                    const Icon = platformIcon(p.platform);
                    return (
                      <div
                        key={p.device_uuid}
                        className="flex items-center gap-3 bg-bg-muted rounded-[var(--radius-field)] px-3 py-2.5"
                      >
                        <Icon size={16} className="text-text-muted shrink-0" />
                        <div className="flex-1 min-w-0">
                          <p className="text-body font-medium text-text-primary truncate">
                            {p.name}
                          </p>
                          <p className="text-caption text-text-muted">
                            {t("settings.librarySync.lastSeen", {
                              time: formatRelative(p.last_seen, now),
                            })}
                          </p>
                          {p.newer_than_this && (
                            <p className="text-caption text-warning">
                              {t("settings.librarySync.peerNewer", { version: p.app_version })}
                            </p>
                          )}
                          {p.snapshot_problem === "waiting" && (
                            <p className="text-caption text-text-muted">
                              {t("settings.librarySync.peerSnapshotWaiting")}
                            </p>
                          )}
                          {p.snapshot_problem === "unreadable" && (
                            <p className="text-caption text-warning">
                              {t("settings.librarySync.peerSnapshotUnreadable")}
                            </p>
                          )}
                          {p.snapshot_problem === "too_large" && (
                            <p className="text-caption text-warning">
                              {t("settings.librarySync.peerSnapshotTooLarge")}
                            </p>
                          )}
                          {p.older_than_this && (
                            <p className="text-caption text-warning">
                              {t("settings.librarySync.peerOlder", { version: p.app_version })}
                            </p>
                          )}
                        </div>
                        {p.pending_events > 0 && (
                          <span className="text-caption font-medium text-text-muted bg-white dark:bg-bg-surface rounded-full px-2 py-0.5">
                            {p.pending_events}
                          </span>
                        )}
                        {!p.relayed && (
                          <button
                            type="button"
                            onClick={() => setPendingRemoval(p)}
                            disabled={busy}
                            aria-label={t("settings.librarySync.removeDevice")}
                            title={t("settings.librarySync.removeDevice")}
                            className="shrink-0 flex items-center justify-center rounded-lg p-1 -m-1 touch:m-0 touch:size-11 touch:p-0 text-text-muted hover:text-danger-text disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="settings-divider h-px bg-border-light mt-3" />

            {/* Actions row. Sync now / Compact log both require the
                engine to be running this session — disable them when
                we're in queue-only mode so the user isn't confused by
                an error toast. The "Last sync" caption still renders
                whatever the backend reports. */}
            {/* Two verbs and a timestamp. Side by side they need ~330px of
                the 358px a 390px phone leaves after the page gutters, and the
                timestamp is the piece that loses — it would be the thing that
                truncates, and "上次同步 2 分…" is worse than useless. Stacked
                below `md:` instead. Width, not pointer type: a desktop window
                dragged narrow has the same problem. */}
            <div className="flex flex-col items-start gap-1 md:flex-row md:items-center md:justify-between md:gap-4 pt-4 pb-2">
              <div className="flex items-center gap-4">
                <button
                  type="button"
                  onClick={syncing ? () => invoke("sync_cancel") : onSyncNow}
                  disabled={(!syncing && busy) || !engineRunning}
                  title={!engineRunning ? t("settings.librarySync.paused") : undefined}
                  className="inline-flex items-center touch:min-h-11 text-body font-medium text-accent-text hover:underline disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {syncing ? t("settings.librarySync.cancelSync") : t("settings.librarySync.syncNow")}
                </button>
                <button
                  type="button"
                  onClick={onCompact}
                  disabled={busy || !engineRunning}
                  title={!engineRunning ? t("settings.librarySync.paused") : undefined}
                  className="inline-flex items-center touch:min-h-11 text-body font-medium text-accent-text hover:underline disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {t("settings.librarySync.compact")}
                </button>
              </div>
              <p className="text-caption text-text-muted">
                {t("settings.librarySync.lastSyncAt", {
                  time: formatRelative(status?.last_replay_at ?? null, now),
                })}
              </p>
            </div>
          </>
        )}

        {/* Notes — always visible. */}
        <p className="settings-footnote">{t("settings.librarySync.footnote")}</p>

        {/* D-016 — the remembered cellular-download answer, and the only
            place to change it back once given. Gated on `hasCellularReachability`
            (D-005: a named capability, not a platform check) — it answers a
            question ("cellular or Wi-Fi") that only has an answer on a
            device with a cellular radio, so it stays off a build with no
            reachability read at all rather than showing a control that can
            never do anything but sit on "ask". */}
        {platform.hasCellularReachability && (
          <>
            <div className="settings-divider h-px bg-border-light mt-4" />
            <div className={SETTINGS_ROW}>
              <div className="min-w-0 flex-1">
                <p className="text-callout font-medium text-text-primary tracking-[-0.15px]">
                  {t("settings.library.cellularConsent.label")}
                </p>
                <p className="text-caption text-text-muted mt-0.5 leading-[1.45]">
                  {t("settings.library.cellularConsent.hint")}
                </p>
              </div>
              <Select
                className={ROW_CONTROL_WIDTH}
                value={cellularConsent}
                onChange={(value) => { void saveCellularConsent(value); }}
                options={CELLULAR_CONSENT_OPTIONS.map((option) => ({
                  value: option,
                  label: t(`settings.library.cellularConsent.${option}`),
                }))}
              />
            </div>
          </>
        )}

        {/* Error. Every one of these messages is a full sentence of
            instructions — 「先在 iPhone 上打开一次 Lantern…」 is three lines at
            390px. Beside it, Retry squeezes the sentence into a column;
            beneath it, both are readable. */}
        {error && (
          <div className="flex flex-col items-start gap-1 md:flex-row md:items-center md:justify-between bg-danger-bg border border-danger-border rounded-lg px-3.5 py-2 mt-3">
            <span className="text-caption text-danger-text leading-[1.45]">
              {syncErrorMessage(error, t)}
            </span>
            {isRetryableSyncError(error) && (
              <button
                type="button"
                disabled={busy}
                className="inline-flex items-center touch:min-h-11 text-caption font-medium text-danger-text underline cursor-pointer md:ml-2 shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={onRetry}
              >
                {t("settings.ai.retry")}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Remove-device confirmation. Mirrors iOS's destructive alert
          copy so the cross-platform UX matches. */}
      {pendingRemoval && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay p-4">
          <div className="bg-bg-surface rounded-xl shadow-lg w-[min(400px,100%)] max-h-[calc(100dvh-2rem)] overflow-y-auto p-6">
            <h3 className="text-title font-semibold text-text-primary mb-2">
              {t("settings.librarySync.removeDeviceTitle", { name: pendingRemoval.name })}
            </h3>
            <p className="text-callout text-text-secondary leading-5 mb-6">
              {t("settings.librarySync.removeDeviceBody")}
            </p>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" size="md" className="touch:h-11" onClick={() => setPendingRemoval(null)}>
                {t("common.cancel")}
              </Button>
              <button
                type="button"
                onClick={onConfirmRemovePeer}
                className="inline-flex items-center touch:min-h-11 bg-danger hover:bg-danger-hover text-on-danger text-callout font-medium rounded-md px-4 py-2 cursor-pointer"
              >
                {t("settings.librarySync.remove")}
              </button>
            </div>
          </div>
        </div>
      )}

      {disableProgress && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay p-4">
          <div className="bg-bg-surface rounded-xl shadow-lg w-[min(420px,100%)] max-h-[calc(100dvh-2rem)] overflow-y-auto p-6">
            <div className="flex items-center gap-3 mb-4">
              <Loader2 size={18} className="text-accent-text animate-spin" />
              <h3 className="text-title font-semibold text-text-primary">
                {t("settings.librarySync.copyingTitle")}
              </h3>
            </div>
            <p className="text-callout text-text-secondary leading-5 mb-5">
              {t("settings.librarySync.copyingMsg")}
            </p>
            <div className="flex items-center justify-between mb-2">
              <p className="text-caption font-medium text-text-primary">
                {t(`settings.librarySync.copyPhase.${disableProgress.phase}`)}
              </p>
              <p className="text-caption text-text-muted">
                {disableProgress.total > 0
                  ? t("settings.librarySync.copyingCount", {
                    copied: disableProgress.copied,
                    total: disableProgress.total,
                  })
                  : t("settings.librarySync.working")}
              </p>
            </div>
            <div className="h-2 rounded-full bg-bg-muted overflow-hidden">
              <div
                className="h-full bg-accent transition-[width] duration-200"
                style={{ width: `${disableProgress.total > 0 ? disableProgressValue : 12}%` }}
              />
            </div>
            {disableProgress.current && (
              <p className="text-caption text-text-muted truncate mt-3">
                {disableProgress.current}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Confirmation dialog — same shape as the legacy iCloud one so
          the UX is identical at the point of decision. */}
      {confirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay p-4">
          <div className="bg-bg-surface rounded-xl shadow-lg w-[min(400px,100%)] max-h-[calc(100dvh-2rem)] overflow-y-auto p-6">
            <h3 className="text-title font-semibold text-text-primary mb-2">
              {confirm === "enable"
                ? t(onDriveAlone ? "settings.librarySync.confirmAddIcloud" : "settings.librarySync.confirmEnable")
                : t(onDrive ? "settings.librarySync.confirmLeaveIcloud" : "settings.librarySync.confirmDisable")}
            </h3>
            <p className="text-callout text-text-secondary leading-5 mb-6">
              {confirm === "enable"
                ? t(onDriveAlone ? "settings.librarySync.confirmAddIcloudMsg" : "settings.librarySync.confirmEnableMsg")
                : t(onDrive ? "settings.librarySync.confirmLeaveIcloudMsg" : "settings.librarySync.confirmDisableMsg")}
            </p>
            <div className="flex justify-end gap-3">
              <Button variant="ghost" size="md" className="touch:h-11" onClick={() => setConfirm(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="primary" size="md" className="touch:h-11" onClick={onConfirmToggle}>
                {confirm === "enable"
                  ? t("settings.librarySync.confirmEnableCta")
                  : t("settings.librarySync.confirmDisableCta")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
