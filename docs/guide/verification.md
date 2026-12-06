# Verification cadence

Adopted 2026-12-03. Every pull request runs the cheap checks and merges when they pass. The
expensive checks (real-OS end-to-end runs, performance comparisons, checks on the
maintainer's Mac) run once per batch of 3 to 5 merges. High-risk changes still pass the
expensive checks before they merge.

Why: across 11-30 to 12-03, `ci.yaml` took a median 5 minutes, but waiting for every check on
a pull request took a median 11 minutes and 36 to 63 minutes for the slowest quarter, almost
all of it macOS runner queueing (31 min at p75, 131 min max). 74 macOS jobs never got a runner
at all and failed. Most end-to-end failures were asset downloads or missing runners; few were
product bugs.

## Every pull request

Merge when these are green:

| Check | Where |
| --- | --- |
| `ci.yaml`: typecheck, lint, unit tests, build, browser smoke (both layouts), clippy, `cargo test`, large sync log tests, `npm audit` of what ships, doc links | Linux |
| `dependency-audit.yml` (when a lock file changes): `cargo audit --deny warnings` and the full `npm audit`, exceptions only from `src-tauri/.cargo/audit.toml`; also weekly and on `main`, where a red run opens an issue | Linux |
| Reader marks gate (count budgets, when `src/pages/reader/**` etc. change) | Linux |
| Android compile check (where its paths apply) | Linux |
| Code review by the author thread; an independent review for sync changes | — |
| UI changes: a Playwright screenshot of the result (no before/after comparison) | thread container |

The end-to-end workflows no longer run on the pull request: they run once in the merge queue
(next section). To see one early, dispatch it on the branch (`workflow_dispatch`).

## Merge queue

Adopted 2026-12-06, when the repository moved to the `OA-Creation` organisation (GitHub offers
merge queues to organisation-owned public repositories). Before it, every merge of `main` into a
pull request re-ran its checks, and the Mac runners were full of re-runs of the same code.

- **On the pull request:** the fast Linux checks above. `ci.yaml` ends in one job, **CI ok**.
- **In the queue** (`queue.yml`, event `merge_group`): GitHub tests main + the pull requests
  ahead + this one, once. `ci.yaml` runs again, and `queue.yml` runs the slow checks whose paths
  the group changes. `.github/ci-paths/<check>.txt` lists each check's paths (the ones it used to
  have under `pull_request:`); `.github/scripts/queue-select.py` matches them. It ends in one
  job, **Queue ok**.
- **Required checks** are only `CI ok` and `Queue ok`. A workflow skipped by `paths:` reports
  nothing and would leave a required check "Pending" forever; a job skipped by `if:` counts as
  passed. So each workflow that gates the queue has one always-running summary job, and the
  path choice happens inside it.
- **Merging:** enable auto-merge (web: "Merge when ready"; REST: `PUT
  repos/OA-Creation/lantern/pulls/<n>/ccr/auto_merge -f merge_method=squash` from a Claude
  session). The pull request enters the queue once its own checks pass and lands when the
  queue run passes. A red queue run takes it out of the queue; fix and enable auto-merge again.
  Direct pushes to `main` are refused by the `protect-main` ruleset.
