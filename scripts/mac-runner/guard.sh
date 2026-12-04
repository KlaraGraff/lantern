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

# The lock names the Runner.Worker that holds it (this hook's ancestor, alive
# for the whole job). A holder that is gone — its runner was restarted or
# killed mid-job — can never run release.sh, so its lock is broken at once
# instead of blocking every repository's jobs for hours.
worker_pid() {
  local p=$PPID i
  for i in 1 2 3 4 5; do
    case "$(ps -o command= -p "$p" 2>/dev/null)" in
      *Runner.Worker*) echo "$p"; return ;;
    esac
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    [ -n "$p" ] && [ "$p" -gt 1 ] || return 0
  done
}
lock_age() {
  local m
  m=$(stat -f %m "$1" 2>/dev/null)
  case "$m" in '' | *[!0-9]*) echo 0 ;; *) echo $(($(date +%s) - m)) ;; esac
}

# A cancelled job's hook can outlive its worker. It must not go on to take a
# lock that nothing would ever release.
WORKER=$(worker_pid)
gone() { [ -n "$WORKER" ] && ! kill -0 "$WORKER" 2>/dev/null; }

# Cancelling the job signals this hook: leave at once so the worker can finish.
# (bash runs a trap only between commands, hence the short, waited-on sleep.)
trap 'echo "maple-mac guard: cancelled while waiting"; exit 1' INT TERM HUP
started=$(date +%s)
said=
until mkdir "$LOCK" 2>/dev/null; do
  gone && { echo "maple-mac guard: this job was cancelled while waiting; giving up"; exit 1; }
  holder=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "maple-mac guard: the job that held the lock is gone ($(cat "$LOCK/owner" 2>/dev/null)); taking over"
    rm -rf "$LOCK"
    continue
  fi
  # No live holder on record: fall back to age (a lock just being written is young).
  if [ -z "$holder" ] && [ "$(lock_age "$LOCK")" -gt 60 ] && [ ! -f "$LOCK/owner" ]; then
    rm -rf "$LOCK"
    continue
  fi
  if [ -f "$LOCK/owner" ] && [ "$(lock_age "$LOCK/owner")" -gt "$STALE_AFTER" ]; then
    rm -rf "$LOCK"
    continue
  fi
  now=$(date +%s)
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ]; then
    echo "maple-mac guard: waiting for $(cat "$LOCK/owner" 2>/dev/null || echo '?'), which has held this Mac for $(($(lock_age "$LOCK") / 60)) min; waited $(((now - started) / 60)) min"
    said=$now
  fi
  sleep 3 &
  wait $!
done
trap - INT TERM HUP
if gone; then
  rm -rf "$LOCK"
  exit 1
fi
echo "${RUNNER_NAME:-?} $REPO run ${GITHUB_RUN_ID:-?}" >"$LOCK/owner"
echo "$WORKER" >"$LOCK/pid"
exit 0
