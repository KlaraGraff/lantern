# Self-hosted Mac runner

maple's Mac runs this repository's macOS checks as a GitHub self-hosted runner,
so they no longer wait in the queue for GitHub's own Macs (p75 31 minutes,
some never started). It is not shared: nothing outside this repository can
send it work, and pull requests from forks never reach it.

## Status: Lantern's checks run on GitHub's Mac (2026-12-04)

All of this repository's macOS checks currently go to GitHub's `macos-latest`:
every `route` job is given `want: hosted`. Lantern is public, so GitHub's Macs
are free and run jobs side by side, while maple's Mac runs one exclusive job
at a time for three repositories. On 2026-12-04 that left about thirty Lantern
runs queued for most of a day, and jobs were cancelled after waiting past
their own timeout. The Mac is left to the two private repositories, which
would pay for GitHub's. Only `mac-runner-selftest` and the health probe still
run on the Mac. What GitHub cannot do (L3 in the verification rules) goes to
the Mac by hand, through `mac-ci-turn`. To send a workflow back to the Mac,
give its `route` job `want: ${{ vars.MAC_RUNNER }}`; the rest of this page
describes how that route behaves.

## How a job decides where to run

Every workflow with a macOS check (`e2e-*`, `cover-decode`, `https-tls`,
`icons-check`) starts with a `route` job (`mac-route.yml`, a few seconds on
Ubuntu) and its macOS job takes `runs-on` from it. The route picks maple's Mac,
`[self-hosted, macOS, ARM64, lantern-mac]`, when all of these hold, and
GitHub's `macos-latest` otherwise:

- the repository variable `MAC_RUNNER` is `self` (the manual switch);
- the run is not a pull request from a fork;
- the Mac's last **health probe** passed, no more than an hour ago.

The health probe is `mac-health.yml`: every 15 minutes, on the Mac, it downloads
an action archive from GitHub and passes if it arrives at a usable speed. It
takes no place in the queue, so it runs beside whatever has the Mac. A bad link
(2026-12-04: about 10 KB/s for an hour, every job failing in "Set up job"), a
Mac that is asleep, or a runner busy for over an hour all send the next jobs to
GitHub; the first good probe brings them back. Nobody has to flip a variable.
With no probe on record yet, the variable alone decides.

The checks that open a window (`e2e-pages`, `e2e-images`, `e2e-dock-morph`,
`e2e-pregloss`, `e2e-weave`, `e2e-window-chrome`, `e2e-ios-sim`) always go to
GitHub's Mac for now: their `route` job is given `want: hosted`. They are not
reliable on the Mac yet. In the Mac CI account, which is a background login session, the
app's window often never paints: the page's scripts run (the test driver
starts, the reader opens a book) but the window stays blank, white or dark, and
anything that waits for a frame times out. Seen on 2026-12-04 in `e2e-pages`,
`e2e-dock-morph` and `e2e-pregloss`; `e2e-weave` and the iOS simulator passed.
The line `web content process terminated` at the top of the app's output is
there in good runs too and is not the cause. To try one on the Mac again, give
its `route` job `want: ${{ vars.MAC_RUNNER_WINDOWS }}` and set that variable
to `self`. Retina screenshots are shrunk
before upload either way (`scripts/mac-runner/shrink-shots.sh`).

Release, TestFlight, notarisation, OCR-runtime and cache-warming workflows stay
on GitHub's Macs: they sign or publish, and their results must not depend on
this machine.

`MAC_RUNNER=hosted` (`setup.sh stop`, or `gh variable set MAC_RUNNER --body
hosted`) still forces everything to GitHub, for a day the Mac is needed for
something else.

The other repositories that share the Mac each keep their own copy of
`mac-route.yml` (a cross-repository `uses: …@main` would make their pull
requests wait on this repository's merges). Only the health result is shared;
every copy reads it over GitHub's public API. `mac-health.yml` runs here only.
When the route changes, this project tells the others and they update their copy:

```yaml
jobs:
  route:
    uses: ./.github/workflows/mac-route.yml
    with:
      want: ${{ vars.MAC_RUNNER }}
      label: moments-photo-memory-mac
  macos:
    needs: route
    runs-on: ${{ fromJSON(needs.route.outputs.runs-on) }}
```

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

- **Something run by hand** (a local verification, a timing) takes its turn
  with `mac-ci-turn <command>`: an exclusive place, ahead of every job that is
  still waiting, held until the command ends. `mac-ci-turn --wait 600 <command>`
  gives up (exit 75) if the Mac is not free within ten minutes. Do not wait for
  "no `Runner.Worker` process" instead: a job that is only queueing has one too.
- Xcode UI tests need no one to click "allow": `setup.sh start` turns on
  developer mode, adds `macci` to `_developer` and enables automation mode
  without a prompt.

A place records the job's `Runner.Worker`. Any waiting job clears a place whose
worker is gone (cancelled, killed, runner restarted) within seconds; a place
with no worker on record expires after 30 minutes. A job that is cancelled
while it waits leaves at once. While it waits, a job logs once a minute whom
it is waiting for, how long they have held the Mac, and how long it has waited.

`scripts/mac-runner/test-guard.sh` runs these rules with stand-in workers in a
throwaway directory; the `Mac runner self-test` workflow runs it on the Mac.
