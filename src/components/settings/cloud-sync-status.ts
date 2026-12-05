/**
 * What the cloud-drive transfer reports, turned into the lines the settings
 * screen shows. Kept apart from the component so each rule has a unit test:
 * every state the transfer can stop in has a line, and the lines that need
 * the user carry the one action that resolves them.
 */

export type CloudProvider = "nutstore" | "webdav";

export interface RemoteStatus {
  passes: number;
  last_success_ms: number | null;
  last_error: string | null;
  failures_in_a_row: number;
  own_conflict: string | null;
  refused: [string, number][];
  failed: [string, string][];
  held_deletions: string[];
  remote_only_books: number;
  last_bytes_up: number;
  last_bytes_down: number;
  /** Relaying between iCloud and the drive: this device, or which one. */
  relay?: { active: boolean; by_name: string | null } | null;
}

export interface RemoteSyncView {
  signed_in: boolean;
  /** The drive runs alongside iCloud on this device (both switches on). */
  alongside_icloud?: boolean;
  provider: CloudProvider | null;
  server_url: string | null;
  username: string | null;
  running: boolean;
  status: RemoteStatus | null;
  /** The connection is metered (mobile data) right now. */
  metered?: boolean;
  /** 使用流量时也同步书籍, this device only. */
  books_on_metered?: boolean;
  /** Books stay on the drive until opened (a phone). */
  books_on_demand?: boolean;
}

export interface PeerLite {
  device_uuid: string;
  name: string;
}

export interface CloudNotice {
  /** i18n key of the sentence; also the React key. */
  key: string;
  values?: Record<string, unknown>;
  tone: "accent" | "ok" | "warn" | "danger" | "neutral";
  action?: { command: string; labelKey: string };
}

/** Failure codes that will not pass by trying the same file again. */
/** Mirrors `RemoteError::is_permanent` (src-tauri/src/sync/remote/store.rs). */
const PERMANENT_CODES = new Set(["too_large"]);

/** Codes of a failed pass, by what the user can do about them. */
const PASS_ERRORS: Record<string, string> = {
  offline: "settings.cloudSync.status.offline",
  throttled: "settings.cloudSync.status.throttled",
  auth: "settings.cloudSync.status.auth",
  storage_full: "settings.cloudSync.status.full",
};

export function cloudSyncNotices(view: RemoteSyncView, peers: PeerLite[], now: number): CloudNotice[] {
  const notices: CloudNotice[] = [];
  const status = view.status;
  if (!view.running || !status) {
    notices.push({ key: "settings.cloudSync.status.notRunning", tone: "warn" });
    return notices;
  }
  if (status.relay && !status.relay.active) {
    // Another Apple device carries the changes; this one leaves the drive
    // alone, so there is nothing else to report.
    notices.push({
      key: "settings.cloudSync.status.relayedBy",
      values: { name: status.relay.by_name ?? "" },
      tone: "neutral",
    });
    return notices;
  }

  if (status.own_conflict) {
    notices.push({
      key: "settings.cloudSync.status.ownConflict",
      tone: "danger",
      action: { command: "remote_sync_take_over", labelKey: "settings.cloudSync.takeOver" },
    });
  }
  if (status.held_deletions.length > 0) {
    notices.push({
      key: "settings.cloudSync.status.heldDeletions",
      values: { count: status.held_deletions.length },
      tone: "warn",
      action: { command: "remote_sync_confirm_deletions", labelKey: "settings.cloudSync.confirmDeletions" },
    });
  }

  const permanent = status.failed.filter(([, code]) => PERMANENT_CODES.has(code)).map(([path]) => path);
  const books = permanent.filter((path) => path.startsWith("books/") || path.startsWith("sources/"));
  if (permanent.length > 0) {
    notices.push({
      key: books.length === permanent.length ? "settings.cloudSync.status.booksCannotSync" : "settings.cloudSync.status.filesCannotSync",
      values: { count: permanent.length },
      tone: "warn",
      action: { command: "remote_sync_retry_failed", labelKey: "settings.cloudSync.retry" },
    });
  }
  const passing = status.failed.length - permanent.length;
  if (passing > 0) {
    notices.push({ key: "settings.cloudSync.status.filesRetrying", values: { count: passing }, tone: "neutral" });
  }

  // Another device's snapshot or log over the read cap: its data cannot
  // reach this device.
  const unreadable = unreadablePeers(status);
  for (const peer of peers) {
    if (unreadable.has(peer.device_uuid)) {
      notices.push({ key: "settings.cloudSync.status.peerUnreadable", values: { name: peer.name }, tone: "warn" });
    }
  }

  if (status.last_error && PASS_ERRORS[status.last_error]) {
    notices.push({ key: PASS_ERRORS[status.last_error], tone: status.last_error === "auth" ? "danger" : "warn" });
  } else if (status.last_error) {
    notices.push({ key: "settings.cloudSync.status.error", tone: "warn" });
  } else if (notices.length === 0) {
    const recent = status.last_success_ms != null && now - status.last_success_ms < 10 * 60_000;
    notices.push({ key: recent ? "settings.cloudSync.status.ok" : "settings.cloudSync.status.waiting", tone: recent ? "ok" : "neutral" });
  }
  if (status.relay?.active) {
    notices.push({ key: "settings.cloudSync.status.relaying", tone: "neutral" });
  }
  return notices;
}

/**
 * Devices whose snapshot or log is over the read cap: their data cannot reach
 * this device, so removing one needs the user's say-so (`deleteUnreadable`).
 */
export function unreadablePeers(status: RemoteStatus | null): Set<string> {
  return new Set(
    (status?.refused ?? [])
      .map(([path]) => /^logs\/([0-9a-f-]{36})\.(?:snapshot\.json|jsonl)$/.exec(path)?.[1])
      .filter((id): id is string => Boolean(id)),
  );
}

/** The sentence for an error a command returned (`REMOTE_*` codes). */
export function remoteErrorKey(error: string): string {
  const code = /REMOTE_[A-Z_]+|SYNC_[A-Z_]+/.exec(error)?.[0];
  switch (code) {
    case "REMOTE_AUTH":
      return "settings.cloudSync.error.auth";
    case "REMOTE_OFFLINE":
      return "settings.cloudSync.error.offline";
    case "REMOTE_CONFIG":
      return "settings.cloudSync.error.config";
    case "REMOTE_NOT_FOUND":
    case "REMOTE_PROTOCOL":
      return "settings.cloudSync.error.notWebdav";
    case "REMOTE_SERVER_ERROR":
      return "settings.cloudSync.error.server";
    case "REMOTE_THROTTLED":
      return "settings.cloudSync.error.throttled";
    case "REMOTE_STORAGE_FULL":
      return "settings.cloudSync.error.full";
    case "REMOTE_NOT_RUNNING":
      return "settings.cloudSync.status.notRunning";
    case "REMOTE_PEER_NOT_READ":
      return "settings.cloudSync.error.peerNotRead";
    case "REMOTE_PRECONDITION":
      return "settings.cloudSync.error.peerStillWriting";
    case "SYNC_ALREADY_ON":
      return "settings.cloudSync.error.alreadyOn";
    case "REMOTE_NOT_ALONGSIDE":
    case "REMOTE_NOT_ALONE":
      return "settings.cloudSync.error.switchStale";
    default:
      return "settings.cloudSync.error.generic";
  }
}
