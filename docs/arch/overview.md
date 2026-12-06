# Lantern — Architecture

> The architecture doc defines *how* Lantern works — the runtime picture, domain model, sync protocol, AI integration, and the design decisions behind each. For feature specs and roadmap, see [`../features/`](../features/) and [`../roadmap/`](../roadmap/).

## 1. Overview

Lantern is a local-first AI-powered ebook reader. It reads EPUBs and PDFs, provides AI-assisted lookup/chat/translation, and syncs across devices through a user-selected iCloud Drive folder. The app is a Tauri 2 binary: Rust backend, React 19 + TypeScript webview, SQLite (WAL mode) for all persistent state, and a per-device JSONL event log for sync.

### 1.1 Runtime picture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Tauri process (Lantern desktop app)                                          │
│                                                                              │
│  ┌───────────────────────────────────────────────────────────────────────┐   │
│  │ React webview                                                         │   │
│  │                                                                       │   │
│  │  Home ── BookGrid / BookList (cursor-paginated)                       │   │
│  │  Reader ── Foliate.js (EPUB) / PDF.js (PDF)                           │   │
│  │  Settings Modal (7 homes)                                             │   │
│  │  Popovers: LookupPopover, TranslationPopover, HighlightToolbar       │   │
│  │  Side panels: AI chat, bookmarks, highlights, vocab                  │   │
│  └────────────────────────────────┬──────────────────────────────────────┘   │
│                                   │ Tauri IPC (invoke + event emitter)       │
│                                   ▼                                          │
│  ┌────────────────────┐  ┌─────────────────┐  ┌──────────────────────────┐  │
│  │ commands/           │  │ ai/              │  │ sync/                    │  │
│  │  books, bookmarks,  │  │  anthropic       │  │  writer   (chokepoint)  │  │
│  │  collections, chats,│  │  openai_compat   │  │  log      (JSONL)       │  │
│  │  vocab, translation,│  │  oauth           │  │  replay   (LWW merge)   │  │
│  │  settings, ai,      │  │                  │  │  watcher  (notify)      │  │
│  │  sync, oauth, app   │  │                  │  │  snapshot               │  │
│  └────────┬───────────┘  └────────┬─────────┘  │  merge, peers, device   │  │
│           │                       │             └────────────┬─────────────┘  │
│           │                       │                          │                │
│           ▼                       ▼                          ▼                │
│  ┌─────────────────┐  ┌─────────────────────┐  ┌──────────────────────────┐  │
│  │ lantern.db         │  │ AI provider API     │  │ iCloud ubiquity          │  │
│  │ (SQLite WAL,     │  │ (OpenAI, Anthropic, │  │ container                │  │
│  │  1 write+4 read) │  │  Ollama, custom)    │  │                          │  │
│  ├─────────────────┤  └─────────────────────┘  │  books/   (EPUB/PDF)     │  │
│  │ secrets.db       │                           │  covers/  (.img blobs)   │  │
│  │ (credentials,    │                           │  logs/    (per-device    │  │
│  │  never synced)   │                           │           JSONL)         │  │
│  └─────────────────┘                            │  snapshots/              │  │
│                                                  └──────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────┘

