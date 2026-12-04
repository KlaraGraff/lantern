# Sync channel switches: iCloud and cloud drive on Apple devices

Status: phases 1 and 2 implemented on one branch (#263, on top of the cloud-drive sign-in branch, #249).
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
transfer runs on that same folder in relay mode (`sync::remote::relay`,
`TransferConfig::relay`). The account records `alongside_icloud`;
`remote_sync::drive_mode` says `Alone` or `AlongsideIcloud`, and `sync_status.channels`
lists `icloud`, `webdav` or both.

Rules (transfer.rs, "Relay")
- Own files and shared content: unchanged rules.
- Another device's log, snapshot or manifest goes both ways: missing on one side → copied
  there; changed on either side → both copies are read and the one that has got further
  replaces the other (log: last event id; snapshot: `id`; manifest: `last_seen`; ULIDs sort
  by time). A copy whose progress cannot be read (empty log, cut-short file) is never
  copied over anything nor overwritten ("relay_skipped"). Nothing is deleted.
- In step and then missing on one side = removed on purpose (a device removed in the
  settings, or one that turned sync off): left alone, not fetched back nor re-sent, until
  that device writes again.
- Shared files gone from the iCloud folder while unchanged on the drive (a book removed on
  another Apple device) are reported as `removed_here`; once the library no longer uses
  them they go into the drive's deletion queue, so the deletion brake applies.
- iCloud placeholders (`.name.icloud`) are "unknown": downloaded first, never read or
  written over. A file iCloud has not downloaded yet waits (`file_readability`).

Who relays
- Each device with both on writes `devices/<id>.relay.json` (a heartbeat, every 5 min) in
  the iCloud folder; the name is not a manifest's, so it never reaches the drive and old
  versions skip it. Among heartbeats seen in the last 30 min, a Mac goes before an iPhone,
  then the lowest id. The others stand by: their passes touch nothing on the drive and
  the drive block says "由「X」在 iCloud 和网盘之间转送改动". A quiet relay is replaced
  after 30 min and takes over again when back; during a handover two relays may overlap
  for minutes (identical content; at worst iCloud keeps a conflict copy that every reader
  ignores by name).
- A hidden desktop window polls every 5 minutes, so a Mac relays while its window is in
  the back.

Switches (Apple device)
| From | Switch | Command | What happens |
|---|---|---|---|
| iCloud | drive on | `remote_sync_enable(keep_icloud)` | account checked and saved, relay starts on the iCloud folder |
| both | drive off | `remote_sync_disable` | relay stops, own drive manifest removed, iCloud carries on |
| both | iCloud off | `remote_sync_leave_icloud` | phase 1's move: books back, "moved" note, drive alone in `cloud-sync`; on failure back to both |
| drive alone | iCloud on | `remote_sync_add_icloud` | books back from `cloud-sync`, iCloud on, relay starts; on failure back to drive alone |
After each channel switch the first pass takes over this device's own files on the drive
(its log restarted; the copies there are its earlier ones, written by itself or relayed).

Known limits
- An iPhone relays only while open; a Mac that is asleep relays when it wakes.
- A relay downloads every book (as desktop drive devices do), also on an iPhone relay.
- "Remove device" on an Apple device removes the local copies; the relay leaves them
  removed until that device writes again.

Tests: `sync::remote::relay` (election, heartbeats, progress) and `sync::remote::tests`
(an iCloud device and a drive device syncing through a relay end to end with the real
engine; the newer copy wins both ways; nothing deleted, nothing fetched back; placeholders;
only one device relays); `drive_mode`; frontend notices.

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
  changes between iCloud and the drive; or, on a standby device, which device does. The
  drive block lists no devices (the iCloud block lists them all).