- **Adding a slow check:** give the workflow `workflow_call:` (no `pull_request:`), add its
  paths to `.github/ci-paths/<check>.txt`, and a job for it in `queue.yml`, including under
  `queue-ok.needs`. A Linux check that also runs on the pull request repeats the same list under
  `on.pull_request.paths` (GitHub can't read paths from a file); `scripts/check-ci-paths.mjs`
  (in `npm run lint`) fails when the two differ, or a list has no queue job.
- **Catching up with main:** don't. The queue already tests each PR on top of the latest main
  and the PRs ahead of it, so merging main into a PR only re-runs its checks. Merge main only
  to resolve a real conflict. A PR that only merged main or only changed docs picks no slow
  check in the queue (its changed files match none of the lists).
- **Where the Mac checks run:** maple's Mac first, GitHub's Macs when it can't take them soon.
  `mac-route.yml` picks the Mac when its switch says `self` (`MAC_RUNNER` for builds,
  `MAC_RUNNER_WINDOWS` for checks that open a window), its health probe passed within the hour,
  and its lane is not backed up (no more than one job per lane slot already queued or running
  here: window lane 1, build lane 2). Within one queue group, `queue-select.py` keeps at most
  two window checks and three build checks for the Mac and sends the rest straight to GitHub
  (`mac_want: hosted`), so a big group does not queue seven deep on one Mac. This is the usual
  self-hosted-with-fallback pattern (a router job ahead of `runs-on`); GitHub has no built-in
  fallback.

## Batches

`batch-verify.yml` runs every macOS, Windows and iOS Simulator end-to-end workflow, the UI
latency before/after, and the Linux perf probes on both ends of the batch. Only the
after side's perf budgets gate the batch: the before side (`baseline: true`) is the
last batch's commit, which may have been red, and its misses only warn.
The macOS halves of the six real-window checks (dock-morph, images, pages, pregloss, weave,
window chrome) run together in `e2e-mac-windows.yml`: one build that carries all three
in-page drivers, one GitHub Mac, the checks one after another; each check's own workflow
still runs both halves when dispatched or when a pull request touches it. The open-with
check (`e2e-open-with.yml`) keeps its macOS half in its own job: it opens books with
`open -a`, which needs an app bundle, and that shared build makes only the bare binary.

- **Size:** trigger it once **3 commits** have landed on `main` since the last green batch.
  The nightly schedule (01:30 UTC) catches anything smaller. Do not let more than **5**
  unverified commits pile up: at 5, hold further merges until the batch result is in.
  Commits pushed straight to `main` count the same as merged pull requests.
- **Who:** nobody has to. `batch-verify.yml` runs on every push to `main` and goes past
  its first job once 3 commits have landed since the last green batch and since the last
  batch attempt, so a red batch is retried every 3 commits rather than on every push. The
  nightly run (01:30 UTC) takes anything smaller. A manual dispatch on `main` always runs.
  Baselines come from the run history; no tag is involved.
- **Only on `main`.** Dispatched on any other branch, `batch-verify.yml` stops at its first
  job: a whole batch on a pull request's branch holds the macOS queue for every other pull
  request (2026-12-04). On a branch, dispatch the single workflow you need.
- **Performance:** compare the two perf runs probe by probe. Count metrics (calls, Ranges,
  rows) must not grow. For times, a regression is slower by more than 5% and more than the
  baseline's own spread, confirmed by a second round (same standard as 2026-12-02). Measure
  on Linux first; go to the Mac only for what Linux cannot measure.
- **Mac (L3):** one handoff per batch, not per pull request. Checks that take the foreground
  run at night. For timing on the Mac: on mains power, no other build running, lid open and
  screen unlocked, discard a round with an obvious outlier (such as a first load far above
  normal), alternate before/after, several rounds, take the median.
- **Release:** the commit a release is tagged from must pass `release-candidate.yml`, which runs the same end-to-end rows plus the sync rows.

## Caches

The repository has 10 GB of Actions cache. Past that GitHub deletes the entries used longest
ago, and the batch-only ones (Windows, iOS) go first: on 2026-12-06 main's Windows Rust cache
was gone an hour after it was saved, because pull requests were saving ~7 GB an hour of copies
only they could read. So:

- **Only `main` saves a big cache** (Rust targets, the emulator, installers): `save-if` on
  `main` and on GitHub's runners (`runner.environment == 'github-hosted'`; the Mac runner's
  copies never matched again). A pull request reads `main`'s copy. A workflow that never runs
  on `main` reads a cache another workflow saves there (`warm-caches.yml`, ci.yaml's
  `backend`, android-build.yml) instead of keeping its own.
- Cache only what the job reuses and cannot fetch quickly: no host test binary in the iOS
  cache, crates only for the batch's release perf build, the Android AVD and snapshot but not
  the system image Google serves.
- `cache-report.yml` lists the cache by size (daily, on workflow PRs, by hand) and warns past
  9 GB. Check it when you add a cache.

## Nightly sync between devices

`e2e-sync-interop.yml` runs every night on `main` (02:17 UTC) and by hand; a pull request
runs it only when it changes the check itself. Real windows on both platforms: a Mac exports,
two Windows devices sign in to a WebDAV drive through the settings form and sync each other
plus the Mac's import, and the Mac imports the merged Windows export. The drive is a local
dufs over HTTPS every time, and the 坚果云 test account as well when the secrets
`LANTERN_NUTSTORE_USER` / `LANTERN_NUTSTORE_PASSWORD` are set (a fresh folder under
`lantern-ci/`, deleted afterwards; about a hundred requests a run against the free plan's 600
per 30 minutes). A red night is read like a red batch, below.

## When a batch fails

1. **Read the log first.** If the failing test lines up with the files one commit changed,
   that is the culprit; no bisecting.
2. **Otherwise bisect.** With 3 to 5 commits that is at most 3 rounds. Push a temporary branch
   at the middle commit and dispatch only the failing workflow on it (on Linux if it
   reproduces there).
3. **Fix or revert.** Fix forward if it takes under an hour; otherwise revert that commit so
   `main` is back to passing, and fix it separately.
4. **Flaky:** if a rerun of the same commit passes, file it as a flaky test and fix it
   separately; it is not a regression. A second flake of the same test within a week means
   fixing or rewriting that test now.
5. While a batch is red, high-risk changes do not merge. Other changes may, and count toward
   the next batch.

## High-risk changes: verify before merging

Get an independent review. The merge queue runs the end-to-end workflows whose paths the
change touches before it lands; their `paths:` lists include the high-risk paths. Where none
does, dispatch the one or two workflows that cover the change on the branch before enabling
auto-merge, not `batch-verify.yml`, which runs on `main` only.

| Change | Why it cannot wait for a batch |
| --- | --- |
| Sync format, version gate, log/snapshot limits (`src-tauri/src/sync/`) | Other devices read what it writes to iCloud or WebDAV; reverting the code does not take back data already written. |
| Database migrations (`src-tauri/migrations/`) | One-way changes to users' databases; no rollback code during the testing stage. |
| Release, updater, signing, version numbers (`release.yml`, updater config, `ios-testflight.yml`, `project.yml`) | A shipped version cannot be recalled and its number is burned. |
| Write lock, background job scheduling, concurrency limits | Timing-dependent failures that come and go; inside a batch they make bisecting unreliable. |
| Import/export, backup/restore, data directory moves | A bug here loses user data. |
| Credentials (`secrets.db`) | Reverting does not undo a leak. |
| Code only compiled on macOS, Windows or iOS | The per-PR Linux CI never compiles it, so a batch finds a broken build late. |