Separate process (no Tauri runtime):
┌──────────────────────────┐
│ lantern mcp                │  stdio binary, shares WAL SQLite
│  (MCP server for Claude  │  with the desktop app.
│   Code, Codex, etc.)     │  .mcp-notify sentinel for
└──────────────────────────┘  write-back coordination.
```

**Three distinct subsystems.** The commands layer is a thin Tauri IPC surface — each command reads/writes SQLite and returns. The AI layer streams LLM responses over per-request event channels. The sync layer is the interesting one: it sits alongside the commands as a mutation observer, capturing every write as an event and replaying peer events on the other end.

**What's not in the picture.** The webview knows nothing about sync. It calls `invoke("import_book")` or `invoke("save_bookmark")` like any local app. The SyncWriter intercepts those mutations at the Rust layer, transparently enqueuing events. The frontend never constructs, reads, or acknowledges sync events directly.

**The invariant this picture encodes.** `lantern.db` is the single source of truth for the running app. The JSONL event logs are a replication transport, not a primary store. If you deleted every `.jsonl` file and every peer snapshot, the app would still work — it just wouldn't sync. This is the opposite of Runner's architecture (where the NDJSON *is* the primary store). The difference is intentional: a reading app needs fast indexed queries over 300+ books; an event log is the wrong shape for that.

Lantern started as a fork of [Quill](https://github.com/yicheng47/quill), and for a long time only the user-visible layer carried the new name — the binary, the MCP registration key, the database filename and the sync hash tags all still said `quill` internally. That is no longer true: as of v2.6.0 the internal identifiers match the product name. The only `quill` strings left in the code are upstream attribution and a handful of frozen byte literals that name what the *old* app wrote (the v1.4 vault AAD tag, the legacy Keychain service, the pre-rename bundle ids and database filename read by the one-time migrations).

## 2. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Desktop shell | **Tauri 2** | Rust-native, small binary, WebKit2 webview. Ships `.dmg` + `.nsis`. |
| Backend | **Rust** | Owns SQLite, sync engine, AI streaming, EPUB/PDF parsing. One language for all backend concerns. |
| Frontend | **React 19 + TypeScript** | Familiar, fast, no SSR concerns inside Tauri. |
| Styling | **Tailwind CSS 4** | Utility-first; theme tokens via CSS variables. |
| EPUB rendering | **Foliate.js** (vendored source) | Best open-source EPUB renderer. Handles CFI positions, pagination, search, annotations. |
| PDF rendering | **PDF.js** (`pdfjs-dist`, bundled) | Standard. Shipped inside the app bundle, no network fetch; `public/foliate-js/pdf-compat.js` picks a matched build for the running WebKit (see `public/foliate-js/LANTERN.md`). |
| Persistence | **SQLite via `rusqlite`** (WAL mode, one write connection + a pool of four read connections) | All app state — library, highlights, chats, settings, sync metadata. WAL gives concurrent readers + one writer without blocking. |
| Secrets | **Separate SQLite** (`secrets.db`) | API keys, OAuth tokens. Never synced, never exposed through bulk settings queries. |
| Sync transport | **Append-only JSONL per device** | Peer-to-peer via iCloud file sync. Each device writes its own log; peers replay each other's. |
| File watching | **`notify` crate** | Watches iCloud directory for peer log changes + `.mcp-notify` sentinel. |
| AI providers | **reqwest + streaming** | Direct HTTP to OpenAI, Anthropic, Ollama, or any OpenAI-compatible endpoint. Provider-agnostic. |
| MCP | **`rmcp` crate** | Model Context Protocol server for AI coding assistants. Stdio transport. |
| i18n | **i18next + react-i18next** | English + 简体中文. All UI strings externalized. |
| Icons | **Phosphor** (`@phosphor-icons/react`), only through `src/components/icons.ts` | One line weight across the app; swapping the set is a one-file change. |
| Logging | **`tauri-plugin-log`** + panic hook | Rotated file logs (10MB × 3). Panic hook captures backtraces before the logger initializes. |
| Auto-update | **`tauri-plugin-updater`** | Signed updates from GitHub Releases with minisign verification. |

**Platform targets.** macOS (Apple Silicon) and Windows (x64, NSIS installer) on the desktop; iPhone through TestFlight; Android as an APK attached to every release. Intel macOS is not a distributed target. Sync runs over iCloud Drive on Apple devices and over a WebDAV cloud drive everywhere (§5.9); an Apple device with both switched on relays between the two.

## 3. Domain model

Lantern's domain is a personal reading library. The objects are simpler than Runner's — there's no config-vs-runtime split because reading is inherently stateful (you're always mid-book).

### 3.1 Relationship diagram

```
┌─ Library ──────────────────────────────────────────────────────────────────┐
│                                                                            │
│   Book ──────────────── file (EPUB or PDF, stored in data_dir/books/)     │
│    │                     cover_data (BLOB in SQLite + .img in iCloud)     │
│    │                                                                       │
│    ├── Bookmarks[]       (CFI position + label)                           │
│    ├── Highlights[]      (CFI range + color + note + text_content)        │
│    ├── Chats[]           (per-book AI conversation threads)               │
│    │    └── ChatMessages[]  (role + content, persisted)                   │
│    └── progress / status / current_cfi  (reading state)                   │
│                                                                            │
│   Collection ─── CollectionBooks (M:N junction) ─── Book                  │
│    (named group with sort_order)                                           │
│                                                                            │
│   VocabWord              (word + definition + context + mastery_level,    │
│    (optionally linked     spaced-repetition tracking)                     │
│     to a book)                                                             │
│                                                                            │
│   Settings               (key-value pairs: theme, language, AI config,    │
│                            per-book reader prefs via `book:{id}:{key}`)   │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘

┌─ Sync metadata (internal, prefixed with underscore) ───────────────────────┐
│                                                                             │
│   _pending_publish       outbox: events awaiting flush to device log       │
│   _replay_state          per-peer watermarks (last replayed ULID)          │
│   _tombstones            deletion markers (entity_id + entity_type)        │
│   DeviceIdentity         UUID + name, persisted at .device-identity file   │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Book is the central entity.** Almost everything hangs off a book — bookmarks, highlights, and chats. The exceptions are vocab words (which may reference a book but exist independently) and collections (which group books without owning them).

### 3.2 Book — *one imported ebook*

An EPUB or PDF file imported into the library. Carries metadata (title, author, description, pages, genre), reading state (status, progress percentage, current CFI position), and a cover image stored as a BLOB in SQLite.

Two identifying fields:
- **`id`** — UUID, assigned at import. Stable across sync.
- **`file_path`** — relative path under `data_dir/books/`. The file may be evicted by iCloud (replaced with a `.icloud` placeholder); `available` is computed at query time.

Cover storage is dual: `cover_data` BLOB in SQLite for fast rendering (the frontend receives a `data:image/…;base64,…` URI), plus a `covers/{book_id}.img` file in iCloud for sync transport. The BLOB is authoritative; the `.img` file is a transport artifact.

### 3.3 Collection — *a named group of books*

Flat list (no nesting). Each collection has a `sort_order` for drag-and-drop reordering in the sidebar. Books can belong to multiple collections. The junction table `collection_books` is the M:N link.

### 3.4 Chat — *an AI conversation thread anchored to a book*

Multiple chats per book. Each chat has a title and a list of messages (role: user/assistant, content). Chat messages retain the highlighted passage that triggered them as context. The AI provider sees the full message history on each turn.

### 3.5 Settings — *key-value configuration store*

All settings live in a single `settings` table (`key TEXT PRIMARY KEY, value TEXT`). App-wide settings use bare keys (`theme`, `language`, `ai_provider`). Per-book settings use the convention `book:{id}:{key}` (e.g., `book:abc-123:font_size`).

Sensitive settings (API keys, OAuth tokens) live in `secrets.db`, not the main settings table. The `get_all_settings` command never returns secret values.

## 4. Storage — *two databases, two directories*

### 4.1 Directory layout

