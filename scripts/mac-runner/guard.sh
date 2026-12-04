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
# 2. A place on the Mac, across all repositories' runners. A job is exclusive
#    unless its job id starts with `shared-` (the id is the one thing a job can
#    tell this hook: the runner does not pass a job's `env` to it, 4 Dec 2026,
#    runner 2.338.2): an exclusive job (window tests,
#    timings) runs alone; up to SLOTS shared jobs (plain builds and tests) run
#    together. release.sh (the job-completed hook) gives the place back, and
#    so does any waiting job that finds the holder's Runner.Worker gone.
#    `mac-ci-turn <command>` (turn.sh) takes an exclusive place for something
#    maple or a local session runs by hand; it goes ahead of every waiting job.
#    The job `mac-health` (the 15-minute download probe) takes no place at all.
# The runner starts hooks as `bash -e -o pipefail <file>`. Under -e a probe
# that is allowed to fail (a holder with no pid on record, a mutex already
# gone) would end the script and fail the job, so errors are handled by hand.
set +e +o pipefail
set -u
REPO=__REPO__
STATE=/tmp/maple-mac-ci.d      # hold.<worker pid>/ and want-excl.<worker pid>
LOCK=/tmp/maple-mac-ci.lock    # the one lock of the first guard; still honoured
SLOTS_FILE=/usr/local/libexec/maple-mac-ci/slots
STALE_AFTER=1800 # a place whose holder cannot be identified expires after 30 min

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

if [ "${GITHUB_JOB:-}" = mac-health ]; then
  echo "maple-mac guard: the health probe does not queue"
  exit 0
fi
MODE=exclusive
case "${GITHUB_JOB:-}" in shared-* | shared_*) MODE=shared ;; esac
SLOTS=$(cat "$SLOTS_FILE" 2>/dev/null)
case "$SLOTS" in [1-9]) ;; *) SLOTS=2 ;; esac

# The Runner.Worker above this hook lives exactly as long as the job.
worker_pid() {
  local p=$PPID i
  for i in 1 2 3 4 5; do
    case "$(ps -o command= -p "$p" 2>/dev/null)" in
      *Runner.Worker*) echo "$p"; return 0 ;;
    esac
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    [ -n "$p" ] && [ "$p" -gt 1 ] || return 0
  done
}
age() { # seconds since a path was last modified
  local m
  m=$(stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null)
  case "$m" in '' | *[!0-9]*) echo 0 ;; *) echo $(($(date +%s) - m)) ;; esac
}
alive() { # still a Runner.Worker, not another process that got the same number
  case "$(ps -o command= -p "$1" 2>/dev/null)" in *Runner.Worker*) return 0 ;; esac
  return 1
}

WORKER=$(worker_pid)
ME=${WORKER:-u$$} # with no worker found, the place can only expire by age
gone() { [ -n "$WORKER" ] && ! alive "$WORKER"; }

mkdir -p "$STATE" 2>/dev/null
chmod 1777 "$STATE" 2>/dev/null # mac-ci-turn runs as another user
MUTEX=$STATE/mutex
enter() { # a short critical section; a guard killed inside it leaves a stale one
  local n=0
  until mkdir "$MUTEX" 2>/dev/null; do
    n=$((n + 1))
    if [ "$n" -gt 50 ] || [ "$(age "$MUTEX")" -gt 20 ]; then rmdir "$MUTEX" 2>/dev/null; n=0; fi
    sleep 0.2
  done
}
leave() { rmdir "$MUTEX" 2>/dev/null; }

