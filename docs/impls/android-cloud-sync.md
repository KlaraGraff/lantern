# Android: cloud-drive sync (package 10)

Android syncs through a WebDAV drive (坚果云 or any WebDAV server), like Windows. The engine,
the transfer (`sync/remote/`) and the sign-in screen are the shared ones
(`docs/impls/webdav-transport.md`, `docs/impls/webdav-settings.md`,
`docs/impls/sync-channel-switches.md`); this package wires the phone-specific parts.

## What a phone does differently

| Concern | Where | Behaviour |
|---|---|---|
| Channel | `src/services/platform.ts` | `syncMethod: "webdav"`, `syncChannels: ["webdav"]`: the settings page shows the cloud-drive block, as on Windows. |
| Front / back | `platform::foreground_change` (Tauri `WindowEvent::Suspended/Resumed` = `onPause/onResume`) → `remote_sync_set_foreground` in `lib.rs` | A pass on going to the back (last edits leave before Android may stop the process) and on coming back. The page's `visibilitychange` hook is off on Android (`nativeBackground`), as on iOS. |
| Metered network | `NetworkPlugin.kt` → `platform/network.rs` → `remote_sync::apply_network` | The default network's `NET_CAPABILITY_NOT_METERED` (and `TEMPORARILY_NOT_METERED`). Metered = mobile data or a Wi-Fi the user marked metered. Book files do not go up then (`set_upload_books(false)`) unless 「使用流量时也同步书籍」 is on; logs, snapshots, covers always do. iOS reads cellular reachability on coming to the front. |
| The setting | `remote_sync_set_books_on_metered`, key `remote_sync_books_on_metered` | Per device: the `settings` table, not in `events::is_syncable_setting`. Default off. |
| Books on demand | `TransferConfig::download_books = false` on a phone with the drive alone | A peer's book arrives as a library row without its file. Opening it: `check_book_available` / `diagnose_book_file` see the file missing, `remote_sync::drive_rel_for` maps it to its drive path, and `fetch_book_for_reader` fetches it through the running transfer (one fetch per file however many polls ask). Status `cloud_drive`; the reader shows 「正在从网盘下载…」 and, when watching, gets `downloading` / `ready` / `failed` on `book-download-<id>`, the iCloud download's channel. A relay (Apple device with both switches) still downloads everything: the other side needs the files. No cellular question: the reader asked for the book. |
| Export | `transfer_export` → `book_intake::native_export_dir` + `native_share` (`BookIntakePlugin.exportDir/shareFile`) | No save dialog with a path on Android. The file is written to `cache/transfer-out/<random>/` and handed to the system share sheet through the app's FileProvider (send to another app, or save to Files). Earlier exports are removed at the next export. |
| Import | `transfer_choose_import` → `book_intake::native_pick_one` (`BookIntakePlugin.pickFile`) | `ACTION_OPEN_DOCUMENT` for one file of any type (a `.lantern` file has no MIME type providers agree on), copied to `cache/book-intake/<random>/` like a book; the copy lives until the import is done or dismissed. |
| Plain http | `WebDavStore::new` | Plain http to the device itself (`localhost`, `127.0.0.1`, `::1`) needs no consent: it never crosses a network. Anything else still needs `allow_plain_http`. |

## Checks

- Unit: `remote_sync::tests::only_a_file_inside_the_sync_folder_has_a_drive_path`,
  `webdav::tests::plain_http_to_this_device_needs_no_consent`, `platform::network::tests`, and the
  transfer's existing on-demand / metered tests in `sync/remote/tests.rs`.
- Emulator (`.github/workflows/android-sync.yml`, `scripts/android-sync-check.mjs`): the app in an
  API 35 emulator and a second device on the runner (`sync::remote::tests::e2e_android_drive_peer`,
  the same transfer code) sync through dufs reached with `adb reverse`. Sign-in and receiving,
  on-demand download, Wi-Fi off → metered → book upload held while the word goes, Wi-Fi back →
  the book goes up, export opens the share sheet, a third device's export imported through the
  system picker reaches the other device.

## Not done

- Freeing space (removing downloaded books, keeping them on the drive): the transfer supports it
  (wiring convention: remove the local file only, never queue a remote delete); no button yet.
- A `.lantern` file opened from another app ("Open with") is not received: it has no reliable MIME
  type, and an `application/octet-stream` filter would put Lantern on every unknown file.
- TXT / Markdown / HTML books that arrive without their file are prepared when first opened; their
  preparation waits for the download like the reader does.
- Android may stop a backgrounded app before the pass on going to the back finishes on a slow
  connection; the next start sends what is left (the outbox and the log are durable).
