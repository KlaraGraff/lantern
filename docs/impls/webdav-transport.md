# WebDAV transport for sync (package 1)

Status: code and tests in `src-tauri/src/sync/remote/`; not yet started by the app.
Plan of record: the Android and cloud-drive work packages (package 1), with the
roadmap's changes (version checks go through `sync::compat`, G1).

## What it is

The sync engine reads and writes a folder. On Apple devices iCloud moves that folder's
files. On Windows and Android, `data_dir` will be an ordinary local folder with the same
layout, and this module moves its files to and from a WebDAV drive (坚果云 or any other
WebDAV server), under a fixed `Lantern/` folder.

The engine, the event and snapshot formats and their version numbers are unchanged. The
transport never parses a log or snapshot; it moves bytes and checks sizes.

## Pieces

| File | Role |
|---|---|
| `store.rs` | `RemoteStore`: list, stat, get (with resume), put (atomic, with a precondition), delete (with a precondition), ensure_dir. Error kinds and which are transient. |
| `webdav.rs` | `WebDavStore`. Upload = PUT to a hidden temporary name, check the target's fingerprint, MOVE over it (`UploadMode::Direct` is a plain PUT with `If-Match` for a server whose MOVE is unusable). Per-request retry with backoff and `Retry-After`. https only unless the user accepts plain http; the password lives only in the `Authorization` header and never in `Debug` output. |
| `paths.rs` | Which files travel, who owns each (this device, another device, shared content), and the largest copy fetched (the engine's own read caps for logs and snapshots). Everything else, including names that fail the engine's path rules, is ignored both ways. |
| `state.rs` | The last-synced record (remote fingerprint, local size and mtime per file) in the local app folder. Reset when the account or folder changes. |
| `transfer.rs` | One pass: three-way comparison against the record, then uploads, downloads and deletions in a fixed order. |
| `runner.rs` | When passes run, and backoff after failures. |
| `testing.rs`, `tests.rs` | An in-process WebDAV server with fault switches, and the integration tests. |

## Rules

- **Own files** (`logs/<me>.jsonl`, `logs/<me>.snapshot.json`, `devices/<me>.json`, plus any id `TransferConfig::also_owned` claims, such as package 12's imported snapshots) go up
  only. Each upload names the remote version it replaces. If the remote copy changed and is
  not this device's own earlier upload, own uploads stop and the pass reports
  `own_conflict`; the user decides (`take_over_own_files`).
- **Everything else** is three-way: a change on one side is copied to the other, deletions
  included; a change on both sides is settled for the remote copy.
- A log is uploaded up to its last newline, so an append in progress never travels half.
- **Order:** covers and fonts; snapshots; logs; manifests; books; then deletions (log,
  snapshot, manifest, like `peers::delete_peer`). Snapshot before log keeps a reader from
  holding a freshly truncated log with the old snapshot.
- **Books** come down on demand (`fetch`) unless set to eager, and go up only while book
  uploads are allowed (to be switched off on metered connections, package 10).
- **Size caps:** a remote file over its cap is not fetched, also when the listing
  understates its size; refused once per version, then skipped quietly. An own log or
  snapshot over the cap is not uploaded.
- **Downloads** land as a hidden `.name.lantern-dl` and are renamed into place; the engine's
  watcher reacts to the rename. A cut-off download of 256 KB or more is resumed with
  `Range` + `If-Range` against the same etag.
- **A remote folder that is gone** is recreated and refilled from this device, not mirrored
  as local deletions.

## Cost and pacing (placeholders until the 坚果云 measurements)

- A quiet pass is two PROPFINDs (`logs/`, `devices/`). Content folders are listed when a
  device file moved, when local content changed, after an unfinished pass, on "sync now",
  for three passes after a peer's log moved, and every tenth pass.
- Runner: a pass at start; every 60 s in front; 8 s after a local write; at once on
  coming to the front, on going to the back, and on "sync now". After a failure: 15 s,
  doubling, at most 10 min, or longer when the server sent `Retry-After`.
- One request: four tries, 1 s doubling, at most 30 s per wait.

## Left for later packages

- Package 2: sign-in screen, password in `secrets.db`, starting the runner from app start
  and calling `local_changed` from the outbox flush, showing `RemoteStatus` (including
  `own_conflict` and refused files). Version prompts go through `sync::compat` (G1).
- Package 10: Android lifecycle (`set_foreground`), metered networks
  (`set_upload_books`), opening a book that is not downloaded (`fetch`).
- Not done: downloading only the appended tail of a peer log (whole files are re-fetched;
  logs are compacted near 2 MB); servers without etags fall back to size + modification time,
  which can miss two same-size writes within one second.

## Tests

`cargo test --lib sync::remote` runs against the in-process server: two devices syncing
through it end to end (the second device's replay engine applies what arrived), a quiet
pass's request count, upload order, whole-line log uploads, offline and recovery, 429 with
retries and `Retry-After`, an upload cut part way (the remote copy stays whole, no temporary
file left), a download cut part way and resumed, an own file changed elsewhere, a lost
record that is not a conflict, oversize and understated files, deletions both ways, hostile
names, on-demand books and metered uploads, a wiped remote folder, direct upload mode, wrong
password, store preconditions, and the runner's pacing and backoff.

`remote_conformance` runs the store calls against a real server when
`LANTERN_WEBDAV_TEST_URL` (and `_USER`, `_PASSWORD`) is set; CI runs it against dufs.
The 坚果云 run waits for the test account (package 0).
