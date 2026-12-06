# AI service and key sync across devices

Status: in progress (2026-12-04). Decided with maple in the project thread「让 API 密钥跨设备加密同步」.

## Goal

A reader enters an API key once and it works on all of their own devices. The key is end-to-end
encrypted the whole way: no Lantern server exists, and neither Apple, the WebDAV host, nor anyone
else holding the sync folder can read it.

## Decisions

| Question | Decision |
| --- | --- |
| Apple devices | **iCloud Keychain** — synchronizable generic-password items. Apple encrypts and syncs; we write no crypto. |
| Windows / Android | **WebDAV, end-to-end encrypted.** The app generates a random 256-bit *sync key*; records are sealed with it (AES-256-GCM) before upload. The sync key **never goes to WebDAV**: it lives in each device's local `secrets.db` and reaches a new device once, through a pairing code shown on a device that already has it. |
| Apple ↔ non-Apple | The same pairing code (an Apple device can show/enter it). Later PR. |
| What syncs | The AI services: every profile (provider, address, model, options) **with** its API keys; the reading/background model choice and the embedding service with its key; the custom read-aloud service with its key. A key alone is useless on a device that lacks the profile it belongs to, so profile and keys travel together. |
| What does not sync | OAuth tokens (each refresh rotates them; two devices refreshing would log each other out). Health state (cooldowns, last error, last used). |
| iCloud Keychain off | A synchronizable item is still stored on the device and uploads once iCloud Keychain is turned on. No separate fallback path. |
| Build without the entitlement (ad-hoc Mac, dev builds) | The keychain refuses (`errSecMissingEntitlement`); the status says sync is unavailable on this build and everything stays local, as today. |

## Design

Local storage does not change: profiles and credentials stay in `lantern.db`, key values in
`secrets.db`, and the router reads them exactly as before. Sync is a separate reconcile pass
(`src-tauri/src/credential_sync.rs`) between those tables and a **record store**:

- `ai.profile.<id>` — one profile's config plus its credentials (id, label, enabled, priority, value)
- `ai.settings` — discussion/lookup/background model choice (`ai_reading_profile_id`,
  `ai_lookup_profile_id`, `ai_background_profile_id`), embedding endpoint/model/dimensions and key.
  A choice travels when it names a profile that travels, or when it is empty (list order; follow
  the discussion model; no background work). A record without one of the keys (an older build)
  leaves this device's choice as it is
- `tts.custom` — custom read-aloud endpoint, model, voices, speed and key

Each record in a store is wrapped as `{"v":1,"changed_at":<ms>,"device":<id>,"data":{…}}`; the
digest (SHA-256 of the canonical `data`) is what is compared. Each device keeps, in `secrets.db`:

- `credential_sync_state` — per store, the digest of every record as of the last successful sync
- `credential_sync_seen` — when this device first saw each local record in its current form (kept
  even while sync is off, so a change made then still carries its real time)
- `credential_sync_pending` — a record being written here; a pass that finds one left over
  finishes the write from the store instead of uploading a half-written record
- `credential_sync_meta` — a generation token, mirrored in `lantern.db`'s `settings`

| Local | Remote | Last synced | Action |
| --- | --- | --- | --- |
| = remote | | | record as synced |
| present | missing | missing, or ≠ local | upload |
| present | missing | = local | deleted elsewhere → delete here |
| missing | present | missing, or ≠ remote | apply here |
| missing | present | = remote | deleted here → delete remote |
| present | present, ≠ local | = local | apply remote |
| present | present, ≠ local | = remote | upload local |
| present | present, ≠ local | neither, or missing | the later edit wins (`changed_at`, then device id); a settings record with no common past merges field by field, later fields winning, except that an empty model choice does not replace a chosen one |

Guards (from the independent review):

- An edit beats a concurrent delete.
- A profile whose key is missing in `secrets.db` (a half-done delete) is never sent from this
  device, so it cannot delete the key on other devices. A copy in the store, key included, is
  applied over it, which repairs it; a choice of that profile as discussion/lookup/background model stays.
- A record this pass cannot read (damaged, or written by a newer Lantern) is left alone both ways.
- Fields of a record this build does not know (a newer Lantern added them) are kept in
  `secrets.db` (`credential_sync_unknown`) when the record is applied, and go back out with it
  unchanged, so an older and a newer device do not rewrite the record every pass. Fields inside
  a credential entry are not kept.
- Every store carries a `sync.meta` marker. A store without it was reset (iCloud signed out,
  keychain wiped) and is re-filled from local data, never read as "delete everything here". With
  the marker present, deleting the last service propagates normally.
- Restore detection: the generation token in `lantern.db` and `secrets.db` must match. A restored
  or imported `lantern.db` carries an older token, so the pass forgets its last-synced view and
  joins fresh: nothing newer elsewhere is deleted, and the newer services come back here.
- Before applying a remote record the pass re-reads the local one; if the reader saved meanwhile
  it skips the record and the next pass sees the edit.
- A locked keychain is a quiet retry, not an error.

