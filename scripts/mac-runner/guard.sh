#!/bin/bash
# Job-started hook for the self-hosted runners on maple's Mac
# (ACTIONS_RUNNER_HOOK_JOB_STARTED). setup.sh installs one root-owned copy per
# repository, with __REPO__ replaced by that repository, under
# /usr/local/libexec/maple-mac-ci/, where no workflow can edit it, so a pull
# request cannot talk its way past it by changing a workflow file. A non-zero
# exit fails the job before any of its steps run.
#
# 1. Allowed: the repository's own jobs, started by a push, a manual run, a
#    schedule, or a pull request whose branch lives in that repository.
#    Refused: everything else, above all pull requests from forks.
# 2. One job at a time on the whole Mac, across all repositories' runners, so
#    window tests never photograph each other: wait for the lock that
#    release.sh (the job-completed hook) frees.
set -u
REPO=__REPO__
LOCK=/tmp/maple-mac-ci.lock
STALE_AFTER=10800 # a lock older than 3 h belongs to a runner that died mid-job

deny() {
  echo "::error::maple-mac guard: $1. This Mac only runs $REPO's own jobs."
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
echo "maple-mac guard: ${GITHUB_EVENT_NAME} on ${GITHUB_REF:-?} allowed"

[ "${MAPLE_MAC_NO_LOCK:-}" = 1 ] && exit 0
said=
until mkdir "$LOCK" 2>/dev/null; do
  if [ -f "$LOCK/owner" ] && [ $(($(date +%s) - $(stat -f %m "$LOCK/owner"))) -gt "$STALE_AFTER" ]; then
    rm -rf "$LOCK"
    continue
  fi
  [ -n "$said" ] || echo "maple-mac guard: another job is running on this Mac ($(cat "$LOCK/owner" 2>/dev/null)); waiting"
  said=1
  sleep 15
done
echo "${RUNNER_NAME:-?} $REPO run ${GITHUB_RUN_ID:-?}" >"$LOCK/owner"
