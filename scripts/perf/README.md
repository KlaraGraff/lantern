# Performance probes

The measurements behind `docs/reviews/performance-architecture-review-2026-12-02.md`,
kept so every change it proposes can be measured before and after with one command.
They report numbers; they do not pass or fail on time. The only hard limit is the
startup command budget, which the Browser smoke check enforces (see below).

    npm ci
    scripts/perf/run.sh frontend     # ~7 min, 12 probes, headless Chromium
    scripts/perf/run.sh backend      # release build of the Rust tests, then ~1 min
    node scripts/perf/summary.mjs scripts/perf/.out/chromium            # one table
    node scripts/perf/summary.mjs <before-dir> <after-dir>              # side by side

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
| 300-book shelf, every cover a distinct data URI (full size or thumbnail) | `shelfInit` |
| Word-mark scenarios: up to 1,580 vocabulary words, 300 or 1,000 rules | `MARK_SCENARIOS`, `applyMarkScenario` |
| Big-chapter book (~256 KB sections) | `merge.py`, built by `run.sh` |
| Reading book opens at a chosen position | `startAtInit` |
| Backend: 300 books with 0–1,000 KB covers, 5,000 vocabulary words, a synced library of 8,000 words, 3,000 highlights, 10,000 lookups | `src-tauri/src/commands/books/perf_probe.rs` |

## The probes

| Probe | Question |
| --- | --- |
| `live-ranges.cjs` | Does DOM mutation slow down with the number of live `Range` objects? |
| `mark-unit-costs.cjs` | What do the pieces of word marking cost on their own? |
| `marks.cjs <scenario>` | How long does one lookup, one window focus, one chapter load block the page once a book has word-mark rules and vocabulary? |
| `marks-profile.cjs <scenario>` | Where does that time go? (Chromium only; not in `run.sh`) |
| `shelf.cjs` | 300 books: full-size covers against thumbnails |
| `open.cjs` | Launch to shelf, startup commands, click to readable, page turns |
| `open-breakdown.cjs [runs]` | Where click-to-readable goes: each command, script fetch and `reader.open.*` milestone, median over runs (not in `run.sh`) |
| `card.cjs` | Click on a word to the card appearing |
| `switch.cjs` | Settings sections and home navigation |
| `perf_probe.rs` | Import, index, difficulty, `list_books`, foreground write waits, sync replay |

## Measuring a change

Same data, same machine, before and after; at least three runs of anything timed,
reported as a range. Hard limits only on numbers that do not jitter (call counts,
bytes, redraw counts), as tests in the existing checks.

## In CI

- **Startup command budget** (hard): `npm run smoke:ci` builds the production harness,
  opens it in a foreground tab, and counts the backend commands issued until 3 s after
  the shelf appears. The limit is `STARTUP_CALL_BUDGET` in `harness/smoke-gate.mjs`;
  it may only go down.
- **Perf probes** (numbers only): the `Perf probes` workflow, started by hand from the
  Actions tab before a release, runs both halves on ubuntu with Chromium and writes
  the summary table to the run page.
