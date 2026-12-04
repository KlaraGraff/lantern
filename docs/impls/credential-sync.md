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
- `ai.settings` — reading/background profile choice, embedding endpoint/model/dimensions and key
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
| present | present, ≠ local | neither, or missing | the later edit wins (`changed_at`, then device id); a settings record with no common past merges field by field, later fields winning |

Guards (from the independent review):

- An edit beats a concurrent delete.
- A profile whose key is missing in `secrets.db` (a half-done delete) is never sent from this
  device, so it cannot delete the key on other devices. A copy in the store, key included, is
  applied over it, which repairs it; a choice of that profile as reading/background model stays.
- A record this pass cannot read (damaged, or written by a newer Lantern) is left alone both ways.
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

### WebDAV store (PR 3, after #228/#249)

Gated by whether *this device* has WebDAV sync on, not by platform: maple decided (2026-12-04)
that every device has independent iCloud and WebDAV switches, and an Apple device may run both.
With both on, the keychain and WebDAV stores run one after the other and the per-store views
bridge them.

Files `credentials/<record id>.bin` in the WebDAV sync folder: `LNTK1` magic, sync-key id
(first 8 bytes of SHA-256 of the key), 12-byte nonce, AES-256-GCM ciphertext with the record id
as associated data. A device whose key id does not match asks to pair. Crypto comes from
`aws-lc-rs`, already linked through rustls. This overrides the old rule that no credential, even
encrypted, enters a sync folder: the WebDAV host sees only ciphertext under a key it never holds.

## PRs

1. Reconcile core + Apple keychain store + settings row (this plan).
2. Mac Developer ID provisioning profile + release workflow; verify the signed build on a Mac runner.
3. WebDAV store + sync key + pairing code (Windows/Android), then the Apple↔non-Apple bridge.

## Figma prompt

AI settings, top of the services pane: one settings row "Sync AI services across my devices" with
a switch, and a one-line hint that states where it syncs ("Through iCloud Keychain, end-to-end
encrypted" / "Not available in this build"). Under the toggle in error state, a tinted notice with
the last error. Later (PR 3): a "Pair a device" row opening a sheet that shows a grouped code with
a copy button, and on a new device an input for that code.