```
~/Library/Application Support/com.klaragraff.lantern/  (local_dir — always local, never synced)
├── lantern.db                             materialized view of all app state
├── lantern.db-wal                         WAL journal
├── secrets.db                           API keys, OAuth tokens
├── .device-identity                     this device's UUID + name
├── .icloud_setting                      marker: sync is enabled (contains data_dir path)
└── .mcp-notify                          sentinel JSON for MCP write-back

When sync is DISABLED, blobs also live here:
├── books/                               EPUB/PDF files
└── covers/                              cover images

When sync is ENABLED, blobs move to the user-selected iCloud Drive folder:
~/Library/Mobile Documents/<selected-folder>/          (data_dir)
├── books/                               EPUB/PDF files (iCloud-synced)
├── covers/                              cover .img files (iCloud-synced)
├── logs/                                per-device JSONL event logs
│   ├── {device-a-uuid}.jsonl
│   └── {device-b-uuid}.jsonl
│   └── {device-uuid}.snapshot.json      compacted state snapshot, beside its log
└── manifest.jsonl                       peer metadata (name, platform, version)
```

**Why two directories.** `lantern.db` must never be synced via iCloud file sync — SQLite and file-level sync are incompatible (WAL corruption, partial writes, lock conflicts). The solution: keep the database local, sync the event logs, and let each device build its own materialized view from the shared logs.

### 4.2 Connections: one writer, four readers

`Db` holds these connections to the same database file:
- **Write connection** (`db.conn`, a `ConnMutex`) — the only one in the app. Every mutation takes its lock, so writes are serialized in the process.
- **Read pool** (`db.reader()`, `READ_POOL_SIZE` = 4 read-only connections) — queries that don't need to see an uncommitted write. WAL mode lets reads proceed concurrently with the writer.

Rules for the write lock (see §12 for the why):
- **Only SQL inside the lock.** Tokenizing, scoring, reading files and parsing large JSON happen before the lock is taken; the closure only runs statements.
- **Background loops yield.** `ConnMutex` counts threads blocked in `lock()`. A batch loop (sync replay, index rebuild, cover backfill) calls `ConnMutex::yield_to_waiters()` between batches, which lets queued writers in first (bounded at 100 ms).
- **Sync timestamps are taken inside the lock** (`SyncWriter::with_tx_now` / `with_stamped_tx`), so commit order and timestamp order agree. `next_logical_timestamp` is private to `sync/`, and a test fails if it is called anywhere else.

The `Db::init_split(local_dir, data_dir)` constructor separates the database location (always `local_dir/lantern.db`) from the blob storage location (`data_dir`, which may be iCloud). This split is the key architectural decision that makes sync possible.

### 4.3 Secrets store

`secrets.db` is a separate SQLite file with a single `secrets` table. It exists because:
- Secrets must never appear in sync logs (event payloads would expose them to iCloud).
- The `get_all_settings` bulk query must not accidentally return API keys.
- Legacy migration: early versions stored secrets in the main settings table; on first launch, the app moves them to `secrets.db` and deletes the originals.

## 5. Sync architecture — *event-sourced, peer-to-peer*

Lantern syncs across devices without a server. Each device writes its mutations to a local JSONL event log in the selected iCloud Drive folder; iCloud syncs those files to other devices; each device replays peer logs into its local database.

### 5.1 The sync loop

```
Device A                              iCloud                              Device B
─────────                             ──────                              ─────────

User imports a book
  → commands::books::import_book()
    → SyncWriter.with_tx(|conn| {
        INSERT INTO books ...;        // DB mutation
        INSERT INTO _pending_publish  // enqueue event
      })
    → SyncWriter.flush()
      → APPEND logs/device-a.jsonl    ──── iCloud file sync ────→  logs/device-a.jsonl
                                                                   │
                                                                   ▼
                                                          notify watcher fires
                                                            → ReplayEngine.tick()
                                                              → read device-a.jsonl
                                                                from watermark
                                                              → for each event:
                                                                LWW merge into DB
                                                              → update watermark
```

**SyncWriter is the single chokepoint.** Every mutation in the app — import, delete, bookmark, highlight, progress update, settings change — goes through `SyncWriter.with_tx()`. This method takes a closure, runs it in a SQLite transaction, and simultaneously enqueues the corresponding sync event in `_pending_publish`. The transaction ensures the DB write and the event enqueue are atomic.

**Why not write directly to the JSONL?** Two reasons: (1) iCloud may be temporarily unreachable, so the outbox (`_pending_publish`) buffers events until flush succeeds; (2) the two-phase approach lets us batch multiple events into a single JSONL append for efficiency.

### 5.2 Event schema

Each event in the JSONL log is one line:

```jsonc
{
  "id":          "01HG3K...",              // ULID, monotonic per device
  "device_uuid": "abc-123",
  "device_name": "Jason's MacBook Pro",
  "ts_ms":       1716825600000,            // millisecond timestamp
  "body": {
    "BookImport": {                        // discriminant tag
      "id": "book-uuid",
      "title": "...",
      "author": "...",
      // ... full book metadata
    }
  }
}
```

The `body` field is a Rust enum (`EventBody`) serialized as an externally-tagged JSON object. Event types include: `BookImport`, `BookUpdate`, `BookDelete`, `BookmarkAdd`, `BookmarkRemove`, `HighlightAdd`, `HighlightRemove`, `HighlightUpdate`, `CollectionCreate`, `CollectionRename`, `CollectionDelete`, `CollectionAddBook`, `CollectionRemoveBook`, `VocabAdd`, `VocabRemove`, `SettingsUpdate`.

