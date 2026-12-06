# Lantern Agent Guide

Repo-wide guide for every coding assistant (Claude Code, Codex, others). Shared conventions live here; tool-specific files (`CLAUDE.md` etc.) are compatibility entrypoints that point back to this file. Portable workflow skills live under `.agents/skills`.

## Read first: what to read before changing what

Find the row for your change and read those docs before writing code. You do not need to read the whole repository: [`docs/arch/map.md`](docs/arch/map.md) says which file owns what. Only current docs count; anything under an `archive/` (or in `docs/reviews/`, `docs/audits/`, `docs/testing/`) is history, not instructions ([`docs/README.md`](docs/README.md)). Every check below fails with a message that says how to fix it; [`docs/guide/checks.md`](docs/guide/checks.md) lists them all.

| You are changing… | Read first | Checked by |
| --- | --- | --- |
| Anything: where does it live? | [`docs/arch/map.md`](docs/arch/map.md) | `npm run check:docs` (the map covers every directory) |
| How the parts fit (runtime, data model, sync, AI) | [`docs/arch/overview.md`](docs/arch/overview.md) | — |
| Anything a reader sees: a new screen, dialog, menu, button, a new style | [`docs/design/ui.md`](docs/design/ui.md) (tokens, shared components, same kind same look, and «a style the spec does not cover»: ask maple with pictures first) | `npm run check:design` |
| Colours, light and dark | [`docs/design/ui.md`](docs/design/ui.md#colour); CLAUDE.md "Light and dark are scopes"; [`docs/impls/color-scheme-scope.md`](docs/impls/color-scheme-scope.md) | `npm run check:design`; `scripts/check-color-scheme.mjs`; `npm run smoke:ci` (contrast) |
| Font sizes | CLAUDE.md "Font sizes"; [`docs/impls/type-scale.md`](docs/impls/type-scale.md); [`docs/design/ui.md`](docs/design/ui.md#type) | `scripts/check-type-scale.mjs` |
| Radius, shadows, spacing, menus, dialogs, page headers | [`docs/design/ui.md`](docs/design/ui.md) | `npm run check:design` |
| Motion: entrances, exits, selection, page changes | [`docs/design/motion.md`](docs/design/motion.md) | `npm run check:design` |
| Settings screens | CLAUDE.md "Settings rows"; [`docs/impls/settings-redesign.md`](docs/impls/settings-redesign.md) | `scripts/check-settings-selection.mjs`; `npm run smoke:ci` (hint overflow) |
| Icons | `src/components/icons.ts` | ESLint (`no-restricted-imports`) |
| User-facing text, names of things | [`docs/design/copy.md`](docs/design/copy.md); "Engineering Conventions" below | `npm run check:design`; `tests/i18n-keys.test.ts` |
| Code that differs by OS | "Platform differences" below; `src/services/platform.ts`; `src-tauri/src/platform/mod.rs` | ESLint; `scripts/check-platform-cfg.mjs` |
| Sync wire format, events, snapshots, settings that sync | "Sync format versions" below; `src-tauri/src/sync/compat.rs` | `compat_fingerprint_matches_the_wire_shape`; `sync-compat-fixtures.yml` |
| Credentials, API keys, AI-service sync | CLAUDE.md "Sensitive data"; [`docs/impls/credential-sync.md`](docs/impls/credential-sync.md) | Docs guard (`scripts/doc-drift.json`) |
| Database migrations, export files, backups | "Compatibility (from v4.0.0)" below | `cargo test`; `sync-compat-fixtures.yml` |
| The reader engine (`public/foliate-js/`) | [`public/foliate-js/LANTERN.md`](public/foliate-js/LANTERN.md); the foliate rule below | `reader-marks-gate.yml`; `npm run check:reader-compat`; Docs guard |
| Reader loops, marks, page turns | "Reader loops create no `Range`" below; [`scripts/perf/README.md`](scripts/perf/README.md) | `reader-marks-gate.yml` (`scripts/perf/budgets.mjs`) |
| CI workflows, what runs when | [`docs/guide/verification.md`](docs/guide/verification.md) | `scripts/check-workflow-concurrency.mjs`; Docs guard |
| The self-hosted Mac runner | [`docs/guide/mac-runner.md`](docs/guide/mac-runner.md) | Docs guard |
| A release | `.agents/skills/release/SKILL.md`; [`docs/guide/macos-distribution.md`](docs/guide/macos-distribution.md); [`docs/releases/README.md`](docs/releases/README.md) | `bump-version.mjs --check`; `release-notes.mjs check` |
| A check | [`docs/guide/checks.md`](docs/guide/checks.md) | `npm run check:docs` (every check is listed) |
| Docs, or a doc that is now history | [`docs/README.md`](docs/README.md) | `npm run check:docs`; Docs guard |

## Product

Lantern is an AI-powered desktop ebook reader: EPUB/PDF reading, a local library, and AI lookup, translation, vocabulary, highlights, bookmarks, collections, and cross-device sync.

| Term | Meaning |
| --- | --- |
| Book | Library item backed by an EPUB or PDF file |
| Reader | Reading surface: progress, layout, highlights, bookmarks, AI panels |
| Library | Local SQLite materialized view + book/cover blobs under the active data directory |
| Sync | iCloud event-log sync: append-only logs, snapshots, watcher-driven replay |
| MCP | Local MCP server/client surface letting AI tools inspect or modify the library |

## Stack & Layout

Frontend: React 19, TypeScript, Tailwind CSS 4, Vite, React Router. Backend: Tauri 2, Rust, SQLite (`rusqlite`). Reader engine: `foliate-js` (`public/foliate-js/`). AI: OpenAI-compatible providers plus OAuth-backed OpenAI.

| Path | Contents |
| --- | --- |
| `src/pages/` · `components/` · `hooks/` · `i18n/` | Screens; shared UI incl. `settings/` sections and `ui/` primitives; data hooks; translation JSON |
| `src-tauri/src/commands/` · `sync/` · `mcp/` · `ai/` | Tauri commands; iCloud sync engine; MCP server; AI providers |
| `design/lantern-desktop.pen` | Pencil design source — keep UI aligned with it when a node is referenced |
| `docs/features/` · `impls/` · `guide/` · `roadmap/` · `arch/` | Specs, implementation plans, guides, milestones, architecture; shipped items move to each dir's `archive/`, then `npm run check:docs -- --fix` repoints the links the move broke |

## Working Copy

- Canonical clone: `/Users/OA/Creation/Lantern`. Other clones on this machine are stale — if running elsewhere, say so and stop.
- Start every session with `git fetch origin && git status`; another agent may have moved `main`.
- Working-tree changes you did not make are another agent's in-flight work: inspect and preserve them; never revert, stash, or commit them as your own.
- **Unrelated-change triage:** do not stop at a dirty worktree. First list each changed or untracked path, summarize its diff and overlap with the task, then recommend the safer path: continue with only owned files, use an isolated worktree for a release, or pause only when the changes make correctness impossible to establish. State that recommendation before asking for input. For release work, never include unowned changes; when a clean build is required, prefer an isolated worktree over asking the user to clean or classify another agent's work.
- **Shared-worktree commit discipline** (multiple sessions run concurrently in this one clone; user directive 2026-08-07):
  1. Never `git add .`, `git add -A`, `git add -u`, or `git commit -a`. Stage only explicit file paths you actually changed this round.
  2. Run `git status --short` before every commit. Files you didn't touch are another session's in-flight work — leave them alone: no stash, no checkout, no restore. They are uncommitted on purpose, pending human review.
  3. `src/i18n/zh.json` and `src/i18n/en.json` are the highest-risk files — several sessions add keys to them at once. Edit them only with targeted in-place replacements (never rewrite the whole file), and before committing run `git diff --cached src/i18n/` to confirm every staged key is yours; `git restore --staged` anything that isn't. (Staging these files whole has twice swept a concurrent session's keys into an unrelated commit.)

## Subagent Dispatch

- Explicitly set both model and reasoning effort for every subagent; do not inherit the parent session's settings by default.
- Default to `gpt-6.1-sol` for delegated work. Use the following task-based reasoning defaults and minimums; do not use `gpt-6-luna`.

| Task | Model | Reasoning effort |
| --- | --- | --- |
| Read-only code search, call-chain summaries, information gathering, existing test execution | `gpt-6.1-sol` minimum | `low` minimum |
| Implementation, bug fixes, refactoring, optimization, test changes | `gpt-6.1-sol` minimum | `high` minimum |
| Review, design, tradeoff analysis, complex diagnosis or high-risk implementation | `gpt-6.1-sol` | `high` minimum |

- Use `xhigh` only when the task's risk or lack of machine-verifiable acceptance justifies it. Enable `gpt-6-astra` only when the user explicitly requests it or when a specific task cannot progress with `gpt-6.1-sol`; do not make Astra the default. Escalate an individual task when needed instead of assigning every subagent the most expensive configuration. Keep cross-source synthesis and final judgment in the main conversation.
- Subagents must not stage, commit, push, or publish. The main agent reviews their changes and validation results, requests follow-up work as needed, and handles focused commits under this guide.

## Commands

| Task | Command |
| --- | --- |
| Install · frontend dev · app dev | `npm ci` · `npm run dev` · `npm run tauri dev` |
| Frontend checks | `npx tsc --noEmit` · `npm run lint` · `npm run test:unit` |
| Rust checks | `cd src-tauri && cargo check` / `cargo test` / `cargo clippy -- -D warnings` |
| Build · package | `npm run build` · `npm run package` |

Run the smallest check that covers the change: typecheck + lint for frontend, the relevant `cargo test` target for Rust, sync-focused tests first for sync changes.

**Verification cadence.** A pull request merges on `ci.yaml` (plus the Reader marks gate where it applies) and a code review. macOS/Windows/iOS end-to-end runs, perf comparisons and checks on the maintainer's Mac run once per batch of 3–5 commits (`batch-verify.yml`); a failed batch is localized from the log, else bisected, then fixed or reverted. High-risk changes (sync format, migrations, release/updater, write lock and scheduling, import/export, credentials, platform-only code) pass the end-to-end workflows that cover them on their branch before merging (`batch-verify.yml` itself runs on `main` only). See `docs/guide/verification.md`.

**iOS runtime checks.** `tauri ios dev` embeds the frontend into the Rust binary at compile time, so a cached `lantern` crate ships the *old* bundle no matter how many times the app reinstalls — the app runs, opens books, and logs normally, just from stale code. After changing frontend code, run `cd src-tauri && cargo clean -p lantern` before rebuilding, and confirm what actually shipped with `strings -a <installed>/Lantern.app/Lantern | grep -o 'index-[A-Za-z0-9_-]*\.js'` — it must match the hash in `dist/assets/`. Logs live in the simulator's `Library/Logs/com.klaragraff.lantern-dev/lantern.log`, which is **shared across reinstalls**: always read only past the last `lantern start` marker.

## Restraint

**Write the minimum code that works. Before coding, ask: would a senior engineer call this overcomplicated?** (Adapted from [ponytail-lite](https://github.com/ilindaniel/ponytail-lite).)

Understand the problem first — read the task and the code it touches, trace the real flow end to end — then climb this ladder and stop at the first rung that holds: not needed at all (YAGNI) → already in the codebase → standard library → native platform feature → an installed dependency → one line → only then the minimum working implementation.

- No unrequested abstractions, no avoidable dependencies, no speculative scaffolding.
- Prefer deletion over addition; boring over clever; fewest files; shortest working diff once the problem is understood.
- Bug fix = root cause, not symptom. Grep all callers before editing shared code; fix once where all callers route through.
- For complex asks, deliver the lean version and say what you skipped in the same reply; if the user insists on the full version, build it without re-arguing.
- **Never cut** validation, error handling, security, accessibility, data-loss protection, or real edge cases — and never ship a diff you don't understand.

## Engineering Conventions

- Follow existing local patterns; keep changes scoped to the request; no unrelated refactors.
- Use structured APIs and parsers over ad hoc string manipulation. Comments: rare, intent-only.
- Keep `src/i18n/en.json` and `zh.json` in sync; never hardcode user-facing strings.
- Use `ROW_CONTROL_WIDTH` / `ROW_CONTROL_WIDTH_COMPACT` for settings row controls, not local width literals.
- Sync and file-copy changes are data-safety sensitive: never repoint storage or disable sync until required local files are actually reachable.
- **Platform differences live in one place per side.** Frontend: only `src/services/platform.ts` reads the OS (plugin-os, `navigator.userAgent`/`platform`); everything else asks it for a capability such as `platform.syncMethod` (ESLint enforces it). Rust: per-OS branches (`cfg(target_os …)`, `target_vendor`, `unix`, `windows`, `desktop`, `mobile`) go in `src-tauri/src/platform/` behind ordinary functions; `scripts/check-platform-cfg.mjs` (in `npm run lint`) fails a new one elsewhere, and `scripts/platform-cfg-allowlist.json` lists the older files still to move, with counts that only go down.
- **Never reach into `public/foliate-js/` with `import()`.** Vite copies `/public` verbatim and never runs it through a plugin, but a dynamic `import()` of a variable specifier gets rewritten to `xxx.js?import`, which bypasses the static-file middleware and 404s in dev. The CSP is `script-src 'self'`, so inline scripts, `eval`, `new Function` and `blob:` URLs are all unavailable as workarounds. The one path that satisfies both is a same-origin `<script type="module" src>`: `public/foliate-js/lantern-modules.js` is the bridge that imports those modules by literal path and hangs them on `globalThis.__lanternFoliateModules`, and `src/pages/reader/foliate-modules.ts` loads it. To use another module from there, add it to the bridge's import list. (This shipped as a book-opening outage once; `epubcfi.js` had been failing silently the whole time because `highlight-ranges.ts` swallowed the error.) Related principle worth keeping: a garnish feature must never be able to stop a book from opening — footnote-module load failure now logs a diagnostic and moves on.
- **Reader loops create no `Range`.** A live `Range` slows every later DOM mutation in the chapter, so inside a per-word or per-mark loop reuse one `Range` or work with offsets. `scripts/perf/budgets.mjs` caps Ranges per page turn and per lookup, and the Reader marks gate runs it on changes under `src/pages/reader/`.
- **Under the write lock, only SQL.** File reads, hashing, parsing, network and waiting on other locks happen before taking the single write connection, never while holding it; a long hold shows up as foreground waits (`read_pool_waits`).
- **Sync timestamps are taken under the write lock.** Read the clock inside the same lock that writes the row, so timestamps order the way rows commit; a stamp taken earlier can land behind a later write and replay out of order (#218).
- **Sync files never exceed what the reader accepts.** The side that writes a file in the sync folder keeps it within the limit the reading side enforces (`MAX_LOG_LINE_BYTES`, `MAX_LOG_FILE_BYTES`, `MAX_LOG_EVENTS`, snapshot size); stop or compact rather than write a file other devices will skip.
- **Compatibility (from v4.0.0):** Lantern is distributed (TestFlight, auto-update, soon Android), so database migrations, sync files, export files and backups must keep reading what older versions wrote. Judge compatibility, migration and rollback by data safety and upgrade experience. (Until 4.0.0 the rule was "no compatibility code during testing"; it ended with the 2026-12 roadmap.)
- **Sync format versions.** Every unit on the sync wire — one event, one snapshot section, one synced settings key, one tombstone entity — has a requirement in `src-tauri/src/sync/compat.rs`: `v`, the lowest reader that understands it completely, and `min_reader`, below which a reader must stop at it instead of skipping it. Readers ask `compat::decide`; nothing else compares versions.
  - A change to what goes on the wire (a payload or snapshot row field, a new event type or section, a newly synced settings key, a merge rule) raises `EVENT_SCHEMA_VERSION` / `SNAPSHOT_SCHEMA_VERSION` and gives the changed units that version in the tables. `compat_fingerprint_matches_the_wire_shape` fails until the tables move with the shape.
  - Say in the PR which kind the change is. **Skippable** (`min_reader` below `v`; older readers leave it out and re-read it after upgrading) only for: a brand-new entity type (its events, section and tombstone name all new), append-only rows, or a value under a clock of its own (one settings key, one book field with its own field clock). **Everything else stops older readers** (`min_reader = v`, give the reason): a field added to an existing entity or snapshot section, a partial update under a shared row clock, a change to a merge rule. Skipping any of those makes the re-read lose to clocks applied meanwhile, and devices never converge.
  - To keep older devices syncing, make new content a new entity (like `pregloss_feedback`) or give it its own field clock (like book fields since event v15). Adding a field to an existing entity is allowed, but it is a stop.
  - A field added to an existing entity must mean "unchanged" when absent, never "cleared": older writers keep sending rows without it, and a merge that blanks it erases what newer devices wrote.
  - A settings key that becomes syncable is a wire change like any other: give the key its own entry in `compat::setting_requirement` / `snapshot_setting_requirement`. (Three keys were whitelisted without a version change in 2026; older readers dropped them silently and never recovered them.)
  - Ship a sync format change to every platform in the same release.
- **Implementation judgment:** optimize for the goal, not the literally proposed path. Present alternatives with their key tradeoffs even when the difference is small — the user wants to learn from the discussion. Prefer the materially better option unless the user pinned the path.

## Response Style

- Conclusion first, minimum sufficient information. Compact Markdown tables for multiple rules or comparisons: short headers, one point per cell.
- Design alignment: conclusion, key rules, exceptions, next step only. Simple questions: direct prose, no forced tables.
- Bold marks conclusions, conditions, and thresholds.
- Default budget: one conclusion paragraph plus one table. Exceed it only for boundary conditions, risks, and open questions — or solution-tradeoff discussions, which are exempt from the budget.
- No repeated background, restated points, or self-evident reasoning.

## Commits & Releases

- **Every change lands through a pull request and the merge queue.** `main` refuses direct pushes (ruleset `protect-main`). Push a branch, open a PR, and once the PR's fast checks pass enable auto-merge (`PUT repos/OA-Creation/lantern/pulls/<n>/ccr/auto_merge -f merge_method=squash`): the queue runs the slow checks once on what is about to land and merges. Don't merge `main` into a PR just to catch up; only to resolve a real conflict. See `docs/guide/verification.md` § Merge queue.
- Focused commits, imperative subject, scoped like `fix(sync): keep status reads off the webview thread`. Scopes: `sync`, `commands`, `reader`, `library`, `settings`, `ai`, `mcp`, `ui`, `docs`, `release`. No tool-specific co-author trailers unless asked.
- **Never reuse a published version number.** Once a tag's artifacts were downloadable the number is burned — bump patch even to replace a broken release. (Identically named artifacts with different contents cost a full debugging round on 2026-07-17.)
- Identify builds by commit via Settings → About (`app_build_info` command), not by filename.
- Confirm release completeness from its asset metadata (`gh release view --json assets`): every expected asset present, each name carrying the version, no size implausible for its kind. **Do not download release packages for verification.** Asset metadata proves completeness, not signing or notarization. For the same tag/commit, inspect the actual macOS build branch, signature-verification result, and (for Developer ID builds) Apple notarization acceptance and stapling logs. The workflow chooses Developer ID only when certificate import and identity detection succeed on a non-prerelease tag; prereleases and unavailable identities route to ad-hoc, but neither branch guarantees a successful build. Never infer signing success from configured secrets or a previous version. When runtime or Gatekeeper evidence is needed, verify an already-built local artifact (`codesign`, `spctl`, `stapler`, About commit) and report its provenance and the limit of that evidence; it does not prove the downloaded package's behavior. Ad-hoc release notes must disclose the lack of notarization and the targeted `xattr -dr com.apple.quarantine /Applications/Lantern.app` workaround. Never use that workaround to pass a failed Developer ID verification. See `docs/guide/macos-distribution.md`.
- **Release notes ship in both languages**, Simplified Chinese and English, semantically equivalent, and are written once in `docs/releases/v<version>.md` — the release page, `latest.json` (which the desktop and Android update prompts read), and TestFlight are generated from it. Version numbers change only through `node scripts/bump-version.mjs`. The `release` skill holds the required anchors and per-language sections; follow it there rather than restating the format here.
