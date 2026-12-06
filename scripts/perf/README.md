# Performance probes

The measurements behind `docs/reviews/archive/performance-architecture-review-2026-12-02.md`,
kept so every change it proposes can be measured before and after with one command.
They report numbers; they do not pass or fail on time. The only hard limit is the
startup command budget, which the Browser smoke check enforces (see below).

**Opening a book: every command has an owner.** `budgets.mjs` holds a table
(`OPEN_FEATURES`): each feature, the setting that switches it off, and per command
the most one open may issue. Whatever no feature lists is the base, limited to 18 in
both `open` (product defaults) and `open-aids-off`; an off feature issues nothing.
A new command either fits in the base or gets a line in the table with its own limit.
A command that is always on (no switch) gets a line with `setting: null`: the off run holds it
to the same limit instead of to none. The discussion panel's answer check (`ai_chat_answer_snapshot`)
is one.

    npm ci
    scripts/perf/run.sh frontend     # ~7 min, 13 probes, headless Chromium
    scripts/perf/run.sh backend      # release build of the Rust tests, then ~1 min
    node scripts/perf/summary.mjs scripts/perf/.out/chromium            # one table
    node scripts/perf/summary.mjs <before-dir> <after-dir>              # side by side

    # Before/after for a change: builds <ref> and the working tree, runs them in
    # turn 5 times each, prints medians, ranges, % change and "slower?" marks.
    PERF_PROBES="marks-huge-300 open" scripts/perf/run.sh compare origin/main frontend
    scripts/perf/run.sh compare origin/main backend      # or: all

Results land in `scripts/perf/.out/<engine>` (or `PERF_OUT`), one log per probe plus
`environment.txt` (machine, browser, commit, and the hash of every book read).
**After changing page code, delete `scripts/perf/.out/harness-dist`**: the harness is
built once and reused, so otherwise the probes keep measuring the old page.

Nothing here opens an application window, reads a real library, or calls a model:
the frontend probes drive the smoke harness (the real UI over a mocked backend, see
`harness/README.md`) in a headless browser, and the backend probes are
`#[ignore = "benchmark"]` tests on temporary databases.

## What it needs

- **Playwright** for the frontend probes. Not a dependency of this repo: use a global
  install (`NODE_PATH`) or point `PW_DIR` at a directory holding
  `node_modules/playwright` (or `playwright-core`). `PERF_CHROME=/path/to/chrome`
  drives that Chrome instead of Playwright's own Chromium. `PERF_BROWSER=webkit` runs
  the same probes on WebKit, the Mac app's engine family; `marks-profile.cjs` is
  Chromium-only.
- **python3**, to build the big-chapter book.
- **The books.** `fetch-assets.sh` downloads five public-domain Standard Ebooks
  editions into `scripts/perf/.assets/books` (`PERF_ASSETS` moves the whole
  directory). They are not committed. Where Standard Ebooks is unreachable, it takes
  the 2026-12-01 copies from the measurement commit `fe07437`. In CI they come from
  `.github/actions/test-assets` (cached; pass `<dir>/perf` as `PERF_ASSETS`).
  `pride-big.epub` is Pride and Prejudice merged by `merge.py` into ~256 KB
  sections, the shape Calibre conversions and single-file EPUBs have; `run.sh` builds
  it on first use. The two cover images in `assets/` are synthetic.

## The large fixture

The harness's own fixture has four books and small chapters; none of the review's
problems show up on it. `fixtures.cjs` is the one place the large data is made, and
it reaches the app through the harness's `__PERF_OVERRIDES__` hook
(`harness/tauri/core.ts`: per command, a value or `(args, standard) => value`):

| Piece | Where |
| --- | --- |
| 300-book shelf (3,000 at large scale), every cover distinct: inline data URI, or a `cover_thumb` path loaded by address as the app does since #205 | `shelfInit`, `shelf.cjs` |
| Word-mark scenarios: up to 1,580 vocabulary words (5,000 at large scale), 300 or 1,000 rules | `MARK_SCENARIOS`, `applyMarkScenario` |
| Big-chapter book (~256 KB sections) | `merge.py`, built by `run.sh` |
| Reading book opens at a chosen position | `startAtInit` |
| Backend: 300 books with 0–1,000 KB covers, 5,000 vocabulary words, a synced library of 21,000 rows (150,000 at large scale), a sync tail of 15,000 events (150,000 over nine peer logs), a 50-book import (200) | `src-tauri/src/commands/books/perf_probe.rs` |

