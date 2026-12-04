# Android: importing books (content:// picker, Open with, Share)

Package 5 of the Android plan. Android hands every picked or opened file to the
app as a `content://` URI; Rust's importer wants a path, so the URI is copied
first.

## Pieces

- `src-tauri/gen/android/app/src/main/java/com/klaragraff/lantern/BookIntakePlugin.kt`
  - `pickBooks`: `ACTION_OPEN_DOCUMENT`, every type, several at once. Every
    type because providers label EPUB/FB2/Markdown inconsistently (often
    `application/octet-stream`) and a MIME filter greys out books that open
    fine; Rust filters by extension and reports the rest as `UNSUPPORTED_FORMAT`.
  - `setOpenHandler(channel)`: Rust registers once the library is open.
    `MainActivity.onCreate` offers its intent to `BookIntakeIntents` (a
    per-process queue) unless the activity was restored from saved state or
    reopened from Recents, so a book is neither lost when a new activity starts
    in a live process nor imported twice after the process was killed. Those,
    and every `onNewIntent` with `VIEW` / `SEND` / `SEND_MULTIPLE`, are copied
    and sent down the channel.
  - Only `content://` URIs, and never Lantern's own provider: a `file://` or
    own-FileProvider URI from another app would have Lantern read its own
    private files for that app.
  - The first plugin instance in a process clears `cacheDir/book-intake`, left
    over if a process died mid-import.
  - Copies go to `cacheDir/book-intake/<uuid>/<display name>`. The name comes
    from `OpenableColumns.DISPLAY_NAME`, made a single safe path segment, with
    an extension from the MIME type when the name does not end in a book extension.
- `src-tauri/src/platform/book_intake.rs`: registers the plugin, `native_picker`
  (used by `import_book_from_dialog` where `HAS_NATIVE_PICKER`), and
  `start_receiving` (called from `setup()` after the library state is managed).
  `IntakeFile` deletes its `book-intake/<uuid>` folder when dropped, so the cache
  copy is gone once the import has copied the book into the library. Only paths
  shaped `/…/book-intake/<folder>/<name>` are accepted from Kotlin.
- `commands/books/import.rs`: `import_received_batch` (picker; same result type
  as the dialog) and `import_received_files` (Open with; same events as a
  desktop drop: `book-import-started`, `book-imported`, `book-import-finished`).
- `AndroidManifest.xml`: `VIEW` for the mobile formats' MIME types; `SEND` /
  `SEND_MULTIPLE` for the same minus `text/*`, so Lantern does not show up every
  time someone shares a link or a line of text.

## Not done here

- No `application/octet-stream` filter: Lantern would appear for every unknown
  file. Revisit if testers report EPUBs that file managers label that way.
- A cold start through Open with may import before the shelf listens, so the
  "importing" toast can be missed; the book is on the shelf when it loads.

## Checks

- Unit: `platform::book_intake::tests` (path shape, cleanup, payload).
- Emulator (L1, `android-build.yml`, API 35): `scripts/android-import-check.sh`
  imports Pride and Prejudice through the real system picker and The Great
  Gatsby through an `ACTION_VIEW` intent on a content URI, both public domain
  (`.github/actions/test-assets`), with screenshots.
