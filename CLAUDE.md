# Lantern — Claude Code Instructions

> Shared conventions live in [`AGENTS.md`](AGENTS.md) — read it first. It is the repo-wide guide for every assistant (Claude Code, Codex, others). This file only holds Claude-specific extras.
>
> Two things in `AGENTS.md` matter most and are easy to get wrong:
> - **One clone.** Work in `/Users/OA/Creation/Lantern`. Other clones of this repo exist on this machine; they are stale. Do not work in them.
> - **Commit straight to `main`.** No PR unless the change needs CI to gate it or the user asks. If you do open a PR, merge it in the same turn once CI is green.

## Stack

- **Backend:** Rust, Tauri 2, SQLite (rusqlite), WAL mode
- **Frontend:** React 19, TypeScript, Tailwind CSS 4, Vite, React Router
- **EPUB rendering:** foliate-js (vendored in `/public/foliate-js/` — edit in place, see its `LANTERN.md`)
- **i18n:** i18next + react-i18next (`src/i18n/en.json`, `src/i18n/zh.json`)
- **Icons:** lucide-react
- **CI:** GitHub Actions — `ci.yaml` (runs on pushes to `main` and on PRs), `release.yml` (tag-triggered builds)

## Project Layout

```
src/                    # React frontend
  pages/                # Home, Reader, BookDetails, FlashcardReview (+ per-page subdirs; 词卷 Quiz pages are withdrawn to the `feature/word-quiz` branch)
  components/           # UI components
    ui/                 # Primitives: Button, Input, Select, Slider, Toggle
    settings/           # Settings modal sections (one per tab)
  hooks/                # Custom hooks (useSettings, useBooks, useAiChat, etc.)
  i18n/                 # Translation JSON files
src-tauri/              # Rust backend
  src/commands/         # Tauri command modules
  src/sync/             # iCloud event-log sync engine
  src/mcp/              # MCP server
  src/ai/               # AI provider implementations
  migrations/           # SQL schema files (versioned)
docs/
  features/             # Feature specs (product-level)
    archive/            # Shipped feature specs
  impls/                # Implementation plans (code-level, with Figma design prompts)
    archive/            # Shipped implementation plans
  guide/                # Implementation guides
    archive/            # Completed guides
  roadmap/              # Milestone plans
    archive/            # Completed milestones
```

## Workflow

- **Planning:** For non-trivial features, write a detailed implementation plan to `docs/impls/<feature-name>.md` before coding. Include Figma design prompts (text-based) in the same file. Figma prompts should be high-level — describe intent, structure, and states, not pixel values. Let the design tool handle the details.
- **Feature specs** live in `docs/features/` — these are product-level; don't modify them during implementation.
- **Commits:** Straight to `main` by default — see `AGENTS.md`. On the rare branch, one commit (amend) unless told otherwise.
- **Backend tests:** Write unit tests for new backend commands before moving to frontend.
- **Cargo.lock:** Run `cargo check` after version bumps to sync `Cargo.lock` before committing.
- **Version bumps & releases:** Tag with `v` prefix, push tag to trigger release CI.
- **Pre-release health check:** Before every `/release`, run a repo-wide health check (stale branches, outdated docs, dangling references; prune the issue ledger) and report only the conclusions to the user.

## Skills (slash commands)

- `/release` — Bump version, tag, push, wait for CI, publish GitHub release with notes
- `/feature` — Create, list, or manage feature specs (`docs/features/`) and GitHub issues
- `/bug` — Report, list, or manage bug reports as GitHub issues
- `/ship` — Commit, open a PR, wait for CI, squash-merge (only for the rare change that needs a PR — see `AGENTS.md`)

## Conventions

- Settings are stored as key-value pairs in SQLite (`settings` table). Use `useSettings` hook on frontend, `commands/settings.rs` on backend.
- Sensitive data (API keys, OAuth tokens) goes in `secrets.db`, never `lantern.db`. `secrets.db`
  itself never enters the sync container — that container is browsable in Files.app
  (`NSUbiquitousContainerIsDocumentScopePublic`), so no credential belongs in it, encrypted or
  not. **Credentials do not sync today — they are local-only on every platform.** The intended
  future channel is a synchronizable Keychain item, which iCloud Keychain would replicate
  end-to-end encrypted (Apple platforms only; Windows would keep its credentials local), but
  that is design intent, not current behaviour: the `keyring` and `security-framework`
  dependencies were removed in v2.6.0 and nothing in the codebase touches the OS credential
  store. See `docs/guide/security.md` §Local Credentials for what actually happens now.
  Either way, do not add a credential-bearing column, file, or sync event to `lantern.db` —
  neither to work around the missing sync, nor in anticipation of it.
- All user-facing strings must use i18n keys — never hardcode English text in components.
- Font sizes come from the eight-step type scale only (`text-micro` 11, `text-caption` 12, `text-body` 13, `text-callout` 14, `text-subhead` 16, `text-title` 18, `text-headline` 22, `text-display` 26; defined in `src/index.css`). No `text-[Npx]` and no `text-xs`…`text-3xl`; a sentence is never smaller than `text-caption`. `scripts/check-type-scale.mjs` (in `npm run lint`) enforces it; a real exception carries a `type-scale-exempt: <why>` comment. See `docs/impls/type-scale.md`.
- Settings rows use `SETTINGS_ROW` from `settings/types.ts` (flex justify-between; 54px tall in the desktop modal, 73px on a phone). In the desktop modal, consecutive rows group automatically into one rounded block with inset hairlines and a 10px gap between blocks (`.settings-pane .settings-row` in `index.css`); a custom row joins by carrying the `settings-row` class. Don't hand-draw dividers between rows — use `settings-divider` for a phone-only rule.
- AI streaming uses per-request event channels via Tauri event emitter.