### 5.3 LWW merge — *last-write-wins conflict resolution*

When replaying a peer event, the merge logic compares timestamps:

1. Look up the entity in the local DB.
2. If the local `updated_at` is newer than the event's `ts_ms`, skip (local wins).
3. If the event's `ts_ms` is newer, apply the change (peer wins).
4. Tie-break: if timestamps are equal, the lexicographically greater `device_uuid` wins. Deterministic, no coordination needed.

**Why LWW.** For a personal reading app, last-write-wins is the right tradeoff. Conflicts are rare (one user, multiple devices, usually not editing the same book simultaneously). When they happen, the most recent action is almost always the intended one. More sophisticated CRDTs would add complexity without meaningful benefit.

**Progress throttling.** Page turns fire rapidly. Without throttling, a single reading session would generate hundreds of events. SyncWriter coalesces progress updates: at most one progress event per book per 2-second window. Semantic transitions (`mark_finished`, `mark_reading`) bypass the throttle because they carry intent, not just a percentage.

### 5.4 Cover sync — *dual storage*

Covers posed a unique challenge: they're binary blobs (10KB–500KB each) that don't fit well in JSONL event payloads. The solution is dual storage:

- **`cover_data` BLOB in SQLite** — the authoritative copy. The shelf does not render it directly (see thumbnails below); `get_book` returns it only when asked with `full_cover: true`. New imports are scaled to at most 2048 px on the long edge, the same rule as a picked cover.
- **`covers/{book_id}.img` in iCloud** — the transport copy. A dedicated cover-writer background thread writes these files asynchronously when sync is enabled.

On the receiving end, `ingest_peer_covers()` reads `.img` files from the iCloud covers directory and writes them into the local database as BLOBs. The three-phase pattern prevents lock contention: (1) read-only query for candidates, (2) file I/O with no DB lock held, (3) brief write lock per cover.

Snapshots exclude `cover_data` to keep them small (metadata only). Covers sync exclusively via `.img` files.

**Thumbnails (local cache, never synced).** Every cover gets a small JPEG (540 px long edge, quality 70) in `local_dir/cover-thumbs/`, written by `commands/books/thumbs.rs` on import, on a cover change and when a cover arrives through sync; a background backfill fills in missing ones and announces them with `cover-thumbs-ready`. `list_books` and `query_books_lite` carry only the thumbnail's path (`cover_thumb`), and the webview loads it by address through the asset protocol. A 300-book shelf page went from 7.8 MB of JSON to 11 KB. Losing the directory costs only a regeneration; the originals stay where they were.

### 5.5 Snapshots and log compaction

Over time, per-device logs grow. Snapshots provide a checkpoint:

1. **`sync_compact`** dumps the current DB state as a snapshot (all books, collections, highlights, etc. minus cover BLOBs).
2. The snapshot replaces the device's JSONL log — peers can bootstrap from the snapshot instead of replaying the full history.
3. Old log entries before the snapshot watermark can be pruned.

**Size limits.** Every file in the sync folder is read by other devices with caps, and a file over a cap is unreadable for them as a whole. So the rule is that **the writer never produces a file over the reader's cap** (`AGENTS.md`). The numbers, from the constants in `sync/log.rs`, `sync/snapshot/mod.rs` and `sync/snapshot/compact.rs`:

| Limit | Value | Constant | What happens at the limit |
|---|---|---|---|
| One log line (one event) | 256 KB | `MAX_LOG_LINE_BYTES` | The writer refuses the whole batch (`SYNC_EVENT_TOO_LARGE`) before a byte reaches the file. A reader that meets a longer line rejects the whole file. |
| Whole log, as a peer reads it | 16 MB or 20,000 events | `MAX_LOG_FILE_BYTES`, `MAX_LOG_EVENTS` | A peer skips the whole log over either cap. The device's own log is read without these two caps (only the line cap), so a device that crossed them can still open and compact it. Before each batch the writer checks that the log plus the batch stays under both; if not, and compaction cannot make room, the batch stays in the outbox. |
| Compaction threshold | 2 MB or 5,000 events (or 30 days) | `COMPACT_LOG_BYTE_THRESHOLD`, `COMPACT_LOG_EVENT_THRESHOLD`, `COMPACT_AGE_THRESHOLD_MS` | When the log plus the next batch would cross it, the flush compacts first, so the log stays near the threshold, far under the read caps. A failed compaction is not retried by the flush for 60 s (the tick and the settings button still retry); the third failure in a row is logged as an error. |
| One flush batch | 1,000 events or 1 MB | `MAX_APPEND_BATCH_EVENTS`, `MAX_APPEND_BATCH_BYTES` | A large outbox is written in batches with compaction in between. Outbox rows are deleted only after their batch is in the log. |
| Snapshot | 64 MB | `MAX_SNAPSHOT_BYTES` | Compaction measures the serialized snapshot first and refuses to write one over the limit (`SYNC_SNAPSHOT_TOO_LARGE`); the old snapshot and the log stay as they were. Once the log is also full, uploads pause; this device keeps every change locally. Sync settings show "upload paused", the reason, and the size of the refused snapshot. |

For scale (measured in `snapshot_size_of_10k_words_and_10k_chat_messages`): 10,000 words with ~1 KB cards are 17.8 MB, 10,000 chat messages 11.1 MB. Splitting the snapshot is on the roadmap ([`sync-snapshot-chunking.md`](../roadmap/sync-snapshot-chunking.md)) for when real libraries approach 20 MB.

### 5.6 SyncWriter modes

SyncWriter has three modes, reflecting the app's lifecycle:

