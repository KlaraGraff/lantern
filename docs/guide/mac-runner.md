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
| Separate standard account `lantern-ci`; maple's home `chmod 700` | the Mac | Jobs reading maple's files; no admin, no sudo |
| One runner, `nice 10` | the Mac | More than one job at a time; starving maple's apps |

The runner connects out to GitHub; it opens no port and nobody can log in to
the Mac through it. The two test-only credentials (`.lantern-e2e-key`,
`.lantern-webdav-test`) are copied into `lantern-ci`'s home, mode 600; nothing
else of maple's is.

## Windows stay off maple's screen

The runner runs in `lantern-ci`'s own login session (fast user switching,
logged in once and left in the background), started inside Terminal so the
screen-recording and accessibility grants cover the window tests. Test windows
and the dark-mode toggles of `e2e-window-chrome` happen in that session only.
After a reboot the account must be logged in again once.

## Commands

`bash scripts/mac-runner/setup.sh install|start|stop|status|uninstall`, run as
maple from the checkout (never with sudo). `stop` also points the checks back
at GitHub; `uninstall` unregisters the runner and can delete the account.
