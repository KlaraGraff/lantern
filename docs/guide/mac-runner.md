# Self-hosted Mac runner

maple's Mac runs this repository's macOS checks as a GitHub self-hosted runner,
so they no longer wait in the queue for GitHub's own Macs (p75 31 minutes,
some never started). It is not shared: nothing outside this repository can
send it work, and pull requests from forks never reach it.

## How a job decides where to run

Every macOS job in the check workflows (`e2e-*`, `cover-decode`, `https-tls`,
`icons-check`) carries the same `runs-on`:

- repository variable `MAC_RUNNER` = `self` **and** the run is not a fork pull
  request → `[self-hosted, macOS, ARM64, lantern-mac]` (maple's Mac);
- anything else → `macos-latest` (GitHub's Mac).

The checks that open a window (`e2e-pages`, `e2e-images`, `e2e-dock-morph`,
`e2e-pregloss`, `e2e-weave`, `e2e-window-chrome`, `e2e-ios-sim`) read a second
variable, `MAC_RUNNER_WINDOWS`, instead, and it is unset: on 2026-12-04 half of
their runs in the Mac CI account failed (the web content process died at launch
and the window stayed white; a driver timed out), so maple chose to keep them on
GitHub's Mac until they are reliable there. Set `MAC_RUNNER_WINDOWS=self` to
try them on the Mac again; the scripts already relaunch the app when the web
content process dies and shrink retina screenshots before uploading.

Release, TestFlight, notarisation, OCR-runtime and cache-warming workflows stay
on GitHub's Macs: they sign or publish, and their results must not depend on
this machine.

When the Mac is off, asleep or logged out, a job sent to it waits. Whoever
notices sets `MAC_RUNNER=hosted` (`setup.sh stop`, or
`gh variable set MAC_RUNNER --body hosted`) and the next run goes to GitHub.

## What keeps the Mac private

| Layer | Where | What it stops |
|---|---|---|
| Registered to `KlaraGraff/lantern` only | GitHub | Any other repository or organisation |
| "Require approval for all external contributors" | repo settings | A fork PR's workflows start only after maple approves |
| `runs-on` sends fork PRs to `macos-latest` | workflows | Fork PRs asking for the Mac through normal workflows |
| Job-started guard (`scripts/mac-runner/guard.sh`, root-owned copy) | the Mac | Any job that is not a push, manual run, schedule, or same-repo PR, even if a PR edited the workflow |
| Separate standard account `macci`; maple's home `chmod 700` | the Mac | Jobs reading maple's files; no admin, no sudo |
| A place per job in the guard (`/tmp/maple-mac-ci.d`, given back by `release.sh`) | the Mac | A window test running beside any other job, from any of the repositories |

The runner connects out to GitHub; it opens no port and nobody can log in to
the Mac through it. The two test-only credentials (`.lantern-e2e-key`,
`.lantern-webdav-test`) are copied into `macci`'s home, mode 600; nothing
else of maple's is.

## Windows stay off maple's screen

The runners run in `macci`'s own login session (fast user switching,
logged in once and left in the background), started inside Terminal so the
screen-recording and accessibility grants cover the window tests. Test windows
and the dark-mode toggles of `e2e-window-chrome` happen in that session only.
After a reboot the account must be logged in again once.

## Other repositories

The same account serves maple's other projects: one runner per repository in
`~macci/runners/<owner>_<name>`, each registered to its own repository
only, labels `maple-mac` and `<name>-mac`, each with its own guard copy, all
sharing the same queue (their jobs are exclusive until they mark the
window-free jobs' ids `shared-…`). Their workflows opt in the same way (`MAC_RUNNER`
variable, fork PRs to GitHub's Macs); their own sessions make that change.

## Commands

`bash scripts/mac-runner/setup.sh install|start|stop|status|uninstall [owner/repo ...]`,
run as maple (never with sudo); with no repository it acts on all installed
ones (`install` defaults to lantern). `stop` points the checks back at
GitHub's Macs; `uninstall` with no repository unregisters everything and can
delete the account.

`start` and `status` end with a self-check, one line per fact (✓ / ✗) and a
verdict: the account is logged in, each runner has a process here and is
online on GitHub, `rustc` and `cargo` run under the exact `PATH` a job gets
(the one in the runner's `.env`), and the launcher's own probe could
photograph the screen and drive windows from inside `macci`'s Terminal.
`start` restarts the runners only when their configuration changed (a restart
interrupts a job in progress) and reinstalls the guards every time. If the
script ever stops early it prints the line it stopped at.

## Who runs when

Every job asks the guard for a place on the Mac before its first step.

- A job is **exclusive** unless it says otherwise: it runs alone on the whole
  Mac. Window tests, simulator runs and anything that measures time need this.
- A job whose id starts with `shared-` (`jobs: shared-build:`) may run beside
  other shared jobs, up to `slots` at a time (2; `setup.sh slots 3` changes
  it). Use it for plain builds and tests that open no window. Give the job a
  `name:` to keep its check name. The id is the only channel: the runner does
  not hand a job's `env` to the job-started hook.
- An exclusive job that is waiting goes before shared jobs that arrive later.
- Each runner still takes one job at a time, so jobs run together only across
  repositories.

A place records the job's `Runner.Worker`. Any waiting job clears a place whose
worker is gone (cancelled, killed, runner restarted) within seconds; a place
with no worker on record expires after 30 minutes. A job that is cancelled
while it waits leaves at once. While it waits, a job logs once a minute whom
it is waiting for, how long they have held the Mac, and how long it has waited.

`scripts/mac-runner/test-guard.sh` runs these rules with stand-in workers in a
throwaway directory; the `Mac runner self-test` workflow runs it on the Mac.
