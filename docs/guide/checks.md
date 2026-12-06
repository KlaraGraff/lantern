# Checks: what each one holds, and how to satisfy it

Every rule that matters has a check that turns a pull request red. A rule without one drifts. This page lists them; each check's own failure message also says what to do.

All of them run in seconds on any machine, with no network:

```
npm run lint          # ESLint + every scripts/check-*.mjs that guards source
npm run check:docs    # docs match the repo (add -- --fix for the mechanical repairs)
node scripts/check-doc-drift.mjs   # code that a doc explains moved with its doc
```

## The check scripts

Generated from `scripts/check-*.mjs` (the first line of each one's header) and what runs it. A check that nothing runs is marked; wire it into `package.json` `lint` or `.github/workflows/ci.yaml`.

<!-- generated: checks -->
| Script | What it holds | Run by |
| --- | --- | --- |
| `scripts/check-app-icons.mjs` |  | `icon-composer.yml`, `icons-check.yml` |
| `scripts/check-audit-ignores.mjs` | Every advisory `src-tauri/.cargo/audit.toml` lets through still matches a crate in Cargo.lock. | `dependency-audit.yml` |
| `scripts/check-color-scheme.mjs` | Every value that changes between the light and the dark sheet lives in a | `npm run lint` |
| `scripts/check-design.mjs` | New code keeps to the design spec: tokens, shared components, the app's skeleton. | `npm run check:design`, `npm run lint` |
| `scripts/check-doc-drift.mjs` | Code that a current doc explains does not change without the doc. | `docs-guard.yml` |
| `scripts/check-doc-links.mjs` |  | imported by `check-docs.mjs` |
| `scripts/check-docs.mjs` | The current docs say what the code does, and keep saying it. | `npm run check:docs`, `ci.yaml` |
| `scripts/check-old-reads-new.mjs` |  | `release-candidate.yml` |
| `scripts/check-platform-cfg.mjs` | Per-OS branches in the Rust backend live in `src-tauri/src/platform/`. | `npm run lint` |
| `scripts/check-reader-compat.mjs` |  | `npm run check:reader-compat` |
| `scripts/check-settings-selection.mjs` | Settings and first-run onboarding mark a choice by tone, never by an outline | `npm run lint` |
| `scripts/check-type-scale.mjs` | The type scale holds: no component sets its own pixel size. | `npm run lint` |
| `scripts/check-workflow-concurrency.mjs` | Every workflow a pull request can start must cancel its own older run. | `npm run lint` |
<!-- /generated -->

Other guards that are not `check-*` scripts:

| Guard | What it holds | Where |
| --- | --- | --- |
| ESLint `no-restricted-imports` / `no-restricted-syntax` | Icons only from `src/components/icons.ts`; the OS only through `src/services/platform.ts`; no hand-made switch in settings | `eslint.config.js`, run by `npm run lint` |
| `tests/i18n-keys.test.ts` | `en.json` and `zh.json` have the same keys, no duplicates, and every literal `t("…")` key exists | `npm run test:unit` |
| `npm run smoke:ci` | Every route and control renders without errors in both layouts; text contrast in both colour schemes; settings hints fit one line; button icons and labels visually centred, measured on screenshot pixels (`harness/centering.ts`, `harness/centering-pixels.mjs`; `--centering-only` runs just this); startup command budget | `ci.yaml` (Browser smoke) |
| `scripts/perf/budgets.mjs` | Live `Range`s per page turn and per lookup | `reader-marks-gate.yml` |
| `compat_fingerprint_matches_the_wire_shape` | A sync wire change raises the schema version | `cargo test` |
| `scripts/check-doc-drift.mjs` | Code paired with a doc in `scripts/doc-drift.json` does not change without it | `docs-guard.yml` (Docs guard) |
| `cargo audit --deny warnings`, `npm audit` | A lock-file change brings in no known problem (vulnerable, unsound, unmaintained or yanked); the exceptions are in `src-tauri/.cargo/audit.toml`, each saying when it goes. To clear one: upgrade, or add an entry with who pulls the crate in, why it stays and when the line goes | `dependency-audit.yml` (on lock-file changes, weekly, on `main`) |

## Docs (`npm run check:docs`)

`scripts/check-docs.mjs`. Which docs count as current is listed in [`../README.md`](../README.md).

| Section | Fails when | Fix |
| --- | --- | --- |
| `links` | A Markdown link points at a missing file | Repoint it; `--fix` follows files that moved into `archive/` |
| `code-refs` | A code comment names a `docs/…` file that is not there | Point it at the doc that covers it now; `--fix` follows moves |
| `paths` | A current doc names a repo path that does not exist (build output that is git-ignored is fine) | Update the path, or drop the mention; `--fix` follows a doc that moved into `archive/` |
| `indexes` | `docs/impls`, `docs/guide`, `docs/features`, `docs/roadmap` or `docs/releases` holds a file its README does not list | List it, or archive it with `node scripts/archive-doc.mjs` |
| `map` | A directory is missing from `docs/arch/map.md`, a row names a gone one, or a row has no description | `--fix` adds or removes rows; write the description yourself |
| `generated` | A table between `<!-- generated: … -->` markers no longer matches the code | `--fix` regenerates it; never edit those tables by hand |
| `facts` | A number a rule states (CLAUDE.md's type scale, `ROW_CONTROL_WIDTH`) differs from the code | Bring the code back, or ask maple to change the rule's words — rule text is maple's |
| `archive` | A file under an `archive/` lacks the 「历史记录，不要据此改代码」 banner | `--fix` adds it; `archive-doc.mjs` adds it when moving |

## Design (`npm run check:design`)

`scripts/check-design.mjs`, run by `npm run lint`, so by CI on every pull request. It scans `src/` for the rules in [`../design/ui.md`](../design/ui.md#what-the-check-holds): colours, radius, shadow and spacing off the tokens; durations and curves written by hand; a hand-made filled button, switch or `<select>`; an icon size off the six steps; a portal or a settings call that goes around the skeleton; untranslated text, Chinese without a space before Latin or digits, names the glossary retired, and settings paths spelled by hand instead of nested (`$t(settingsPath.…)`, [`../design/copy.md`](../design/copy.md#settings-paths)).

Older code that breaks a rule is listed in `scripts/design-baseline.json` with a count per file. The list may only shrink:

| It says | Do |
| --- | --- |
| A file has more places than its allowance | Use the token or shared piece the message names. A value that is genuinely one of a kind carries `design-exempt: <why>` on its line or the line above. A new kind of style is maple's call: ask with before/after pictures first (ui.md, «A style the spec does not cover»). |
| A file has fewer places than its allowance | Good. Run `npm run check:design -- --update` to lower the allowance and commit the baseline with your change. |

`npm run check:design -- --list` prints every remaining place, by rule. Never raise an allowance to make room; `--init-baseline` exists only to start a new rule's list.

## Docs guard (`scripts/check-doc-drift.mjs`)

Runs on every pull request (again when its description is edited) and on every push to `main`. For each rule in `scripts/doc-drift.json` whose code changed while none of its docs did, it fails and names the doc. Either update the doc in the same change, or, if the doc is still accurate, add a line to the PR description or commit message:

```
Docs-Unchanged: <rule id> — <why the doc is still right>
```

A file whose only change is a repointed `docs/…` path (a doc moved into `archive/` and `check-docs --fix` followed it) does not count as a code change.

A new rule belongs in `doc-drift.json` only when the doc must move whenever the code does; a rule that fires on routine edits trains everyone to write the override without reading.

## Patrol before a release (`npm run patrol`)

`scripts/patrol.mjs`. One command for the pre-release look-over, about 10 minutes:

1. Runs every check above plus the build, test typecheck, unit tests, browser smoke and `cargo test --all-features`, one line each; a failure prints its last lines, the full output is in `dist/patrol/logs/`.
2. Starts the browser harness (`npm run smoke`, port 1440) and a headless Chrome (`CHROME_BIN` if it is not in a usual place), opens every page, settings section and dialog, and photographs each in four looks: desktop light/dark 1280×800, phone light/dark 390×844 (`?platform=ios`). The shots are tiled into `dist/patrol/overview.jpg`; `dist/patrol/index.html` opens each one; `dist/patrol/report.md` is the verdict.

```
npm run patrol                          # everything
npm run patrol -- --no-rust             # skip cargo test
npm run patrol -- --checks-only         # checks, no shots
npm run patrol -- --shots-only          # shots, no checks
npm run patrol -- --only=home,palette   # just these shots (ids are in the overview)
npm run patrol -- --lang=en             # English UI (default Chinese)
```

Controls are found by their i18n key, so a copy change does not break it; a restructured page or menu may. After changing how a dialog is opened, run `npm run patrol -- --shots-only --only=<id>`.

`tests/patrol-coverage.test.ts` (in `npm run test:unit`) fails when a route in `src/App.tsx`, a settings section, or a `src/components/**/*{Dialog,Modal,Palette}.tsx` has no shot in `VIEWS` and no reason in `NOT_SHOT`. Shared shells under `src/components/ui/` are not counted. A new dialog gets a view that opens it (`covers: ["Name"]`), or a line in `NOT_SHOT` saying why the harness cannot reach it.

## When a check catches something already on `main`

Fix it in a small follow-up straight away rather than leaving `main` red, and tell whoever merged it. Do not loosen the check or raise an allowance to make room.
