import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import i18next from "i18next";

import { formatMegabytes, syncDataView } from "../src/components/settings/sync-upload-status.ts";

const en = JSON.parse(readFileSync(new URL("../src/i18n/en.json", import.meta.url), "utf8")) as Record<string, string>;
const zh = JSON.parse(readFileSync(new URL("../src/i18n/zh.json", import.meta.url), "utf8")) as Record<string, string>;
const i18n = i18next.createInstance();
await i18n.init({
  resources: { en: { translation: en }, zh: { translation: zh } },
  lng: "zh",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
});
const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options) as string;
const MB = 1024 * 1024;
const LIMIT = 64 * MB;

test("normal: the size against the limit, no notice", () => {
  const view = syncDataView(
    { sync_data_bytes: 17.8 * MB, sync_data_limit_bytes: LIMIT, pending_events: 0 },
    t,
  );
  assert.deepEqual(view, { size: "17.8 MB，上限 64 MB", paused: null, pending: null });
});

test("paused for size: names the limit, says local data is safe, counts what waits", () => {
  const view = syncDataView(
    { upload_paused: "too_large", sync_data_bytes: 70.2 * MB, sync_data_limit_bytes: LIMIT, pending_events: 3 },
    t,
  );
  assert.equal(view.size, "70.2 MB，上限 64 MB");
  assert.equal(
    view.paused,
    "上传已暂停：同步数据超过上限（64 MB）。这台设备上的新改动暂时不会传到其他设备，本机数据不受影响。",
  );
  assert.equal(view.pending, "3 条改动待上传");
});

test("paused for another reason: says it will retry", () => {
  const view = syncDataView(
    { upload_paused: "compaction_failed", sync_data_bytes: 15 * MB, sync_data_limit_bytes: LIMIT, pending_events: 1 },
    t,
  );
  assert.match(view.paused ?? "", /^上传已暂停：整理同步数据时出错，稍后会自动重试/);
  assert.equal(i18n.t("settings.librarySync.uploadPausedPending", { lng: "en", count: 1 }), "1 change waiting to upload");
});

test("an older backend without the fields shows nothing new", () => {
  assert.deepEqual(syncDataView({ pending_events: 4 }, t), { size: null, paused: null, pending: null });
});

test("megabytes keep one decimal below 100 MB", () => {
  assert.equal(formatMegabytes(6.2 * MB), "6.2 MB");
  assert.equal(formatMegabytes(64 * MB), "64 MB");
  assert.equal(formatMegabytes(0), "0 MB");
  assert.equal(formatMegabytes(150.4 * MB), "150 MB");
});
