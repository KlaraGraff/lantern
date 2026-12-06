# Security Notes

## Local Credentials

Lantern stores API keys and OAuth tokens in the local-only `secrets.db`. Routine saves, model discovery, connection tests, reading lookups, and AI chats read that database directly and do not access the operating-system credential store. Credential values are filtered from settings APIs, never returned to the webview, never written to logs, and never included in library sync, snapshots, or the MCP surface.

The database uses SQLite `secure_delete=ON` with `journal_mode=DELETE`, avoiding a long-lived WAL history of replaced credentials. On Unix platforms, `secrets.db` and its transient SQLite journal are restricted to the current user (`0600`). `secure_delete` applies to SQLite-managed pages; it cannot erase Time Machine copies, filesystem snapshots, storage-device history, or data already copied by another process. This is intentionally local plaintext storage: another process already running as the same operating-system user may be able to read it. The tradeoff avoids repeated Keychain authorization prompts, similar to common local developer credential files. Disk encryption and a protected user account remain important.

### The Retired v1.4 Vault

Lantern no longer reads credentials from the operating-system credential store at startup or
during AI use; the only keychain traffic is the sync channel described below. Two inherited import paths were removed
in v2.6.0: the v1.4 AES-GCM vault, whose master key lived in the Keychain under the pre-fork
service id `com.ryoyamada.quill`, and a still older layout that kept one Keychain item per
credential. With them went the `aes-gcm`, `zeroize`, `keyring`, and `security-framework`
dependencies.

Opening `secrets.db` now drops the three tables those paths used (`encrypted_secrets`,
`legacy_secret_candidates`, `secret_migration_tombstones`) rather than leaving rows behind that
nothing can read. Nothing is deleted from the Keychain: a credential that only ever lived there
is still there, and Lantern simply stops looking. If a very old install still had an unimported
credential, the fix is to re-enter the API key in AI settings, the same as setting one up for
the first time.

### Syncing Credentials Across Devices

AI services, with their API keys, sync between a reader's own devices through iCloud Keychain on Apple platforms (`src-tauri/src/credential_sync.rs`; design in [credential-sync](../impls/credential-sync.md)). Each service is one synchronizable generic-password item in the data protection keychain, so Apple encrypts it end to end and no Lantern server exists to see it. Locally the keys stay in `secrets.db`; the keychain is the channel, not the store. OAuth tokens never sync, and nothing credential-bearing enters the iCloud event log, snapshots, library backups, or exports.

Keychain sync needs a stable signed identity with a keychain access group. The iPhone build has one through its App Store provisioning profile. A Mac build needs an embedded Developer ID provisioning profile; ad-hoc and development builds get `errSecMissingEntitlement`, report sync as unavailable, and keep everything local. Verify signing for the specific release using the [macOS distribution guide](macos-distribution.md), rather than assuming every version shares the same signing status.

## MCP Data Access

Lantern's local MCP subprocess can read library metadata, collections, book full-text indexes and existing summaries, highlights, bookmarks, notes, vocabulary review state, lookup history, word marks, the user's CEFR language profile, and chat history. Full-text search and summaries apply the same global and per-book spoiler-guard settings as in-app book chat. MCP has no bypass parameter.

MCP full-text search is lexical FTS only. It does not read embedding vectors, request embeddings, generate summaries, or make any other model call. Lookup-history responses omit raw AI result JSON and provider-profile identifiers; device identity and sync infrastructure are also excluded. Language assessments are read-only through MCP: creating, editing, deleting, and estimating assessments remain in the app.

Mutating tools, including batch book/collection operations and on-demand local index construction, require the explicit **Allow write access** setting. The setting is checked again for every write so revoking it takes effect during an existing MCP session.

## Content Security Policy

The application deliberately keeps `style-src 'unsafe-inline'` in its Tauri CSP. The React reader and vendored Foliate engine apply reader-theme and pagination styles at runtime, including style attributes and injected style blocks. Script execution remains restricted to `script-src 'self'`; no raw AI or book HTML is executed. Removing inline styles requires a Foliate-compatible nonce or stylesheet-API migration and must be verified against EPUB, PDF, and text reader flows before changing the policy.

The packaged policy (`csp`) does not allow the Vite dev server. `devCsp` is the same policy plus `http://localhost:1430` and `ws://localhost:1430` (the dev server and its hot reload); Tauri picks it only for `tauri dev`, a build without the `custom-protocol` feature. Keep the two identical apart from those two sources (`tests/tauri-csp.test.ts`). Tauri 2 puts no CSP on the dev server's pages on the desktop (checked 2026-12-05), so a CSP mistake never shows in `tauri dev`: check a change in a `tauri build --debug` build, which uses `csp`, and let the Mac and Windows batch run it. The July 2026 outage where no EPUB, PDF or MOBI book opened came from a CSP directive and showed only in packaged builds.
