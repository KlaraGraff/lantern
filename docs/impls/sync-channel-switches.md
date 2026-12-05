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
- Another device's log, snapshot or manifest is carried **away from its home channel only**
  (`relay::Home`), so that no file gets a second writer where its owner writes it (iCloud
  would settle such a conflict by keeping one version, maybe without the owner's latest
  events, and an app container shows no conflict copy to skip):
  - Home is iCloud for a device with a heartbeat in the iCloud folder; otherwise its
    manifest says: `moved_to` → drive; `via` (`"icloud"` / `"webdav"`, written by every
    device from the folder it writes to, `peers::folder_via`; both on writes `"icloud"`);
    no `via` (older versions) → by platform, Apple = iCloud. The manifest here is read, and
    the drive's when there is none here or it changed since the two were in step (a device
    that just joined iCloud sends its new manifest up before iCloud brings it here). Home
    unknown (a manifest evicted or unreadable, none anywhere, or the two disagreeing) → the
    device's files are left alone that pass.
  - An imported export (`sync::transfer`: a snapshot under an id derived from importer and
    source, with no manifest) is at home where its importer is: the import writes
    `imported_by` in the snapshot's header (`Snapshot::write_import_atomic`; header only,
    older readers ignore it), and the relay reads it from the copy here, else from the
    drive's, once per version of the file. No header (an older build) or an importer whose
    home cannot be told → left alone. The relay's own imports are its own files
    (`also_owned`).
  - iCloud home: up to the drive only, when the iCloud copy has got further. Never written
    into the iCloud folder, also when iCloud has not brought this device the owner's latest
    yet; it is carried once it has.
  - Drive home: down into the iCloud folder only, when the drive copy has got further,
    through a coordinated write (`platform::icloud::replace_coordinated`, NSFileCoordinator
    like the log's appends). Never sent up.
  - Got further: log = last event id; snapshot = `id`; manifest = `last_seen` (ULIDs sort by
    time). A copy whose progress cannot be read (empty log, cut-short file) moves nothing
    ("relay_skipped"). Nothing is deleted.
- In step and then missing on one side = removed on purpose (a device removed in the
  settings, or one that turned sync off): left alone, not fetched back nor re-sent, until
  that device writes again.
- Shared files gone from the iCloud folder while unchanged on the drive (a book removed on
  another Apple device) are reported as `removed_here`; once the library no longer uses
  them they go into the drive's deletion queue, so the deletion brake applies. They are
  reported on every pass until queued, back, or gone from the drive.
- iCloud placeholders (`.name.icloud`) are "unknown": downloaded first, never read or
  written over. A file iCloud has not downloaded yet waits (`file_readability`).

Who relays
- Each device with both on writes `devices/<id>.relay.json` (a heartbeat, every 5 min) in
  the iCloud folder; the name is not a manifest's, so it never reaches the drive and old
  versions skip it. Among heartbeats seen in the last 30 min, a Mac goes before an iPhone,
  then the lowest id. The others stand by: their passes touch nothing on the drive and
  the drive block says "由「X」在 iCloud 和网盘之间转送改动". A quiet relay is replaced
  after 30 min and takes over again when back (`relay::Election`).
- Handover: each heartbeat says whether its device is relaying (`active`; rewritten as soon
  as that changes). A device elected while another fresh heartbeat says it is relaying waits
  3 min (`RELAY_HANDOVER_MS`), so the current relay hears of it through iCloud and stops
  first; with the others standing by it starts at once. A heartbeat is fresh by its own time, or because this device saw its
  `last_seen` change within the last 30 min (clocks that disagree by more than that).
  A short overlap is still possible (a pass already running); since both only carry a drive
  device's newer copy into iCloud, the worst case is an older copy for a pass, corrected
  on the next one, and readers' watermarks never go back.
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
A standby device does this one pass too (own files only), so that the relay finds its
iCloud and drive copies in step. Turning iCloud off with both on stops the relay first and
forgets the drive account only once iCloud is off (on failure the relay starts again).

Imports and the switches
- Drive off with both on: the import snapshots this device published stay on the drive
  (`imports_leaving_the_drive`); a drive device that has not read one yet would otherwise
  miss it for good. Signing out of the drive alone removes them, as before.
- Moving between channels (`remote_sync_leave_icloud`, `remote_sync_add_icloud`):
  `disable_current(.., switching: true)` keeps the import records and files, and once the
  new channel is on `transfer::carry_imports` copies each into the new folder (a newer
  copy already there is kept). The old folder's copies stay for its devices that have not
  read them. Turning sync off entirely removes the copies in the folder sync ran in; with
  both on, turning off iCloud (which takes the drive with it) leaves the drive's copies
  there (harmless, only space; not yet cleaned up).
- A relay reads a whole import snapshot (up to 64 MB) for its header, once per version per
  run, and downloads it first when only the drive has it. Imports made before the header
  existed are never relayed until the same source is imported again.

Known limits
- An iPhone relays only while open; a Mac that is asleep relays when it wakes.
- A relay downloads every book (as desktop drive devices do), also on an iPhone relay.
- "Remove device" is not offered for a device that syncs through the other channel and is
  relayed into this list (`PeerInfo.relayed`): the relay would bring it back with its next
  change. It is removed on its own channel's side.

Tests: `sync::remote::relay` (election, heartbeats, progress) and `sync::remote::tests`
(an iCloud device and a drive device syncing through a relay end to end with the real
engine; an iCloud device's files only go up and a drive device's only come down, the
reviewer's two hazards (owner writing in iCloud, stale iCloud copy); a moved device is at
home on the drive; imports go the way their importer syncs, an unknown importer's are
left alone; a standby device takes over its own files once after joining; removed
books reported until queued; nothing deleted, nothing fetched back; placeholders; only one
device relays; election handover and clock skew); `peers` (`via`); `drive_mode`; frontend
notices.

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
