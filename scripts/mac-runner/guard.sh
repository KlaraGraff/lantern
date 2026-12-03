#!/bin/bash
# Job-started hook for the self-hosted Mac runner (ACTIONS_RUNNER_HOOK_JOB_STARTED).
# It runs on maple's Mac before any step of every job, from a root-owned copy
# (/usr/local/libexec/lantern-runner-guard.sh) that no workflow can edit, so a
# pull request cannot talk its way past it by changing a workflow file. A
# non-zero exit fails the job before any of its code runs.
#
# Allowed: jobs of KlaraGraff/lantern started by a push, a manual run, the
# nightly schedule, or a pull request whose branch lives in this repository.
# Refused: everything else, above all pull requests from forks.
set -u
REPO=KlaraGraff/lantern

deny() {
  echo "::error::lantern-mac guard: $1. This Mac only runs $REPO's own jobs."
  exit 1
}

[ "${GITHUB_REPOSITORY:-}" = "$REPO" ] || deny "repository '${GITHUB_REPOSITORY:-?}'"

case "${GITHUB_EVENT_NAME:-}" in
  push | workflow_dispatch | schedule) ;;
  pull_request)
    [ -r "${GITHUB_EVENT_PATH:-}" ] || deny "no event payload"
    head=$(/usr/bin/python3 -c 'import json,sys; e=json.load(open(sys.argv[1])); print(((e.get("pull_request") or {}).get("head") or {}).get("repo", {}).get("full_name") or "")' "$GITHUB_EVENT_PATH") ||
      deny "unreadable event payload"
    [ "$head" = "$REPO" ] || deny "pull request from '${head:-unknown}'"
    ;;
  *) deny "event '${GITHUB_EVENT_NAME:-?}'" ;;
esac

echo "lantern-mac guard: ${GITHUB_EVENT_NAME} on ${GITHUB_REF:-?} allowed"
