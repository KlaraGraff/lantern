// What the sync settings say about this device's own sync data: its size
// against the snapshot limit, and — when uploads are held back — why.
// Pure, so the three states can be tested without rendering.

export type UploadPausedReason = "too_large" | "compaction_failed";

export interface SyncDataFields {
  upload_paused?: UploadPausedReason | null;
  sync_data_bytes?: number | null;
  sync_data_limit_bytes?: number;
  pending_events: number;
}

export interface SyncDataView {
  /** "17.8 MB, limit 64 MB", or null when the size is unknown. */
  size: string | null;
  /** The pause notice, or null while uploads flow. */
  paused: string | null;
  /** "3 changes waiting", shown beside the notice; null when none. */
  pending: string | null;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Bytes as megabytes: one decimal under 100 MB, whole numbers above. */
export function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${Math.round(mb)} MB`;
  const rounded = Math.round(mb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} MB`;
}

export function syncDataView(status: SyncDataFields, t: Translate): SyncDataView {
  const limitBytes = status.sync_data_limit_bytes;
  const limit = limitBytes ? formatMegabytes(limitBytes) : null;
  const size =
    status.sync_data_bytes != null && limit
      ? t("settings.librarySync.dataSizeValue", {
          size: formatMegabytes(status.sync_data_bytes),
          limit,
        })
      : null;
  const reason = status.upload_paused ?? null;
  const paused = reason
    ? t(`settings.librarySync.uploadPaused.${reason}`, { limit: limit ?? "" })
    : null;
  const pending =
    paused && status.pending_events > 0
      ? t("settings.librarySync.uploadPausedPending", { count: status.pending_events })
      : null;
  return { size, paused, pending };
}
