# Lantern — where things live

The map an agent reads instead of the whole repository: what each directory owns, and which file to open for a given kind of change. How the pieces work together (runtime, data model, sync protocol) is in [overview.md](overview.md); how docs are layered is in [../README.md](../README.md).

**This file is checked.** `npm run check:docs` fails when a directory below is added or removed without its row, when a row has no description, and when a generated table no longer matches the code. `npm run check:docs -- --fix` adds the missing rows (you write the description) and regenerates the tables.

## Where to make a change

| To change… | Open | Also touch | Guarded by |
| --- | --- | --- | --- |
| A colour, radius, shadow, spacing or type token | `src/index.css` (`@theme`, then the dark scope and `.scheme-light`) | the current UI spec | `scripts/check-color-scheme.mjs`, `scripts/check-type-scale.mjs` |
| A duration, curve, entrance or exit | `src/index.css` (Motion block), `src/components/motion.ts` | `src/components/presence.tsx` for exits | — |
| A shared control (button, field, menu, switch, segmented, sheet, toast) | `src/components/ui/` | every caller you migrate | `scripts/check-settings-selection.mjs`, ESLint |
| An icon | `src/components/icons.ts` (the only import of the icon set) | — | ESLint `no-restricted-imports` |
| A settings row or page | `src/components/settings/` (`settings-sections.ts` holds the homes) | `src/i18n/*.json` | `scripts/check-settings-selection.mjs`, `npm run smoke:ci` (hint overflow) |
| A setting's storage or whether it syncs | `src-tauri/src/commands/settings.rs`, `src-tauri/src/sync/events.rs` (`is_syncable_setting`), `src-tauri/src/sync/compat.rs` | `src/hooks/useSettings.ts` | `compat_fingerprint_matches_the_wire_shape` |
| A page or route | `src/App.tsx`, `src/pages/` | `src/components/workspaces.ts` for a nav-rail workspace | `npm run smoke:ci` |
| Any user-facing text | `src/i18n/en.json` and `src/i18n/zh.json` (same key in both) | — | `tests/i18n-keys.test.ts` |
| Something that differs by OS | `src/services/platform.ts` (frontend), `src-tauri/src/platform/` (Rust) | — | ESLint, `scripts/check-platform-cfg.mjs` |
| A Tauri command | `src-tauri/src/commands/<domain>.rs`, registered in `src-tauri/src/lib.rs` (`generate_handler!`) | `harness/invoke-fixtures.ts` (the browser harness's fake answer) | `cargo test`, `npm run smoke:ci` |
| A database table or column | a new `src-tauri/migrations/NNN_*.sql`, listed in `src-tauri/src/db.rs` | the sync event if the data syncs | `sync-compat-fixtures.yml` |
| What goes on the sync wire | `src-tauri/src/sync/events.rs`, `src-tauri/src/sync/compat.rs` (read AGENTS.md "Sync format versions" first) | every platform in the same release | compat fingerprint test |
| A mutating command's sync event | `src-tauri/src/sync/writer.rs` (`SyncWriter`, the one chokepoint) | — | `cargo test` |
| Credentials or AI-service sync | `src-tauri/src/secrets.rs`, `src-tauri/src/credential_sync.rs` | `docs/impls/credential-sync.md` | doc drift (`scripts/doc-drift.json`) |
| An AI provider or prompt | `src-tauri/src/ai/` (providers), `src-tauri/src/commands/ai/` (what the app asks) | — | `cargo test` |
| The MCP server | `src-tauri/src/mcp/` | — | `src-tauri/tests/mcp_binary.rs` |
| The reader's page, marks or page turns | `src/pages/Reader.tsx`, `src/pages/reader/` | `public/foliate-js/` (vendored, edit in place) | `reader-marks-gate.yml`, `npm run check:reader-compat` |
| A CI check | `scripts/check-*.mjs`, wired into `package.json` (`lint`) or `.github/workflows/ci.yaml` | `docs/guide/checks.md` | `npm run check:docs` (every check is listed) |
| A release step or version number | `scripts/bump-version.mjs`, `docs/releases/`, `.github/workflows/release.yml` | `.agents/skills/release/SKILL.md` | `bump-version.mjs --check`, `release-notes.mjs check` |
| A doc that is now history | `node scripts/archive-doc.mjs <file>` | — | `npm run check:docs` |

## Directories

### Repository root

<!-- map: . (dirs) -->
| Path | What it owns |
| --- | --- |
| `.agents/` | Workflow skills shared by every assistant (`/release`, `/ship`, `/bug`, `/feature`); `.claude/skills` mirrors them |
| `.cargo/` | Cargo settings for the workspace root |
| `.claude/` | Claude Code settings, launch config and the skill mirror |
| `.github/` | CI: workflows, their helper scripts, the shared test-assets action, issue templates |
| `assets/` | Source art: the app icon sources (`icon-src/`) and README screenshots |
| `design/` | The Pencil design file; the current visual rules live in `src/index.css` and the docs, not here |
| `docs/` | Everything written for people and agents; layers explained in `docs/README.md` |
| `harness/` | The browser harness: the real frontend against a fake Tauri backend, for smoke runs and screenshots |
| `public/` | Files served as-is: the vendored reader engine and bundled fonts |
| `scripts/` | Build, release, CI-check and end-to-end scripts |
| `src/` | The React frontend |
| `src-tauri/` | The Rust backend, native projects and app configuration |
| `tests/` | Frontend unit tests (`node --test`) and their fixtures |
<!-- /map -->

### Frontend: `src/`

<!-- map: src (dirs, *.tsx, *.ts, *.css) -->
| Path | What it owns |
| --- | --- |
| `App.tsx` | The window: providers, routes, the page stage that animates route changes |
| `main.tsx` | Boot: fonts, i18n, the React root |
| `index.css` | Every design token (colour, type, radius, spacing, shadow, motion) and the shared component classes |
| `vite-env.d.ts` | Vite's type shims |
| `assets/` | Images imported by components |
| `components/` | Every component that is not a whole page, plus the small modules they share |
| `hooks/` | Data hooks (`useSettings`, `useBooks`, `useAiChat`, …): the frontend's way to call the backend |
| `i18n/` | `en.json` and `zh.json` (one flat key set) and the i18next setup |
| `ocr/` | Types shared by the OCR screens |
| `pages/` | The four routed pages and the modules only one page uses |
| `services/` | App-wide services with no UI: platform identity, zoom, updates, haptics, window chrome |
| `utils/` | Small pure helpers (time, clipboard, covers, reader window placement) |
<!-- /map -->

### Components: `src/components/`

Loose files in this directory are one component or one small module each; the subdirectories are the larger families.

<!-- map: src/components (dirs) -->
| Path | What it owns |
| --- | --- |
| `ai-markdown/` | Rendering AI answers: Markdown, citation and quote chips, the streaming tail |
| `command-palette/` | ⌘K: the library palette and the reader's chapter palette |
| `composer/` | The discussion composer: the floating capsule, its "+" and "…" menus, the rotating prompts, "jump to latest" |
| `learning-card/` | The cards that open beside a looked-up word or sentence (explain, pregloss, sentence gloss, weave) |
| `onboarding/` | First-run steps and the hints that follow them |
| `profile/` | The learner profile editor and its dialogs |
| `qa/` | The 讨论 (Discuss) workspace's conversation list and timeline |
| `review/` | The review board and its piles |
| `settings/` | Settings: one file per pane, the shared row/group/notice pieces, `settings-sections.ts` (the homes) |
| `speech/` | Read-aloud and pronunciation: players, routing, the playback bar |
| `ui/` | The shared controls every screen uses (Button, Input, Select, Segmented, Toggle, Chip, Slider, Stepper, OptionMenu, BottomSheet, Toast, …) |
| `vocab/` | 生词本: entries, details, mastery, the card snapshot |
| `book-page-list/` | The 「书页」 list the 笔记 and 讨论 pages share: entries grouped by book, the row menu (long press, right click, hover 「…」) |
<!-- /map -->

### Pages: `src/pages/`

<!-- map: src/pages (dirs, *.tsx) -->
| Path | What it owns |
| --- | --- |
| `BookDetails.tsx` | `/book/:id`: one book's facts, coverage and actions |
| `FlashcardReview.tsx` | `/flashcards`: the review session |
| `Home.tsx` | `/`: the library and the nav-rail workspaces (生词本, 笔记, 讨论, 阅读记录) |
| `Reader.tsx` | `/reader/:bookId`: the reading surface and its chrome |
| `ReadingStats.tsx` | The 阅读记录 workspace's page |
| `book-details/` | Book details' sections (coverage, difficulty) |
| `flashcards/` | Review keyboard handling |
| `home/` | The home dashboard above the shelf |
| `reader/` | Everything only the reader uses: foliate wiring, marks, page turns, progress, side panels, dock morph |
| `reading-stats/` | 阅读记录's data adapters and session tracking |
<!-- /map -->

The router's pages, generated from `src/App.tsx`:

<!-- generated: routes -->
| Path | Page | File |
| --- | --- | --- |
| `/` | `Home` | `src/pages/Home.tsx` |
| `/reader/:bookId` | `Reader` | `src/pages/Reader.tsx` |
| `/book/:id` | `BookDetails` | `src/pages/BookDetails.tsx` |
| `/flashcards` | `FlashcardReview` | `src/pages/FlashcardReview.tsx` |
<!-- /generated -->

### Backend: `src-tauri/`

<!-- map: src-tauri (dirs) -->
| Path | What it owns |
| --- | --- |
| `.cargo/` | `cargo audit` exceptions |
| `capabilities/` | Tauri permission sets per platform family |
| `gen/` | The native projects Tauri generates and we keep: `apple/` (iPhone, `project.yml` carries the version) and `android/` |
| `icons/` | Built app icons for every platform (regenerate with `scripts/build-app-icons.mjs`) |
| `macos/` | The Developer ID provisioning profile the Mac build embeds |
| `migrations/` | SQL migrations, numbered; each is listed in `src/db.rs` |
| `src/` | The Rust crate |
| `tests/` | Integration tests and fixtures (the MCP binary, recorded sync files) |
| `vendor/` | Patched copies of crates.io crates, wired in by `[patch.crates-io]`; each one's `LANTERN.md` says what changed and when to drop it |
<!-- /map -->

<!-- map: src-tauri/src (dirs, *.rs) -->
| Path | What it owns |
| --- | --- |
| `ai/` | AI providers (Anthropic, OpenAI-compatible, Responses, OAuth), routing and streaming; `grounding/` is book retrieval |
| `calibration/` | Level calibration from reading behaviour |
| `commands/` | Every Tauri command, one file or folder per domain |
| `credential_sync/` | The cloud-drive record store for AI-service sync |
| `mastery/` | Word mastery: evidence store and scoring |
| `mcp/` | The MCP server (`lantern mcp`) and its tools |
| `platform/` | Everything that differs by OS, behind ordinary functions (the only place a platform `cfg` may go) |
| `sync/` | The event-log sync engine |
| `time/` | Tests for `time.rs`: chrono's answers written down before it left, and the device's zone against the C library |
| `word_frequency/` | The English word-frequency bands |
| `background_jobs.rs` | One queue for heavy per-book work behind the reader |
| `backup.rs` | Keeping regenerable files out of the phone's backup |
| `credential_sync.rs` | Syncing AI services and their keys across the reader's devices |
| `db.rs` | The SQLite pool (one writer, four readers) and the migration list |
| `epub.rs` | EPUB parsing for import and metadata |
| `error.rs` | `AppError` / `AppResult` |
| `lib.rs` | App setup: plugins, state, the command list, startup |
| `lifecycle.rs` | Quiescing background work before the OS suspends the app |
| `main.rs` | The binary entry (app or `lantern mcp`) |
| `panic_hook.rs` | Writing panics to the log before anything else |
| `pdfium.rs` | The process-wide PDFium binding |
| `reset.rs` | 重置全部数据 |
| `restore.rs` | 从备份恢复 |
| `secrets.rs` | `secrets.db`: API keys and OAuth tokens, never synced as plain data |
| `startup_failure.rs` | What launch does when the database or key store will not open |
| `time.rs` | The clock and the calendar: now in milliseconds, dates as text, the device's time zone |
| `tls.rs` | The process-wide TLS backend |
<!-- /map -->

<!-- map: src-tauri/src/commands (dirs) -->
| Path | What it owns |
| --- | --- |
| `ai/` | AI commands: chat, explain, lookup, learning cards, book index, routing |
| `books/` | Import, conversion, queries, thumbnails, PDF text |
| `coverage/` | Tests for book coverage (the command is `coverage.rs`) |
| `level_observation/` | Tests for level observation (the command is `level_observation.rs`) |
| `ocr/` | Scanned-PDF OCR: package, jobs, backends |
<!-- /map -->

<!-- map: src-tauri/src/sync (dirs, *.rs) -->
| Path | What it owns |
| --- | --- |
| `remote/` | The WebDAV transport (cloud drive) and the relay between iCloud and a drive |
| `snapshot/` | Snapshots: write, compact, apply |
| `transfer/` | Tests for export/import between devices |
| `book_fields.rs` | Per-field clocks for book rows |
| `compat.rs` | What a reader does with a unit written by a newer build: the only place versions are compared |
| `compat_fixture.rs` | Recorded sync files per released version, and their generator |
| `compat_tests.rs` | Older reader meets newer units, end to end |
| `covers.rs` | Cover files in the sync folder |
| `device.rs` | This install's stable device id |
| `events.rs` | The event schema: what goes on the wire |
| `log.rs` | The append-only per-device JSONL log |
| `merge.rs` | Deterministic per-event merge |
| `migration.rs` | The `.sync_setting` file: which folder, whether the engine boots |
| `mod.rs` | The engine's wiring |
| `peers.rs` | The peer manifest |
| `replay.rs` | `ReplayEngine::tick()`: converging with peers |
| `transfer.rs` | Export to / import from another device |
| `validation.rs` | Checks on incoming events |
| `watcher.rs` | Watching the shared folder and triggering replay |
| `writer.rs` | `SyncWriter`: the chokepoint every mutating command goes through |
<!-- /map -->

<!-- map: src-tauri/src/platform (dirs, *.rs) -->
| Path | What it owns |
| --- | --- |
| `android/` | Android: speech, TLS roots |
| `icloud/` | iCloud downloads and cellular gating |
| `update/` | Self-update: desktop updater and Android APK |
| `background_task.rs` | Extra time to finish sync after the app leaves the screen |
| `book_intake.rs` | Books handed over by the OS as something other than a path |
| `calibre.rs` | Where Calibre's `ebook-convert` may be installed on each OS |
| `icloud.rs` | iCloud Drive presence checks |
| `icloud_query.rs` | `NSMetadataQuery` as a second wake-up for the sync watcher |
| `keychain.rs` | iCloud Keychain as the AI-service record store |
| `mod.rs` | The platform facade: ordinary functions, one per difference |
| `network.rs` | Metered-connection detection |
| `open_files.rs` | Books opened from the file manager on Windows and Linux: launch arguments, and a second launch handing them to the running app |
| `paths.rs` | Where this build keeps its files on each OS |
| `process.rs` | Starting background helper programs (no console window on Windows) |
| `timezone.rs` | The device's time zone (CoreFoundation on Apple, the APEX copy of the zone rules on Android) |
| `traffic_lights.rs` | Placing the macOS window buttons |
<!-- /map -->

### Tooling

<!-- map: scripts (dirs) -->
| Path | What it owns |
| --- | --- |
| `lib/` | Shell helpers shared by the end-to-end scripts |
| `mac-runner/` | Setup and guards for the self-hosted Mac runner (`docs/guide/mac-runner.md`) |
| `ocr-runtime/` | Building the OCR runtime package |
| `perf/` | Performance probes and their budgets (`perf/README.md`) |
| `codemods/` | One-off rewrites kept for the next drift (`icon-ladder.mjs`: icon sizes onto the six steps) |
<!-- /map -->

Loose files in `scripts/`: `check-*.mjs` are the checks (listed in [../guide/checks.md](../guide/checks.md)); `e2e-*` drive end-to-end runs; `bump-version.mjs`, `release-*.mjs`, `update-notes.mjs` and `testflight-distribute.mjs` are the release; `build-*.mjs` build assets; `smoke-ci.mjs` and `shoot-readme.mjs` drive the harness.

<!-- map: harness (dirs) -->
| Path | What it owns |
| --- | --- |
| `books/` | Where to put a real EPUB for a local harness run |
| `promo/` | Scenes for README and promo screenshots (`?shot=`) |
| `tauri/` | The fake `@tauri-apps/*` packages the harness swaps in |
<!-- /map -->

<!-- map: public (dirs) -->
| Path | What it owns |
| --- | --- |
| `foliate-js/` | The vendored reader engine, edited in place; `LANTERN.md` records why it differs from upstream |
| `fonts/` | Bundled UI and reading fonts |
<!-- /map -->

<!-- map: .github (dirs) -->
| Path | What it owns |
| --- | --- |
| `ISSUE_TEMPLATE/` | Issue forms |
| `actions/` | The shared test-assets action (cached test books) |
| `scripts/` | Helpers the workflows run (`batch-gate.py`, the system icon renderer) |
| `workflows/` | Every workflow; the table below says what starts each one |
<!-- /map -->

<!-- map: docs (dirs) -->
| Path | What it owns |
| --- | --- |
| `arch/` | Current: how the app is built (this map, the overview) |
| `audits/` | History: one-off studies |
| `features/` | Product specs; shipped ones in `archive/` |
| `guide/` | Current: how to verify, release, run the Mac runner, and what each check holds |
| `impls/` | Implementation plans that still owe work; shipped ones in `archive/` |
| `promo/` | Launch and social-post drafts |
| `releases/` | Release notes, one file per version (the release page and update prompt are built from them) |
| `reviews/` | History: audits, acceptance reports and reviews |
| `roadmap/` | Milestones and direction |
| `design/` | Current: the interface, motion and copy specs, and the glossary (`terms.json`) |
| `testing/` | History: manual test plans for past releases |
<!-- /map -->

### Workflows

Generated from `.github/workflows/`. Which ones gate a merge and which run in batches: [../guide/verification.md](../guide/verification.md).

<!-- generated: workflows -->
| Workflow | File | Starts on |
| --- | --- | --- |
| Android build | `android-build.yml` | PR (some paths), push to main (some paths), schedule, called by others, manual |
| Android compile check | `android-check.yml` | PR (some paths), manual |
| Android smoke | `android-smoke.yml` | PR (some paths), push to main (some paths), schedule, manual |
| Android cloud-drive sync | `android-sync.yml` | PR (some paths), push to main (some paths), schedule, manual |
| Batch verify | `batch-verify.yml` | push to main, schedule, manual |
| Cache report | `cache-report.yml` | PR (some paths), schedule, manual |
| Calibre on Windows | `calibre-windows.yml` | PR (some paths), called by others, manual |
| CI | `ci.yaml` | PR, push to main, manual |
| Cover decoding | `cover-decode.yml` | PR (some paths), called by others, manual |
| Dependency audit | `dependency-audit.yml` | PR (some paths), push to main (some paths), schedule, manual |
| Docs guard | `docs-guard.yml` | PR, push to main |
| E2E backup and restore | `e2e-backup-restore.yml` | PR (some paths), called by others, manual |
| E2E dock morph | `e2e-dock-morph.yml` | PR (some paths), called by others, manual |
| E2E images | `e2e-images.yml` | PR (some paths), called by others, manual |
| E2E iOS Simulator | `e2e-ios-sim.yml` | PR (some paths), called by others, manual |
| E2E macOS windows (one build) | `e2e-mac-windows.yml` | PR (some paths), called by others, manual |
| E2E open with | `e2e-open-with.yml` | PR (some paths), called by others, manual |
| E2E pages | `e2e-pages.yml` | PR (some paths), called by others, manual |
| E2E pregloss | `e2e-pregloss.yml` | PR (some paths), called by others, manual |
| E2E sync between devices | `e2e-sync-interop.yml` | PR (some paths), schedule, manual |
| E2E UI latency | `e2e-ui-latency.yml` | PR (some paths), called by others, manual |
| E2E auto-update (Windows) | `e2e-updater-windows.yml` | PR (some paths), called by others, manual |
| E2E weave | `e2e-weave.yml` | PR (some paths), called by others, manual |
| E2E window chrome | `e2e-window-chrome.yml` | PR (some paths), called by others, manual |
| E2E window zoom | `e2e-window-zoom.yml` | PR (some paths), called by others, manual |
| HTTPS on macOS and Windows | `https-tls.yml` | PR (some paths), called by others, manual |
| Icon Composer render | `icon-composer.yml` | PR (some paths), manual |
| App icons | `icons-check.yml` | PR (some paths), manual |
| iOS TestFlight | `ios-testflight.yml` | PR (some paths), called by others, manual |
| Mac health kick | `mac-health-kick.yml` | after another workflow |
| Mac health | `mac-health.yml` | schedule, manual |
| Mac route | `mac-route.yml` | called by others |
| Mac runner self-test | `mac-runner-selftest.yml` | PR (some paths), manual |
| Notary Check | `notary-check.yml` | manual |
| Notary Probe | `notary-probe.yml` | manual |
| OCR runtime | `ocr-runtime.yml` | tag push, manual |
| Perf probes | `perf.yml` | called by others, manual |
| Reader marks gate | `reader-marks-gate.yml` | PR (some paths), push to main (some paths), manual |
| Release candidate | `release-candidate.yml` | manual |
| Release | `release.yml` | tag push, manual |
| Sync compat fixtures | `sync-compat-fixtures.yml` | manual, release |
| Sync on macOS and Windows | `sync-compat-os.yml` | PR (some paths), manual |
| Transfer memory (iOS Simulator) | `transfer-memory-ios-sim.yml` | PR (some paths), manual |
| Warm caches | `warm-caches.yml` | push to main (some paths), schedule, manual |
<!-- /generated -->

### npm scripts

<!-- generated: npm-scripts -->
| Command | Runs |
| --- | --- |
| `npm run dev` | `vite` |
| `npm run build` | `tsc && vite build && npm run build:reader-assets && npm run check:reader-compat` |
| `npm run build:reader-assets` | `node scripts/build-reader-assets.mjs` |
| `npm run check:reader-compat` | `node scripts/check-reader-compat.mjs` |
| `npm run check:docs` | `node scripts/check-docs.mjs` |
| `npm run check:design` | `node scripts/check-design.mjs` |
| `npm run test:unit` | `node --experimental-strip-types --test tests/*.test.ts` |
| `npm run typecheck:tests` | `tsc --noEmit -p tsconfig.tests.json` |
| `npm run smoke` | `vite --config vite.config.harness.ts` |
| `npm run smoke:ci` | `node scripts/smoke-ci.mjs` |
| `npm run patrol` | `node scripts/patrol.mjs` |
| `npm run preview` | `vite preview` |
| `npm run tauri` | `tauri` |
| `npm run package` | `tauri build` |
| `npm run lint` | `eslint src/ harness/ && node scripts/check-type-scale.mjs && node scripts/check-settings-selection.mjs && node scripts/check-color-scheme.mjs && node scripts/check-platform-cfg.mjs && node scripts/check-workflow-concurrency.mjs && node scripts/check-design.mjs` |
<!-- /generated -->