| Mode | Behavior | When |
|---|---|---|
| **Disabled** | Mutations hit SQLite only. No events enqueued. | Sync not enabled. |
| **Queue-only** | Events enqueued in `_pending_publish` but not flushed to JSONL. | Sync enabled, but engine still booting (background thread). |
| **Enabled** | Events enqueued and flushed to the device's JSONL log. | Sync fully booted. |

The queue-only mode prevents the app from blocking on iCloud I/O during launch. The user can interact immediately; events buffer locally and flush once the sync engine finishes its initial tick.

### 5.7 Watcher and replay

`sync::watcher::spawn()` uses the `notify` crate to watch the iCloud `logs/` directory. When a peer's JSONL file changes, it triggers `ReplayEngine::tick()`, which reads new events from that peer (using the stored watermark in `_replay_state`) and applies them via LWW merge.

The watcher also handles:
- **iCloud placeholders** — `.icloud` files that indicate the real file is evicted. The watcher calls `trigger_download_file` to request iCloud download and skips to the next tick.
- **Peer discovery** — new `.jsonl` files in the logs directory mean a new device has joined.

### 5.8 Export and import between devices

`sync::transfer` (settings → 书库与同步 → 导出与导入) bridges devices that share no sync folder. An export is a `.lantern` zip holding `manifest.json` (with the `sync::compat` `v` / `min_reader`), a full `Snapshot` (`dump_state`), covers, imported fonts and, optionally, the book files. An import merges it through `Snapshot::apply_peer` under a peer id derived from (importer, source device); with sync on the snapshot is also written to `logs/<derived>.snapshot.json`, so every device in the group reads it as one more peer. The importer is that file's only writer (`owned_sync_files`); it stays in the folder until a newer import from the same source replaces it or this device leaves sync (`remove_owned_imports`). Deleting it earlier strands a member that has not read it yet — see `sync/snapshot/import_as_peer_tests.rs`. The one accepted cost: if this device turns sync off before every member has read the file, those members get the data only once this device syncs again (its next snapshot carries it).

An import is refused unless this build understands the whole file (`sync::compat` Skip counts as Stop), and when this device's state merged with the file would not fit in one snapshot (64 MB): every device compacts from its whole local state, so the whole group would stop uploading.

The confirm dialog measures that on a scratch copy of this device's synced tables (`ESTIMATE_TABLES`: no cover images, AI caches or vectors) with only the file applied; a copy left by a forced quit is removed at the next start, so this device's own rows are never put through a peer's checks; the import measures again on the real merge inside its transaction and rolls back, taking back the files it copied, when it does not fit. Near the cap (a 60 MB file into a 2 MB library) the check peaks at about 80 MB of heap and the import at about 160 MB (`merged_size_check_memory_near_the_cap`). If the commit fails after the snapshot is already in the sync folder, the record and files stay and this device's next sync pass merges the file like any peer's.

### 5.9 Cloud-drive transport (WebDAV)

For devices without iCloud (Windows, Android), `sync::remote` moves the sync folder's files to and from a WebDAV drive (坚果云 or another server) under a fixed `Lantern/` folder. `data_dir` is then an ordinary local folder with the iCloud layout, so the engine above is unchanged; the transport moves bytes, never parses a log, and applies the same read caps before fetching. Ownership is by file name: own files go up only and stop on a remote change made by another install, other devices' files come down only, shared content is compared three ways against a last-synced record kept in the local app folder. A file missing on one side is never taken for a deletion: remote deletions come only from an explicit queue (with a confirmation brake) and from "remove device", local ones only from the engine's tombstones. Uploads are atomic (temporary name, then `MOVE`), downloads land by rename and resume with `Range`. Details and the pacing constants: [`docs/impls/webdav-transport.md`](../impls/webdav-transport.md). The app starts it from Settings → 书库与同步: sign-in in [`docs/impls/webdav-settings.md`](../impls/webdav-settings.md), the per-device iCloud / cloud-drive switches and the relay in [`docs/impls/sync-channel-switches.md`](../impls/sync-channel-switches.md), the phone side in [`docs/impls/android-cloud-sync.md`](../impls/android-cloud-sync.md).

## 6. Boot sequence

```
main.rs
  ├─ argv contains "mcp" → mcp_stdio_main()  (§7, separate process)
  └─ else → run()

run()
  1. Install panic hook (before logger, so early panics still get captured)
  2. Init tauri-plugin-log (file + stdout in debug)
  3. Build Tauri app with plugins: log, opener, dialog, fs, os
  4. setup() callback:
     a. Resolve local_dir (~/Library/Application Support/com.klaragraff.lantern[-dev]/)
     b. Self-heal: if lantern.db missing but .icloud_setting exists, clear stale marker
     c. Resolve ubiquity_dir (iCloud container) if sync enabled
     d. Load or create DeviceIdentity
     e. Resolve data_dir (iCloud if sync, else local)
     f. Db::init_split(local_dir, data_dir) → runs every pending migration in migrations/ (001–088 at v4.0.0), returns needs_cover_backfill
     g. Create SyncWriter (queue-only if sync enabled)
     h. Init Secrets store, migrate legacy secrets
     i. Manage Tauri state: Db, Secrets, DeviceIdentity, SyncWriter, SyncState, LocalDir
     j. If sync enabled + iCloud reachable:
          spawn background thread → boot_sync_engine()
            → open EventLog, create ReplayEngine, spawn watcher
            → initial tick (replay peer events)
            → chained backfill: cover files → BLOBs, then BLOBs → .img files
     k. If non-sync + needs_cover_backfill:
          spawn background thread → db.backfill_cover_data()
  5. Frontend mounts → invoke("app_ready") → window.show()
```