# Is the job (or local turn) behind a place or a queue marker still there?
#   <pid>   a Runner.Worker        u<pid>  unknown worker: expires by age
#   L<pid>  a mac-ci-turn process
live() {
  local id=${1##*.}
  [ -e "$1" ] || return 1
  case "$id" in
    u*) [ "$(age "$1")" -le "$STALE_AFTER" ] ;;
    L*) case "$(ps -o command= -p "${id#L}" 2>/dev/null)" in *mac-ci-turn*) return 0 ;; esac; return 1 ;;
    *) alive "$id" ;;
  esac
}
# Drop every place and every queue marker whose job is over. One left by
# another user may not be removable; live() keeps it from counting anyway.
reap() {
  local d id
  for d in "$STATE"/hold.* "$STATE"/want-excl.*; do
    [ -e "$d" ] || continue
    live "$d" && continue
    id=${d##*.}
    [ -d "$d" ] && echo "maple-mac guard: $(cat "$d/owner" 2>/dev/null || echo "$id") is gone without giving its place back; cleared"
    rm -rf "$d" 2>/dev/null
  done
  if [ -d "$LOCK" ]; then
    id=$(cat "$LOCK/pid" 2>/dev/null)
    if { [ -n "$id" ] && ! alive "$id"; } || { [ -z "$id" ] && [ "$(age "$LOCK")" -gt "$STALE_AFTER" ]; }; then
      echo "maple-mac guard: old lock of $(cat "$LOCK/owner" 2>/dev/null || echo '?') is abandoned; cleared"
      rm -rf "$LOCK"
    fi
  fi
}
count() { local n=0 f; for f in "$@"; do live "$f" && n=$((n + 1)); done; echo "$n"; }
free_now() {
  local d
  [ -d "$LOCK" ] && return 1
  # Something run by hand on the Mac is waiting: it goes before any job.
  [ "$(count "$STATE"/want-excl.L*)" = 0 ] || return 1
  if [ "$MODE" = exclusive ]; then
    [ "$(count "$STATE"/hold.*)" = 0 ]
    return
  fi
  for d in "$STATE"/hold.*; do
    live "$d" || continue
    [ "$(cat "$d/mode" 2>/dev/null)" = exclusive ] && return 1
  done
  # An exclusive job that is waiting goes first, or shared jobs could starve it.
  [ "$(count "$STATE"/want-excl.*)" = 0 ] && [ "$(count "$STATE"/hold.*)" -lt "$SLOTS" ]
}
holders() {
  local d out=
  for d in "$STATE"/hold.* "$LOCK"; do
    [ -d "$d" ] || continue
    [ "$d" = "$LOCK" ] || live "$d" || continue
    out="$out$(cat "$d/owner" 2>/dev/null || echo '?') [$(cat "$d/mode" 2>/dev/null || echo exclusive), $(($(age "$d") / 60)) min]; "
  done
  [ "$(count "$STATE"/want-excl.L*)" != 0 ] && out="${out}a local run (mac-ci-turn) ahead in the queue; "
  [ "$MODE" = shared ] && [ "$(count "$STATE"/want-excl.[0-9u]*)" != 0 ] && out="${out}an exclusive job ahead in the queue; "
  echo "${out:-nobody (taking the place)}"
}
quit() { rm -f "$STATE/want-excl.$ME"; echo "maple-mac guard: $1"; exit 1; }

# Cancelling the job signals this hook: leave at once so the worker can finish.
# (bash runs a trap only between commands, hence the short, waited-on sleep.)
trap 'quit "cancelled while waiting"' INT TERM HUP
started=$(date +%s)
said=
while :; do
  gone && quit "this job was cancelled while waiting; giving up"
  enter
  reap
  if free_now; then
    mkdir "$STATE/hold.$ME"
    echo "$MODE" >"$STATE/hold.$ME/mode"
    echo "${RUNNER_NAME:-?} $REPO run ${GITHUB_RUN_ID:-?}" >"$STATE/hold.$ME/owner"
    rm -f "$STATE/want-excl.$ME"
    # Jobs that were already waiting under the first guard only know its lock.
    if [ "$MODE" = exclusive ] && mkdir "$LOCK" 2>/dev/null; then
      cp "$STATE/hold.$ME/owner" "$LOCK/owner"
      echo "$WORKER" >"$LOCK/pid"
    fi
    leave
    break
  fi
  [ "$MODE" = exclusive ] && : >"$STATE/want-excl.$ME"
  who=$(holders)
  leave
  now=$(date +%s)
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ]; then
    echo "maple-mac guard: $MODE job waiting $(((now - started) / 60)) min for: $who"
    said=$now
  fi
  sleep 3 &
  wait $!
done
trap - INT TERM HUP
if gone; then
  rm -rf "$STATE/hold.$ME"
  [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$WORKER" ] && rm -rf "$LOCK"
  exit 1
fi
echo "maple-mac guard: running as $MODE (up to $SLOTS shared jobs at a time)"
exit 0
