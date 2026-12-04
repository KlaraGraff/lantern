import assert from "node:assert/strict";
import test from "node:test";

import { countsParams, formatBytes, transferErrorKey } from "../src/components/settings/transfer.ts";

test("backend refusals map to their dialog lines", () => {
  assert.equal(transferErrorKey("TRANSFER_IMPORT_BLOCKED:NEWER_VERSION"), "settings.transfer.block.newerVersion");
  assert.equal(transferErrorKey("TRANSFER_IMPORT_BLOCKED:SAME_SYNC_GROUP"), "settings.transfer.block.sameSyncGroup");
  assert.equal(transferErrorKey("TRANSFER_IMPORT_BLOCKED:NOT_NEWER"), "settings.transfer.block.notNewer");
  assert.equal(transferErrorKey("TRANSFER_IMPORT_BLOCKED:MERGED_TOO_LARGE"), "settings.transfer.block.mergedTooLarge");
  assert.equal(
    transferErrorKey("TRANSFER_IMPORT_BLOCKED:MERGED_TOO_LARGE", false),
    "settings.transfer.block.mergedTooLargeLocal",
  );
  assert.equal(transferErrorKey(new Error("TRANSFER_FILE_INVALID:entry_path")), "settings.transfer.error.invalid");
  assert.equal(transferErrorKey("TRANSFER_EXPORT_TOO_LARGE:70000000:67108864"), "settings.transfer.error.tooLarge");
  assert.equal(transferErrorKey("SYNC_FOLDER_NOT_WRITABLE"), "settings.transfer.error.syncFolder");
  assert.equal(transferErrorKey("disk full"), "settings.transfer.error.unknown");
});

test("highlights and notes count together", () => {
  assert.deepEqual(
    countsParams({ books: 3, highlights: 10, notes: 2, vocabWords: 40, chats: 0, collections: 0, bookFiles: 3 }),
    { books: 3, marks: 12, vocab: 40 },
  );
});

test("sizes read the way people say them", () => {
  assert.equal(formatBytes(512, "en"), "512 B");
  assert.equal(formatBytes(640 * 1024, "en"), "640 KB");
  assert.equal(formatBytes(5.25 * 1024 * 1024, "en"), "5.3 MB");
  assert.equal(formatBytes(85 * 1024 * 1024, "en"), "85 MB");
});