**Why async boot.** The sync engine touches iCloud — network I/O that can take seconds. If this ran on the setup thread, the user would see a white screen. Instead, setup installs state and returns immediately; the sync engine boots in the background. The frontend shows the library from local SQLite while sync catches up.

**Self-healing.** The stale-marker check (step 4b) handles the edge case where a user deletes `lantern.db` via Finder but leaves `.icloud_setting` intact. Without this, the app would try to boot sync without a database.

## 7. MCP server — *AI coding assistant integration*

`lantern mcp` is a separate process that serves the Model Context Protocol over stdin/stdout. It gives AI coding assistants (Claude Code, Codex) read (and optionally write) access to the user's library.

**Why a separate process.** MCP clients expect a stdio binary they can spawn. Running inside the Tauri process would require exposing a socket, complicating the security model. A separate process shares the WAL-mode SQLite safely — concurrent readers are free, and the single-writer constraint is already handled by SQLite's locking.

**Write-back coordination.** When MCP write access is enabled, the subprocess mutates the database and touches `.mcp-notify` (a sentinel JSON file). The main app's filesystem watcher detects this and refreshes the UI. This avoids polling and keeps the two processes decoupled.

**Tools exposed:** library (list/search/import books), chats (list/create), vocab (add/remove/list), highlights (list), and collections (list/add/remove books).

## 8. AI integration — *provider-agnostic streaming*

### 8.1 Provider abstraction

Lantern supports multiple AI providers through a common streaming interface:

| Provider | Module | Auth |
|---|---|---|
| OpenAI | `ai::openai_compat` | API key or OAuth |
| Anthropic | `ai::anthropic` | API key |
| Ollama | `ai::openai_compat` | None (local) |
| Custom (OpenAI-compatible) | `ai::openai_compat` | API key |

The `openai_compat` module handles any endpoint that speaks the OpenAI chat completions API. Ollama and custom providers use this path with a different `base_url`.

### 8.2 Streaming via event channels

AI responses stream via Tauri event emitter, not command return values. Each request gets a unique channel ID:

```
Frontend: invoke("ai_lookup", { word, sentence, ... })
Backend:  → compose prompt with book context
          → POST to provider API with streaming
          → for each chunk: app.emit("ai-lookup-response", { id, chunk })
          → final: app.emit("ai-lookup-response", { id, done: true })
Frontend: listen("ai-lookup-response") → append chunks to UI
```

This pattern avoids holding the Tauri command channel open for the full response duration (which can be 10+ seconds). The frontend can render incrementally.

A discussion answer goes one step further: the backend owns it (`commands/ai/answer.rs`). It is claimed when `ai_chat` accepts the question (one per discussion at a time), written to the local `chat_answer_drafts` table while it streams, and stored as one `chat_messages` row and one sync event once it settles; an answer cut off by an error, Stop or a quit keeps its text with `metadata.incomplete` (a quit before the first word leaves only a local mark that offers to ask again). Its events carry a sequence number, so closing the panel does not cancel it and a reopened panel picks it up from `ai_chat_answer_snapshot`. See [`chat-answer-resume.md`](../impls/chat-answer-resume.md).

### 8.3 AI features

| Feature | Entry point | Behavior |
|---|---|---|
| **Lookup** | Select text → popover | Streamed definition with book context (title, author, surrounding passage). |
| **Chat** | Side panel | Multi-turn per book. Full history sent on each turn. Persisted in `chats`/`chat_messages` by the backend as each answer settles; a cut-off answer offers 接着写. |
| **Translation** | Select text → popover | Passage-level streaming translation. Results are ephemeral; copy what you need from the popover. |

All AI features respect the user's configured language. The system prompt adapts: if the user's language is Chinese, explanations come back in Chinese.

## 9. Frontend architecture

### 9.1 Routing

Two routes, both top-level:
- **`/`** — Home (library). BookGrid or BookList view, sidebar with collections, chats, and saved items such as Vocab, plus search + filter and drag-drop import.
- **`/reader/:bookId`** — Reader. A route in the main window (the shelf preloads its code when idle, so opening a book does not suspend). "Open in new window" in the book menu still opens a second window where the platform allows one. Foliate.js for EPUB, PDF.js for PDF.
- **`/book/:id`** — Book details. **`/flashcards`** — Review.

### 9.2 State management

No global state library. Each domain has a custom hook that wraps Tauri `invoke` calls:

| Hook | Domain |
|---|---|
| `useBooks` | Library: fetch (cursor-paginated), import, delete, backfill covers |
| `useCollections` | Collections: CRUD, reorder, add/remove books |
| `useBookmarks` | Bookmarks: add/remove, navigate by CFI |
| `useChats` | Chat sessions: create/rename/delete, save messages |
| `useAiChat` | Discussions: compose requests, follow the answer the backend is writing (and pick it up again after the panel reopens) |
| `useDictionary` | Vocab: add/remove, mastery tracking, review |
| `useSettings` | App + per-book settings: get/set, theme, language |
| `useUpdateChecker` | Auto-update: check GitHub releases, prompt install |

### 9.3 Reader integration

The Reader page embeds Foliate.js (EPUB) or PDF.js (PDF) in an iframe. Communication between React and the renderer uses `postMessage`:

- **React → renderer:** navigate to CFI, apply theme, set font/size/margins.
- **Renderer → React:** text selection (triggers lookup/translation popovers), page turn (triggers progress save), chapter change (updates TOC highlight).

