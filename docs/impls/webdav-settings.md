# 网盘同步的设置和登录（安卓包 2）

> Status: in progress. Builds on `webdav-transport.md` (package 1, the
> transfer). Roadmap: `/mnt/project-files/android-2026-12-03/工作包.md`,
> package 2.

## What it does

Windows (and Android, once its build proves the channel) syncs through a
WebDAV cloud drive instead of iCloud. The engine is the iCloud one, unchanged:
a cloud-drive device keeps its sync folder at `<local>/cloud-sync`, laid out
like the iCloud folder, and the package-1 runner carries it to and from
`Lantern/` on the drive. This package adds the account, the switch, and the
settings block that shows what the transfer reports and lets the user act on
it. Mac and iPhone keep their iCloud screen unchanged.

## Backend

- `sync::migration`: the marker gains `method` (absent = iCloud, so every
  existing marker reads as before; `"webdav"` = cloud drive).
  `recorded_usable_sync_dir` accepts the cloud-drive folder only at its fixed
  place. `set_webdav_dir` records it.
- `commands::sync::enable_in_folder`: the iCloud enable path, factored out so
  both channels lay out the folder, publish the bootstrap snapshot and the
  manifest, and move the local books in the same way.
- `commands::remote_sync` (new):
  - account (provider, address, user) in `<local>/remote-sync-account.json`;
    the password in `secrets.db` under `remote_sync.password`. Neither is in
    `lantern.db` or the sync folder.
  - `remote_sync_enable` signs in (creates `Lantern/` and lists it), deletes
    any old transfer record, stores the account, turns the engine on in the
    cloud-drive folder and starts the runner. Any failure after the password
    is stored removes it again.
  - `remote_sync_disable` stops the runner, deletes this device's manifest on
    the drive (best effort), deletes the transfer record, runs the usual
    sync-off (books copied back to the local library) and forgets the account.
  - `remote_sync_status`, `remote_sync_now`, `remote_sync_confirm_deletions`,
    `remote_sync_take_over`, `remote_sync_retry_failed`, `remote_sync_test`.
  - At launch, after the engine boots, the runner starts if the channel is the
    cloud drive. The writer's publish hook nudges the runner after every
    flushed batch of events.
- Wiring conventions from `webdav-transport.md`, where each is kept:
  - stop the runner and delete the record before touching `data_dir`:
    `remote_sync_enable` / `remote_sync_disable`;
  - `temp_tag` = device id: `webdav_config`;
  - every deleted book file goes through the deletion queue: `delete_book`
    returns the removed files and `queue_deleted_blobs` queues them;
  - removing a device: `remove_peer_remote` → engine tick → `delete_peer`
    (`remote_sync::remove_peer`, reached from `sync_remove_peer`);
  - a file removed from the drive leaves this device only once no book uses
    it (`after_pass` + `blob_in_use`), then the record forgets it.

Known gap: a book deleted from the MCP server (a separate process) on a
cloud-drive device does not queue its files for remote deletion; the next
pass downloads them again. Package 10 picks this up with the rest of the
on-demand work.

## Settings screen

`CloudDriveSyncSettings.tsx`, in 书库与同步 when `platform.syncMethod ===
"webdav"`. The lines it shows come from `cloud-sync-status.ts`, unit-tested in
`tests/cloud-sync-status.test.ts`.

Signed out, one block: 网盘 (`Segmented`: 坚果云 / 其他 WebDAV), 服务器地址
(WebDAV only), 账号, 应用密码 (坚果云: where to create one), and 连接并开始同步.
A failure shows one sentence per error code.

Signed in:

| State the transfer reports | Line | Action |
| --- | --- | --- |
| own files changed elsewhere (`own_conflict`) | 这台设备的同步文件在别处被改过，已暂停上传 | 以本机为准 |
| deletions over the brake (`held_deletions`) | 有 N 个文件等待从网盘删除，确认后才会删 | 确认删除 |
| permanent failures (`too_large`, `protocol`, `config`) | 有 N 本书无法同步 | 重试 |
| other failures | 有 N 个文件暂时没传完，会自动重试 | — |
| a peer's snapshot or log over the read cap (`refused`) | 「设备名」的同步数据太大，这台设备读不了 | — |
| pass failed: offline / throttled / auth / full | one sentence each | — |
| runner not running | 网盘同步没有运行，请断开后重新连接 | — |
| none of the above | 已同步 / 等待下一次同步 | — |

Then 已连接坚果云 (user under it) with 断开 (asks once, says books stay), 立即同步
with the last sync time, and 其他设备 with remove (asks once).

Harness: `?platform=windows` shows the block; `&cloud=ok` and `&cloud=issues`
show the signed-in states.

## Figma prompt

Design the cloud-drive block of a desktop reading app's "Library & Sync"
settings pane, in the existing warm paper style (rounded grouped rows, small
section heading, one-line footnote under each block, tinted status strips).
Two states. Signed out: a short form inside one grouped block — a two-option
segmented control for the service, an optional server-address field, account
and app-password fields right-aligned at one width, and a primary "Connect and
sync" button on its own row with a one-line explanation. Signed in: status
strips above the account rows, each a dot, one sentence and at most one small
button (red for paused uploads, amber for waiting deletions or books that
cannot sync, grey for things that retry on their own, green for up to date);
then the account row with Disconnect (inline confirm), a Sync-now row with the
last sync time, and an "Other devices" block listing devices with a remove
icon (inline confirm). Show the issues state with several strips at once and
the calm state with a single green strip.
