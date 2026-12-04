/**
 * Pure pieces of 导出到其他设备 / 从其他设备导入, kept free of React and
 * Tauri so they run under the plain `node:test` runner
 * (see tests/transfer.test.ts).
 */

export interface TransferCounts {
  books: number;
  highlights: number;
  notes: number;
  vocabWords: number;
  chats: number;
  collections: number;
  bookFiles: number;
}

export interface TransferManifest {
  format: string;
  v: number;
  minReader: number;
  writerV: number;
  appVersion: string;
  device: string;
  deviceName: string;
  platform: string;
  exportedAt: number;
  snapshotId: string;
  includesBooks: boolean;
  counts: TransferCounts;
}

export type ImportBlock =
  | "newerVersion"
  | "olderVersion"
  | "ownExport"
  | "sameSyncGroup"
  | "notNewer"
  | "mergedTooLarge";

export interface ImportPreview {
  manifest: TransferManifest;
  block: ImportBlock | null;
  /** Counted from the snapshot; null when the file was refused before it was read. */
  counts: TransferCounts | null;
  deletedHere: number;
  duplicateBooks: number;
  newBooks: number;
}

export interface ChosenImport {
  fileName: string;
  preview: ImportPreview;
}

export interface ExportReport {
  bytes: number;
  counts: TransferCounts;
  missingFiles: number;
}

export interface ImportReport {
  counts: TransferCounts;
  filesCopied: number;
  shared: boolean;
}

/** The numbers every line about an export shows: books, marks, words. */
export function countsParams(counts: TransferCounts) {
  return {
    books: counts.books,
    marks: counts.highlights + counts.notes,
    vocab: counts.vocabWords,
  };
}

/**
 * The i18n key explaining a refused import. Over the size cap, what it would
 * break depends on sync: the whole group's uploads, or with sync off this
 * device's later sync and export.
 */
export function blockKey(block: ImportBlock, syncOn: boolean): string {
  if (block === "mergedTooLarge" && !syncOn) return "settings.transfer.block.mergedTooLargeLocal";
  return `settings.transfer.block.${block}`;
}

/** The i18n key for a failed export or import; anything unrecognised reads as "try again". */
export function transferErrorKey(error: unknown, syncOn = true): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("TRANSFER_FILE_INVALID") || message.includes("TRANSFER_ZIP") || message.includes("SYNC_SNAPSHOT")) {
    return "settings.transfer.error.invalid";
  }
  const blocked = /TRANSFER_IMPORT_BLOCKED:([A-Z_]+)/.exec(message);
  if (blocked) return blockKey(blockFromCode(blocked[1]), syncOn);
  if (message.includes("TOO_LARGE")) return "settings.transfer.error.tooLarge";
  if (message.includes("SYNC_FOLDER_NOT_WRITABLE")) return "settings.transfer.error.syncFolder";
  return "settings.transfer.error.unknown";
}

function blockFromCode(code: string): ImportBlock {
  switch (code) {
    case "NEWER_VERSION":
      return "newerVersion";
    case "OLDER_VERSION":
      return "olderVersion";
    case "OWN_EXPORT":
      return "ownExport";
    case "SAME_SYNC_GROUP":
      return "sameSyncGroup";
    case "MERGED_TOO_LARGE":
      return "mergedTooLarge";
    default:
      return "notNewer";
  }
}

/** "85 MB", "640 KB" — sizes in the export result line. */
export function formatBytes(bytes: number, locale: string): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit >= 2 && value < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value)} ${units[unit]}`;
}