## The probes

| Probe | Question |
| --- | --- |
| `live-ranges.cjs` | Does DOM mutation slow down with the number of live `Range` objects? |
| `mark-unit-costs.cjs` | What do the pieces of word marking cost on their own? |
| `marks.cjs <scenario>` | How long does one lookup, one window focus, one page turn, one chapter load block the page once a book has word-mark rules and vocabulary, and how many commands, Ranges and layouts does each cost? (WebKit: forced layouts and their call sites; `PROFILE=1` on Chromium: a CPU profile) |
| `marks-equivalence.cjs [steps] [seed]` | Do incremental decorations end up where a whole-chapter install puts them? Two pages, one change sequence; exit 1 on a difference beyond screen boundaries (a limit in `budgets.mjs`) |
| `marks-profile.cjs <scenario>` | Where does that time go? (Chromium only; not in `run.sh`) |
| `shelf.cjs` | 300 books: full-size covers inline, thumbnails inline, thumbnails by address (`file`, the app's path since #205) |
| `open.cjs` | Launch to shelf, startup commands, click to readable, page turns |
| `open.cjs … [aids]` | The same open with every reading aid off (`open-aids-off`), or with the AI aids' caches full (`open-aids-cached`: how often the chapter's gloss layers are installed; reported, not a limit). The default run also clicks a never-opened book first and counts the first-open card's commands |
| `open-breakdown.cjs [runs]` | Where click-to-readable goes: each command, script fetch and `reader.open.*` milestone, median over runs (not in `run.sh`) |
| `card.cjs` | Click on a word to the card appearing |
| `switch.cjs` | Settings sections and home navigation, timed in the page from the action to the frame after the dialog appears |
| `perf_probe.rs` | Import, index, difficulty, `list_books`, foreground write waits (and which call sites they waited behind), sync replay, batch import |

## Measuring a change

Same data, same machine, before and after, in turn: `run.sh compare <ref>` builds
both sides (frontend: two harness builds side by side; backend: two release test
binaries) and alternates them `PERF_RUNS` times (default 5), so a machine that
drifts faster or slower affects both alike. Results land in
`.out/compare/{before,after}/<n>/`, and the summary table in `.out/compare/summary.md`.
The frontend probe scripts are the working tree's for both sides; the backend probes
are each side's own `perf_probe.rs`. A `<ref>` older than #204 has no
`__PERF_OVERRIDES__` hook, so the fixture-driven probes are meaningless against it.

`budgets.mjs` holds the limits on counts from the marks probes (mark lists reloaded
after a lookup or a focus, Ranges per page turn and per lookup), on opening a book
(backend commands, each mark list read once) and on decoration equivalence (no
difference beyond screen boundaries); `run.sh frontend` fails when one is
exceeded. WebKit forced layouts are printed beside them, not enforced.

`summary.mjs` reports per metric the median across runs, the range, and the change
in percent. It marks **slower?** when the after median is more than 5% worse *and*
worse by more than the before side's own spread. That is a reason to re-run, not a
verdict: a regression is two rounds that both say so.

When a difference is too small to see, enlarge the data rather than trusting one
number: `PERF_SCALE=large` (3,000-book shelf, 5,000-word vocabulary, 150,000-row
sync snapshot, 150,000 sync events over several peer logs, 200-book import). Counts
(calls, rows, bytes, redraws) do not jitter: one run shows a ratio. Hard limits only
go on those, as tests in the existing checks.

`PERF_PROBES` limits a frontend run to the named logs; `PERF_DIST` measures an
already built harness.

## In CI

- **Startup command budget** (hard): `npm run smoke:ci` builds the production harness,
  opens it in a foreground tab, and counts the backend commands issued until 3 s after
  the shelf appears. The limit is `STARTUP_CALL_BUDGET` in `harness/smoke-gate.mjs`;
  it may only go down.
- **Perf probes** (numbers only): the `Perf probes` workflow, started by hand from the
  Actions tab before a release, runs both halves on ubuntu with Chromium and writes
  the summary table to the run page.