The last-synced view is kept per store, so a Mac on both iCloud and WebDAV passes a change from
one to the other; switching sync off forgets it, so switching back on is a fresh join. Sync is on
by default after the upgrade (maple, 12-04). A fresh install's untouched default DeepSeek profile
(no key, unchanged config) is never uploaded, and is removed when a synced profile arrives, so a
second device does not end up with two DeepSeek entries.

Reconcile runs at startup, when a window gains focus, right after an AI-settings command, and
every 60 s while the app runs. When it applies remote changes it emits `ai-config-changed` so the
settings UI reloads.

### Apple store (`platform/keychain.rs`)

Service `com.klaragraff.lantern.sync`, account = record id, data = record JSON,
`kSecAttrSynchronizable = true`, data protection keychain, accessibility *after first unlock*.
Deleting the item deletes it on every device. iPhone needs no new entitlement: the default access
group is the application identifier, which is `TEAMID.com.klaragraff.lantern` on both iPhone and
Mac. The Mac release embeds the Developer ID profile "Lantern Developer ID"
(`src-tauri/macos/embedded.provisionprofile`, valid to 2044, tied to the Developer ID certificate
CI signs with) and signs with `Entitlements.developer-id.plist`, which adds the application and
team identifiers and the keychain access group. `release.yml` checks both are in the bundle and
runs `lantern keychain-smoke` through the signed app: it writes, reads back and deletes one item.
A new signing certificate needs a new profile.

### WebDAV store (`credential_sync/drive.rs`, PR 3)

Runs when *this device* syncs through the drive (`commands::remote_sync::drive_mode(..).is_some()`,
alone or alongside iCloud), not by platform: maple decided (2026-12-04) that every device has
independent iCloud and drive switches, and an Apple device may run both. With both on, the keychain
and drive passes run one after the other and the per-store views bridge them, so a Mac carries a
change from an iPhone to a Windows PC and back.

On the drive, under `Lantern/credentials/` — outside every folder the library transfer mirrors
(`sync::remote::paths::SYNC_DIRS`), so none of it reaches the local or iCloud sync folder:

- `key.json` — `{"v":1,"key_id":…}`, the id being a hash of the sync key (not the key);
- `<record id>.bin` — `1 ‖ nonce(12) ‖ AES-256-GCM(record JSON)`, the record id as associated data.

The **sync key** is 32 random bytes made by the first device that turns the drive on. It is kept
only in each device's `secrets.db` (`credential_sync.drive_key`). Another device gets it from the
**pairing code**: the key in base32, in groups of four (`ABCD-EFGH-…`, 52 characters). The reader
reveals it on a device that syncs ("Pairing code → Show") and types or pastes it on the new one.
A code is checked against `key.json` before it is kept, so a mistyped one is refused (full-width
letters from a Chinese input method are read too). Until a device pairs it reads and writes no
record.

The drive's host can remove or put back files, so this store marks itself
`RecordStore::host_can_tamper` and reconcile treats it accordingly (review of PR 3):

- **Deletion is a sealed marker** (`"deleted": true`), never a removed file. A file that simply
  vanishes is put back from this device, not taken for a deletion.
- **Revisions only go forward.** Every record carries `rev`, one past the highest the writer had
  seen in any store; each device keeps the highest it has seen per store (`credential_sync_rev`).
  An older copy put back on the drive is refused and replaced.
- **Two devices that start at once** both write `key.json`, and 坚果云 ignores "only if absent".
  The one whose key is not named pairs. A replaced key is never used again, not even to read (that
  would let a revoked code write records after "start over"). A file the current key does not open
  belongs to a replaced key and counts as absent, so this device's own copies go up again under the
  new key. The cache of opened files is dropped whenever the key changes.
- **Start over** ("New pairing code"): a new key, `key.json` overwritten, every sealed file removed,
  this device's services uploaded again. The old code then opens nothing; other devices ask to
  pair; nothing on any device is deleted. For a lost or given-away device or a forgotten code.

The worker keeps one drive store across passes (rebuilt when the account changes). The drive is
asked on every nudge and on every fifth minute pass, and a file is fetched again only when its etag
changed (a server without etags is not cached), so a free 坚果云 account's request allowance goes to
the library. Copying the pairing code is a plain copy; the row says the code unlocks every key. (Clearing it
from the clipboard later would need a clipboard read, which a WebView may answer with a prompt.)

Crypto comes from `aws-lc-rs`, already linked through rustls.

## PRs

1. Reconcile core + Apple keychain store + settings row (this plan).
2. Mac Developer ID provisioning profile + release workflow; verify the signed build on a Mac runner.
3. WebDAV store + sync key + pairing code (Windows/Android), then the Apple↔non-Apple bridge.

## Figma prompt

AI settings, "Sync between devices" block: one row "Sync AI services across my devices" with a
switch, and a one-line hint that says where it syncs (iCloud Keychain, the drive, or both; or why it
is not available). When the drive is on and this device is paired, a "Pairing code" row with a
"Show" button; shown, the grouped code in monospace with Copy and Hide, and a hint that it unlocks
every key. On a device not yet paired, an "Enter pairing code" row instead: a full-width field and
a "Pair" button, the hint turning into the error ("does not match") when it is refused. Under
either, a "New pairing code" row with "Start over", which asks once more in place (Cancel / Start
over) and says that other devices must enter the new code and nothing on them is deleted.