The reader normally lives in the main window as a route. A reader opened with "Open in new window" is an independent Tauri window. Closing the main window hides it on macOS (standard Mac convention); extra reader windows close normally. The main window reappears on dock icon click.

## 10. Build and release

### 10.1 CI pipeline

| Workflow | Trigger | Steps |
|---|---|---|
| `ci.yaml` | Pull request, and every push to `main` (each `main` commit gets its own run; only PR runs cancel older ones) | `npm audit`, TypeScript checks, ESLint (incl. the type-scale check), unit tests, build + reader Safari 15 compatibility, browser smoke incl. the startup command budget, doc link check, `cargo audit`, `cargo clippy`, `cargo test --all-features`, the large sync-log tests |
| `reader-marks-gate.yml` | PRs touching the reader, `passive-vocab`, `public/foliate-js/` or `scripts/perf/` | The `marks` probes and the decoration equivalence check; fails on the count limits in `scripts/perf/budgets.mjs` (no time limits) |
| `perf.yml` | Manual | Both halves of `scripts/perf` on ubuntu + Chromium; summary table on the run page |
| `release.yml` | `v*` tag push; manual = rehearsal under a pre-release tag name | Check the tag against the version files, render the notes from `docs/releases/v<version>.md`, build macOS (Apple Silicon) + Windows into a draft GitHub release (Developer ID signing and notarization when Apple credentials are configured and the tag is stable), write the download section from the build results, check and label the six assets, and call `ios-testflight.yml` (upload on a stable tag, unsigned build only on a pre-release) |
| `ios-testflight.yml` | Called by `release.yml`; manual for re-uploads; PRs touching the iPhone project (unsigned build) | Build, sign and upload the iPhone app, hand it to the public TestFlight group with "What to Test", submit for Beta App Review |
| `release-candidate.yml` | Manual, before a release | Every real-window E2E workflow, the iPhone simulator smoke test and the sync tests against one commit, then one result table on the run page |
| `sync-compat-fixtures.yml` | A stable release is published | Writes that version's sync log and snapshot with the released code and opens a PR adding them to `src-tauri/tests/fixtures/sync-compat/` |

### 10.2 Release process

The version lives in seven files and the notes in one; scripts write everything else from them. The `release` skill (`.agents/skills/release/SKILL.md`) has the full procedure.

