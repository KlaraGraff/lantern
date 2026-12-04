# Sync channel switches: iCloud and cloud drive on Apple devices

Status: phase 1 in progress (this branch, on top of the cloud-drive sign-in branch, #249).
Decision: maple, 2026-12-04 — "做成开关，可以自行选择同步哪几个，而不是只能选一个或者只能全打开".
Proposal and trade-offs: https://claude.ai/artifact/WeMvZwnQkbb2SenU2D7fkv

## Goal

An iPhone and a Windows PC (or Android) sync with each other automatically, without
"导出到其他设备 / 从其他设备导入". Every device gets one switch per channel it can use:

| Platform | iCloud | Cloud drive (坚果云 / WebDAV) |
|---|---|---|
| macOS, iOS | yes | yes |
| Windows, Android | — | yes |

| Switches on (Apple device) | What the device does |
|---|---|
| iCloud only | Today's behaviour: syncs with other Apple devices |
| Cloud drive only | Syncs through the drive with every device signed in to it |
| Both | Phase 2: relays between iCloud and the drive (see below) |
| Neither | Local only |

## Why this is mostly wiring

Each device writes only its own log, snapshot and manifest in a sync folder and reads
everyone else's. iCloud and the WebDAV transfer (`sync::remote`, #228) are two ways of
moving the same folder. The transfer and the sign-in commands (#249) have no platform
gate; the frontend simply pinned Apple platforms to iCloud (`platform.syncMethod`). The
marker (`SyncSettings.method`) already records the channel per device, and launch already
boots either channel on any OS (`migration::recorded_usable_sync_dir`).

## Phase 1 — switches, one channel at a time on

Both switches show on Apple devices. Turning the cloud drive on while iCloud is on moves
this device to the drive ("这台设备改用网盘同步"); turning iCloud on while on the drive
moves it back. Phase 2 replaces "moves" with "keeps both" and ships in the same release,
so users never see the one-at-a-time rule.

Backend
- `remote_sync_enable(..., leave_icloud)`: when iCloud sync is on and `leave_icloud` is
  true, check the account first (nothing changes on a wrong password), then turn iCloud
  off (books copied back to the local library, exactly as `sync_disable`), leaving a
  "moved" note in this device's iCloud manifest, then enable the drive as today. Without
  the flag it still refuses with `SYNC_ALREADY_ON`.
- `sync_disable` is split into the command and `disable_current(app, moved_to)`; the
  manifest is either deleted (as today) or rewritten with `moved_to: "webdav"`.
- `peers::Peer.moved_to` (optional, serde default; old versions ignore it).
  `sync_status` splits the peer list: moved devices go to `moved_peers` instead of
  `peers`, so the iCloud screen on the other Apple devices can say "你的 iPhone 已改用网盘
  同步" (with a trash button that deletes the note). A device that comes back to iCloud
  rewrites its manifest without the note.
- `sync_status` also reports `channel` (`icloud` / `webdav` / none).
- `remote_sync_set_foreground(foreground)`: the app calls it on `visibilitychange`.
  Going to the back runs a pass at once (the runner already does that on
  `set_foreground(false)`); on iOS it is wrapped in a UIKit background task
  (`beginBackgroundTaskWithName:expirationHandler:`), ended when the pass reports or after
  25 s, so the last edits leave the phone before it is suspended. On iOS the backend starts
  it from UIKit's `UIApplicationDidEnterBackgroundNotification` (the page may already be
  frozen when `visibilitychange` would fire); each task carries a generation so a stale
  25 s timer cannot end a later one; a failed pass ends it too. A hidden desktop window
  keeps polling every 5 minutes.
- If the drive fails to turn on after the device left iCloud, iCloud is turned back on.
- A device whose iCloud manifest says it moved is not "the same sync" for import
  (`peers::is_active_peer`), so its export can be imported on the devices it left.

Frontend
- `platform.syncChannels`: `["icloud", "webdav"]` on macOS and iOS, `["webdav"]` on
  Windows, `[]` elsewhere (Android turns it on with its own package). `syncMethod` stays
  for the places that only ask "does this platform sync at all / through iCloud by
  default".
- `LibrarySettings` renders, on Apple devices, the iCloud block (`LibrarySyncSettings`,
  its switch now titled "iCloud 同步") and below it the drive block
  (`CloudDriveSyncSettings switchRow`), each with its own switch and today's detail
  under it.
  - Drive switch on, iCloud on: the sign-in form opens with a notice that signing in moves
    this device from iCloud to the drive; "连接" calls `remote_sync_enable` with
    `leave_icloud: true`.
  - iCloud switch on, drive on: confirm, then `remote_sync_disable` and `sync_enable`.
  - Turning a switch off is today's sign-out / turn-off flow.
- Windows keeps the drive block alone, without a switch row (no other channel).

Out of scope for phase 1: on-demand books on iPhone over the drive (all books come down,
as on desktop; package 10 adds `fetch`); background refresh while the app is closed.

Tests
- Rust: when `remote_sync_enable` leaves iCloud (`enable_leaves_icloud`), the moved
  manifest round-trip (`peers`), the background task off iOS. The full leave-iCloud flow
  (books copied back, manifest rewritten, marker `webdav`) reuses `sync_disable` and
  `remote_sync_enable`, each already covered; it goes on the batch-verify list for a real
  Mac + iPhone run.
- Frontend unit: platform table (`syncChannels`).
- Harness screenshots of the Apple sync pane in each state (light, dark, phone width).

## Phase 2 — both switches on (relay)

One engine, one folder: with both on, the engine keeps the iCloud folder and the WebDAV
transfer runs on that same folder in relay mode.
- Own files: unchanged.
- Drive-only devices' files (Windows, Android) come down into the iCloud folder; iCloud
  carries them to the other Apple devices, which read them as ordinary peers.
- iCloud-only devices' files go up to the drive. This is the one new rule: a *relayed*
  file is copied only when the destination is missing or older. Older = its last event
  sequence (log) or snapshot watermark is lower; a log that is not a prefix and not older
  is left alone and reported. A relayed file is never deleted by a pass.
- Only one device relays. Manifests gain `channels`; among fresh manifests (seen within
  24 h) that list both, the lowest device id relays, the others stay iCloud members with
  the drive switch showing "由 <设备> 中转". If it goes quiet, the next takes over. This
  keeps two writers from making iCloud conflict copies of the same file.
- Evicted iCloud files (iOS placeholders) are downloaded before they are compared; a
  placeholder is "unknown", never "missing".
- Deletion brake applies on both sides.
- Turning iCloud off while both are on = phase 1's move to the drive; turning the drive
  off = sign out, back to iCloud only.
- Independent review before merge (sync rule change).

## Credentials

API keys do not travel in this folder. The key-sync thread's cloud-drive path (end-to-end
encrypted, key paired between devices) must be switched on by "this device has the drive
on", not by platform; iCloud Keychain stays for Apple devices alongside it.

## Figma prompts

- **Sync pane, Apple device.** A settings block with two switch rows: "iCloud" (hint: with
  your other Apple devices) and "网盘" (hint: 坚果云 or another WebDAV; also Windows and
  Android). Under the switch that is on, the existing detail block for that channel.
  States: neither on; iCloud on; drive on; drive being signed in while iCloud is on (a
  tinted notice above the sign-in rows says this device will move to the drive);
  another Apple device has moved (a quiet notice in the iCloud block naming it).
- **Both on (phase 2).** Both detail blocks, with a one-line notice: this device carries
  changes between iCloud and the drive; or, on a standby device, which device does.
