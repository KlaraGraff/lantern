---
name: ship
description: Commit, create PR, wait for the fast checks, and hand it to the merge queue
---

# Ship

Commit current changes, open a PR, wait for its fast checks, then let the merge queue squash-merge it.

## Steps

1. Run `git status` and `git diff --stat` to see what's changed. Run `git log --oneline -5` for commit message style.

2. Draft a concise commit message based on the changes. Stage relevant files (not `.env`, credentials, etc.) and commit.

3. Create a feature branch if not already on one (use a descriptive name based on the changes). Push with `-u`.

4. Create a PR with `gh pr create` — short title, summary bullets, test plan.

5. Wait for the PR's checks: `gh pr checks <pr-number> --watch` (on the PR: `CI ok` and the fast Linux checks; `Queue ok` passes at once there).

6. Hand it to the merge queue: `gh pr merge <pr-number> --squash --auto` (from a Claude cloud session: `gh api -X PUT repos/OA-Creation/lantern/pulls/<pr-number>/ccr/auto_merge -f merge_method=squash`). The queue runs the slow checks once on main + this PR and merges; a red queue run removes the PR from the queue, so fix it and enable auto-merge again.

If any step fails, stop and report the error.