1. Write `docs/releases/v{version}.md` (format: `docs/releases/README.md`).
2. `node scripts/bump-version.mjs {version}` — `package.json`, `package-lock.json`, `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, and both version keys of the iOS `Info.plist` and of `project.yml`, its xcodegen source (an Android `versionCode` is derived from the same number when that project exists). `--check` verifies they agree; `ci.yaml` runs it.
3. Commit to `main`; run `release-candidate.yml` and read its table.
4. Tag `v{version}` and push it (maple's confirmation; from maple's Mac).
5. `release.yml` builds macOS and Windows into a draft release whose body, `latest.json` notes and download section all come from the notes file and the build results, checks and labels the assets, and uploads the iPhone build to TestFlight with the same notes.
6. Publish the draft. `sync-compat-fixtures.yml` then opens the PR with this version's sync samples.

In-app updates use `tauri-plugin-updater` (pinned to 2.14.1) with `createUpdaterArtifacts: true`: `release.yml` builds signed updater artifacts for macOS and Windows and attaches them to the draft release. Installed apps see an update only after the release is **published**; a tag with `-` is a pre-release. (An earlier version of this document said there was no updater, and before that described one polling the *upstream* Quill releases; neither is current.)

### 10.3 Dev/prod isolation

Debug builds use `com.klaragraff.lantern-dev` as the runtime bundle identifier for app-data and log paths. This keeps a `npm run tauri dev` session isolated from production data.

## 11. Key dependencies

### Backend (`Cargo.toml`)

| Crate | Purpose |
|---|---|
| `tauri` 2 + plugins | Desktop shell, dialog, fs, updater, process, opener, log |
| `rusqlite` 0.43 (bundled) | SQLite with WAL mode |
| `tokio` | Async runtime (sync channels, timers, networking) |
| `reqwest` 0.13 | HTTP client for AI provider APIs (streaming) |
| `rmcp` 3.1 | MCP protocol server |
| `epub` 2 | EPUB metadata and content extraction |
| `lopdf` 0.42 | PDF metadata extraction (title, author, page count) |
| `notify` 6 | Filesystem watcher (iCloud logs + MCP sentinel) |
| `serde` / `serde_json` | Serialization for events, IPC, settings |
| `jiff` 1 | The clock, dates as text, the device's time zone (all behind `src/time.rs`) |
| `uuid` / `ulid` | Book IDs (UUID v4), event IDs (ULID for time-ordering) |
| `sha2` / `base64` | Content hashing, cover encoding |
| `objc2` / `objc2-foundation` | macOS-only: NSFileCoordinator for iCloud APIs |
| `gethostname` | Device name for sync peer metadata |
| `toml_edit` | Round-trip TOML editing (MCP config in `~/.codex/config.toml`) |

### Frontend (`package.json`)

| Package | Purpose |
|---|---|
| `react` 19 / `react-dom` | UI framework |
| `react-router` 8 | Client-side routing (Home ↔ Reader) |
| `tailwindcss` 4 | Utility CSS |
| `@tauri-apps/api` 2 + plugins | Tauri IPC, dialog, fs, updater, process, opener |
| `i18next` + `react-i18next` | Internationalization (en, zh) |
| `@phosphor-icons/react` | Icon set, imported only through `src/components/icons.ts` |
| `react-markdown` | Markdown rendering in AI chat responses |
| `vite` 7 | Build tool + dev server |
| `typescript` 5.8 | Type safety |

### Vendored code

| Vendored copy | Path | Purpose |
|---|---|---|
| `foliate-js` | `public/foliate-js/` | EPUB rendering engine, edited in place (`LANTERN.md` records how it differs from upstream) |

## 12. Performance architecture

The 2026-12 performance round ([review](../reviews/archive/performance-architecture-review-2026-12-02.md)) found that the slow paths shared one habit: on any change, re-read the whole list, repaint the whole chapter, or do the work on the wrong thread. These are the pieces it added; each section says the rule to keep.

### 12.1 Reader: mark store and incremental decorations

- **Mark store** (`src/pages/reader/mark-store.ts`, shared through `ReaderMarkStoreContext`). Opening a book reads each mark list once (highlights, vocabulary, lookup marks, word-mark rules and exceptions). After that, a notification that names a word is answered with `reader_marks_for_word` for just that word. Changes that bypass notifications (sync, MCP, another window) are caught by comparing `reader_marks_revision` (per-book versions kept by triggers, migrations 087–088) on window focus and on a chapter load; an unchanged revision means no reads and no repaint.
- **Incremental drawing.** A chapter is tokenized once into a word index; adding or removing a word touches only its occurrences. Gloss positions are measured before any write, and the overlay re-measures after the last write, so one change costs at most one forced layout.
- **Fallback switch.** `reader_incremental_decorations = "false"` sends every change down the old whole-chapter repaint. A whole-style change (marker style, theme) takes that path anyway. Scheduled for removal two weeks after v4.0.0 ships without a related report ([roadmap](../roadmap/after-performance-round.md)).
- **Rules:** never create a `Range` in a loop over marks (live Ranges make every later DOM mutation slower, until GC); in a chapter, do all writes before any position read, because WebKit re-lays out the whole chapter on each forced layout (84 ms on a 220,000-character chapter, against under 1 ms in Chromium). Time-slicing a chapter paint is worse on WebKit for the same reason. Design: [`docs/impls/archive/reader-incremental-decorations.md`](../impls/archive/reader-incremental-decorations.md).

### 12.2 Background work

- **Write lock:** one writer, only SQL inside the lock, batch loops yield, timestamps inside the lock (§4.2).
- **Job queue** (`src-tauri/src/background_jobs.rs`). Index builds and difficulty counts after an import, conversion, text preparation or OCR, and the manual "rebuild index" / "recompute difficulty", go through one queue. At most `min(READ_POOL_SIZE − 1, max(2, cores − 2))` jobs run (2 on 4 cores, 3 from 5 cores up), so a foreground read always finds a free connection. `Waiting` jobs (someone is looking) run before `Batch` jobs; the same (kind, book) is not queued twice. Books left at "computing" by a quit are re-queued on launch. Conversion, text preparation, coverage and thumbnail backfill are not in the queue yet (roadmap).
- **AI request throttle** (`src-tauri/src/ai/rate_limit.rs`). One throttle per AI service (address + key or account + model), shared by every feature that uses it. Starts at 20 requests at once, adds 2 after 20 successes that used the room it had, up to 64. A rate limit (429 without an allowance code) halves it and pauses background work for `retry-after`, else a jittered 2–60 s backoff; an overload (5xx/529) takes a quarter off. Background requests wait out limits and are sent again inside the router, without a cooldown and without counting as a failure; at one request at a time, five limits without `retry-after` in a row, or ten minutes of waiting, is reported as `still_busy`. A reader's request goes first, background leaves it one slot, and only a `retry-after` of 3 s or less is waited out in place. Before its first token a background request may sit in a provider's queue up to 10 minutes (DeepSeek). The learned limit is kept on this device in `ai_rate_limits` (never synced) and forgotten after a day. A spent balance, a refused key or `still_busy` stops a batch at once (`router::stops_batch`). Each wait a background request takes is noted for its model in memory (`rate_limit::note_slowed`); the 自动分析 page reads it through `ai_slowed_at` and says background work slowed down for three minutes after the last one, unless the model is held for the reader (`docs/impls/ai-failure-messages.md`).
- **Hot commands off the main thread.** Read commands and the frequent writes (`update_reading_progress`, `record_reading_session`, `ensure_word_mark_rule`) are `#[tauri::command(async)]`, so the main thread does not wait on the write lock.

### 12.3 Paid AI results kept by input

`ai_result_cache` (migration 086, local only, never synced) stores grounding sentences, summaries and alias replies under a hash of the full request + output limit + model name. Embeddings that are still valid are parked in `book_chunk_vector_pool` during a re-chunk and moved back by input hash. A forced rebuild of unchanged text makes 0 model calls (test `paid::tests::rebuild::a_forced_rebuild_buys_nothing_twice`). Manual "regenerate" buttons still call the model. The vector index keeps one copy per chunk (`book_chunk_embeddings`, scanned per book). `ai_reuse_paid_results = "false"` switches all of it off; that switch is also scheduled for removal two weeks after v4.0.0.

### 12.4 Measuring

`scripts/perf/` holds the probes and the large fixture (300-book shelf, up to 5,000 words, a 256 KB-section book, a 21,000-row synced library). `scripts/perf/run.sh frontend|backend` runs them; `run.sh compare <ref>` builds both sides and alternates them; `budgets.mjs` holds the count limits that CI enforces. See [`scripts/perf/README.md`](../../scripts/perf/README.md). Hard limits only go on counts (commands, Ranges, repaints, rows, bytes); times are recorded, compared before a release, never gated.
