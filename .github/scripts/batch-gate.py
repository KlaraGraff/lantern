"""Decide whether batch-verify.yml runs the batch, and against which baseline.

Writes `base=<sha>` and `run=true|false` to $GITHUB_OUTPUT. See the header of
.github/workflows/batch-verify.yml for the rules.
"""
import json
import os
import subprocess

BATCH_SIZE = 3
repo = os.environ["GITHUB_REPOSITORY"]
event = os.environ["GITHUB_EVENT_NAME"]
ref = os.environ["GITHUB_REF"]
this_run = int(os.environ["GITHUB_RUN_ID"])


def sh(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()


def gh(path):
    return json.loads(sh("gh", "api", path))


def is_commit(sha):
    return bool(sha) and subprocess.run(
        ["git", "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True
    ).returncode == 0


def count(base):
    return int(sh("git", "rev-list", "--count", f"{base}..HEAD"))


def out(base, run, why):
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        f.write(f"base={base}\nrun={'true' if run else 'false'}\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
        f.write(f"{why}\n\n")
    print(why)


if ref != "refs/heads/main":
    # Batches run on main only: a whole batch on a branch held the macOS queue
    # for every other pull request (2026-12-04). Dispatch a single workflow on
    # the branch instead.
    out(sh("git", "rev-parse", "HEAD"), False,
        "Batch verify runs on main only. On a branch, dispatch the one workflow you need instead.")
    raise SystemExit

# Earlier runs on main that went past the first job, newest first.
last_green = last_attempt = None
runs = gh(f"repos/{repo}/actions/workflows/batch-verify.yml/runs?branch=main&per_page=30")["workflow_runs"]
for r in runs:
    if r["id"] == this_run or r["event"] not in ("push", "schedule", "workflow_dispatch"):
        continue
    jobs = gh(f"repos/{repo}/actions/runs/{r['id']}/jobs?per_page=100")["jobs"]
    went_on = any(j["name"] != "Find the batch" and j["conclusion"] != "skipped" for j in jobs)
    if not went_on:
        continue
    if last_attempt is None:
        last_attempt = r["head_sha"]
    if r["conclusion"] == "success":
        last_green = r["head_sha"]
        break

# No green batch yet: measure from the last attempt, else from the parent.
base = next((c for c in (last_green, last_attempt) if is_commit(c)), None) or sh("git", "rev-parse", "HEAD^")
since_green = count(base)
since_attempt = count(last_attempt) if is_commit(last_attempt) else since_green

if event == "workflow_dispatch":
    out(base, True, f"Manual run: {since_green} commit(s) since the last green batch.")
elif event == "push":
    run = since_green >= BATCH_SIZE and since_attempt >= BATCH_SIZE
    out(base, run, f"{since_green} commit(s) since the last green batch, {since_attempt} since the last attempt; "
        f"a batch needs {BATCH_SIZE} of each.")
else:
    run = since_green > 0 and since_attempt > 0
    out(base, run, f"Nightly: {since_green} commit(s) since the last green batch, {since_attempt} since the last attempt.")
