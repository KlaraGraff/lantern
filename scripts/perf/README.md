# Performance probes (measurement branch)

These are the probes behind `docs/reviews/performance-architecture-review-2026-12-02.md`,
kept on a branch so a second machine can run exactly what the review ran.
**This branch is for measuring, not for merging**: the books under `assets/` are
public-domain Standard Ebooks editions checked in only so two machines read the same
bytes, and the timing prints in `src-tauri/src/ai/grounding/index.rs` are probe-only.

    npm ci
    PERF_BROWSER=webkit PW_DIR=/path/with/playwright scripts/perf/run.sh frontend
    scripts/perf/run.sh backend

Results land in `scripts/perf/.out/`. Nothing opens an application window, reads a real
library, or calls a model: the frontend probes drive the smoke harness (the real UI over
a mocked backend) in a headless browser, and the backend probe is a set of
`#[ignore = "benchmark"]` tests on temporary databases.

| Probe | Question |
| --- | --- |
| `live-ranges.cjs` | Does DOM mutation slow down with the number of live `Range` objects? |
| `mark-unit-costs.cjs` | What do the pieces of word marking cost on their own? |
| `marks.cjs` | How long does one lookup, one window focus, one chapter load block the page once a book has word-mark rules and vocabulary? |
| `marks-profile.cjs` | Where does that time go? (Chromium only) |
| `shelf.cjs` | 300 books: full-size covers against thumbnails |
| `open.cjs` | Launch to shelf, click to readable, page turns |
| `card.cjs` | Click on a word to the card appearing |
| `switch.cjs` | Settings sections and home navigation |
| `perf_probe.rs` | Import, index, difficulty, `list_books`, foreground write waits, sync replay |
