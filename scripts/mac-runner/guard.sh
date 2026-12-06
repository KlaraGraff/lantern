#!/bin/bash
# Job-started hook for the self-hosted runners on maple's Mac
# (ACTIONS_RUNNER_HOOK_JOB_STARTED). Each repository has one window runner and
# BUILDS build runners there (file `builds`, 1 to 4), and setup.sh installs one
# root-owned copy of this file per runner,
# with __REPO__ and __LANE__ filled in, under /usr/local/libexec/maple-mac-ci/,
# where no workflow can edit it. A non-zero exit fails the job before any of
# its steps run.
#
# 1. Allowed: the repository's own jobs, started by a push, a manual run, a
#    schedule, or a pull request whose branch lives in that repository.
#    Refused: everything else, above all pull requests from forks.
# 2. A place on the Mac, across every repository's runners:
#      build lane    compiling, unit tests, anything that opens no window
#      window lane   real windows, UI tests, the simulator: one screen, so one
#                    at a time
#    At most CAP jobs run at once (file `slots`, default 2), at most one of
#    them a window job. The
#    lane comes from the runner the job landed on (its `runs-on` label), never
#    from the job itself, so there is nothing a job has to declare.
#    - Repositories named in the file `first` (default: lantern) go first:
#      while one of their jobs waits, no other repository's job takes the
#      place it could use, in its own lane or the other. A job already
#      running is never stopped. Repositories listed earlier in `first` go
#      before those listed later.
#    - Within a lane, repositories of the same rank take turns: of the jobs
#      waiting, the one whose repository was served longest ago goes first.
#      A repository has at most as many jobs waiting here as it has runners
#      in that lane; the rest of its queue stays on GitHub and cannot crowd
#      the others out.
#    - CAP drops to 1 while the Mac is busy (load at `busy` percent of the
#      cores, default 67; `busy-typing`, default 33, while maple is at the
#      keyboard, input in the last five minutes) or throttling for heat.
#      Typing alone never holds a job back. A job that
#      finds the Mac busy with nothing of ours running waits up to ten
#      minutes for it to calm down, then runs anyway.
#    - `mac-ci-turn <command>` (turn.sh) takes a place for something run by
#      hand and goes ahead of every waiting job; `--alone` takes the whole Mac.
#    - Each job is told how many cores to compile on (file `cores`: half by
#      default, `all`, or a number; CARGO_BUILD_JOBS and friends, through
#      GITHUB_ENV), so that CAP jobs together fill the Mac, not several times
#      over.
#    All of these files sit beside `slots` and are set with `setup.sh limits`.
#    release.sh (the job-completed hook) gives the place back, and so does any
#    waiting job that finds the holder's Runner.Worker gone.
# The runner starts hooks as `bash -e -o pipefail <file>`. Under -e a probe
# that is allowed to fail (a holder with no pid on record, a mutex already
# gone) would end the script and fail the job, so errors are handled by hand.
set +e +o pipefail
set -u
REPO=__REPO__
REPO_ID=__REPO_ID__            # GitHub's number for the repository: survives renames and transfers
LANE=__LANE__                  # build | window
STATE=/tmp/maple-mac-ci.d      # hold.<id>/, want.<kind>.<id>, turn.<lane>.<repo>
LOCK=/tmp/maple-mac-ci.lock    # the one lock of the first guard; still honoured
CAP_FILE=/usr/local/libexec/maple-mac-ci/slots
FAKE=                          # tests only: a directory of stand-in probe results
STALE_AFTER=1800 # a place whose holder cannot be identified expires after 30 min
BUSY_WAIT=600    # how long a job waits for a busy Mac that runs nothing of ours
ACTIVE_WITHIN=300 # maple counts as "at the keyboard" this long after any input

deny() {
  echo "::error::maple-mac guard: $1. This Mac only runs $REPO's own jobs."
  exit 1
}

# The repository's number, not its name, decides: a renamed or transferred
# repository keeps its number (KlaraGraff/lantern became OA-Creation/lantern on
# 2026-12-06 and its runners came along). The name is the fallback for a guard
# installed without the number.
same_repo() { # name number
  case "$REPO_ID" in
    '' | *[!0-9]*) [ "$1" = "$REPO" ] ;;
    *) [ "$2" = "$REPO_ID" ] ;;
  esac
}
same_repo "${GITHUB_REPOSITORY:-}" "${GITHUB_REPOSITORY_ID:-}" || deny "repository '${GITHUB_REPOSITORY:-?}'"

case "${GITHUB_EVENT_NAME:-}" in
  # merge_group: the merge queue's run of pull requests someone with write
  # access put in the queue; its branch lives in this repository.
  push | workflow_dispatch | schedule | merge_group) ;;
  pull_request)
    [ -r "${GITHUB_EVENT_PATH:-}" ] || deny "no event payload"
    head=$(/usr/bin/python3 -c 'import json,sys; e=json.load(open(sys.argv[1])); r=((e.get("pull_request") or {}).get("head") or {}).get("repo") or {}; print(r.get("full_name") or "-", r.get("id") or "-")' "$GITHUB_EVENT_PATH") ||
      deny "unreadable event payload"
    # shellcheck disable=SC2086 # two words: name, number
    same_repo $head || deny "pull request from '${head%% *}'"
    ;;
  *) deny "event '${GITHUB_EVENT_NAME:-?}'" ;;
esac
echo "maple-mac guard: ${GITHUB_EVENT_NAME} on ${GITHUB_REF:-?} allowed"

if [ "${GITHUB_JOB:-}" = mac-health ]; then
  echo "maple-mac guard: the health probe does not queue"
  exit 0
fi
case "$LANE" in build | window) ;; *) LANE=window ;; esac
CAP=$(cat "$CAP_FILE" 2>/dev/null)
case "$CAP" in [1-9]) ;; *) CAP=2 ;; esac
KEY=$(printf %s "$REPO" | tr -c 'A-Za-z0-9._-' '_')

# ---- what the Mac is doing --------------------------------------------------
ncpu() {
  local n
  n=$(cat "$FAKE/ncpu" 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)
  case "$n" in '' | *[!0-9]*) n=8 ;; esac
  echo "$n"
}
load1() { # one-minute load average, whole number
  local l
  if [ -n "$FAKE" ]; then l=$(cat "$FAKE/load" 2>/dev/null); else l=$(sysctl -n vm.loadavg 2>/dev/null | awk '{ print $2 }'); fi
  l=${l%%.*}
  case "$l" in '' | *[!0-9]*) l=0 ;; esac
  echo "$l"
}
# macOS is slowing the CPU down, or warns about heat. A cool Mac (macOS 27.3,
# Apple silicon) prints only "No ... warning level has been recorded" notes;
# what a hot one prints was never seen here, so this reads both forms pmset is
# known to use, and the load check below is the one to rely on.
hot() {
  local t
  if [ -n "$FAKE" ]; then [ -e "$FAKE/hot" ]; return; fi
  t=$(pmset -g therm 2>/dev/null) || return 1
  echo "$t" | awk -F= '
    /CPU_Speed_Limit|CPU_Scheduler_Limit/ { if ($2 + 0 < 100) bad = 1 }
    /[Ww]arning level/ && !/No / { if ($NF + 0 > 0) bad = 1 }
    END { exit !bad }'
}
idle_secs() { # seconds since the last key or mouse input on the Mac
  local s
  if [ -n "$FAKE" ]; then s=$(cat "$FAKE/idle" 2>/dev/null); else
    s=$(ioreg -c IOHIDSystem 2>/dev/null | awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }')
  fi
  case "$s" in '' | *[!0-9]*) s=99999 ;; esac
  echo "$s"
}
NCPU=$(ncpu)
# maple's limits, one small file each beside the `slots` file, written by
# `setup.sh limits`; a missing or unreadable one means the default.
CONF=$(dirname "$CAP_FILE")
limit() { cat "$CONF/$1" 2>/dev/null || true; }
# cores: what one job may compile with. `half` (default), `all`, or a number.
HALF=$(limit cores)
case "$HALF" in
  all) HALF=$NCPU ;;
  '' | *[!0-9]*) HALF=$((NCPU / 2)) ;;
esac
[ "$HALF" -ge 1 ] && [ "$HALF" -le "$NCPU" ] || HALF=$((NCPU / 2))
[ "$HALF" -ge 1 ] || HALF=1
# "Busy": the load, as a percentage of the cores, from which one job at a time
# runs. `busy` (67): one job compiling on its half stays under it, the same
# job beside something maple started does not. `busy-typing` (33): the same
# while maple is at the keyboard. `off` for either: that check is not made.
pct() { # file default -> a load figure, or nothing for `off`
  local p
  p=$(limit "$1")
  [ "$p" = off ] && return 0
  case "$p" in '' | *[!0-9]*) p=$2 ;; esac
  [ "$p" -ge 1 ] && [ "$p" -le 1000 ] || p=$2
  p=$((NCPU * p / 100)); [ "$p" -ge 1 ] || p=1
  echo "$p"
}
BUSY_AT=$(pct busy 67)
# first: the repositories that go ahead of the others, best first, by their
# name without the owner (`lantern`), so a transfer to another owner keeps it.
# Missing means lantern; `none` turns it off.
FIRST=$(limit first)
[ -n "$FIRST" ] || FIRST=lantern
FIRST=$(printf %s "$FIRST" | tr 'A-Z,' 'a-z ')
rank() { # queue key (owner_name) -> 0, 1, ... for the repositories in `first`, 99 for the rest
  local short i=0 r
  short=$(printf %s "${1#*_}" | tr 'A-Z' 'a-z')
  for r in $FIRST; do
    [ "$r" = "$short" ] && { echo "$i"; return; }
    i=$((i + 1))
  done
  echo 99
}
BUSY_AT_ACTIVE=$(pct busy-typing 33)
# Typing may only make the check stricter, never looser.
if [ -n "$BUSY_AT" ] && { [ -z "$BUSY_AT_ACTIVE" ] || [ "$BUSY_AT_ACTIVE" -gt "$BUSY_AT" ]; }; then BUSY_AT_ACTIVE=$BUSY_AT; fi
# Sets CAP_NOW and WHY for this moment.
look() {
  local at=$BUSY_AT who=
  CAP_NOW=$CAP WHY=
  BUSY=
  # maple at the keyboard does not by itself hold a job back: on 2026-12-04 a
  # build job waited 45 minutes behind a window test at load 4 of 18 because
  # he was typing. It makes the Mac count as busy sooner.
  if [ "$(idle_secs)" -lt "$ACTIVE_WITHIN" ]; then at=$BUSY_AT_ACTIVE who=", maple is using the Mac"; fi
  if hot; then BUSY="the Mac is throttling for heat"
  elif [ -n "$at" ] && [ "$(load1)" -ge "$at" ]; then BUSY="the Mac is busy (load $(load1) on $NCPU cores$who)"; fi
  if [ -n "$BUSY" ]; then CAP_NOW=1 WHY=$BUSY; fi
}

# ---- places -----------------------------------------------------------------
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
WANT=$STATE/want.$LANE.$ME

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
  for d in "$STATE"/hold.* "$STATE"/want.* "$STATE"/want-excl.*; do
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
# Sets N_BUILD, N_WINDOW, N_ALONE from the places taken right now. A place
# written by the guard before this one says `shared` (now: build) or
# `exclusive` (the whole Mac).
tally() {
  local d
  N_BUILD=0 N_WINDOW=0 N_ALONE=0
  for d in "$STATE"/hold.*; do
    live "$d" || continue
    case "$(cat "$d/mode" 2>/dev/null)" in
      build | shared) N_BUILD=$((N_BUILD + 1)) ;;
      window) N_WINDOW=$((N_WINDOW + 1)) ;;
      *) N_ALONE=$((N_ALONE + 1)) ;;
    esac
  done
  [ -d "$LOCK" ] && N_ALONE=$((N_ALONE + 1))
}
num() { local v; v=$(cat "$1" 2>/dev/null); case "$v" in '' | *[!0-9]*) v=0 ;; esac; echo "$v"; }
MY_RANK=$(rank "$KEY")
# How many jobs wait in a lane whose repository ranks better than this one
# (`better`) or at least as well (`noworse`)? Local turns are not counted:
# they have their own rules above.
waiting() { # better|noworse lane
  local f other r n=0
  for f in "$STATE"/want."$2".[0-9u]*; do
    [ "$f" = "$WANT" ] && continue
    live "$f" || continue
    other=$(cat "$f" 2>/dev/null)
    [ -n "$other" ] || continue
    r=$(rank "$other")
    if [ "$1" = better ]; then [ "$r" -lt "$MY_RANK" ] && n=$((n + 1)); else [ "$r" -le "$MY_RANK" ] && n=$((n + 1)); fi
  done
  echo "$n"
}
# Of the jobs waiting in this lane, is it this repository's turn? A better
# ranked repository goes first; among equals the one served longest ago goes,
# and a tie goes to the name that sorts first.
my_turn() {
  local f other mine theirs r
  mine=$(num "$STATE/turn.$LANE.$KEY")
  for f in "$STATE"/want."$LANE".[0-9u]*; do
    [ "$f" = "$WANT" ] && continue
    live "$f" || continue
    other=$(cat "$f" 2>/dev/null)
    [ -n "$other" ] && [ "$other" != "$KEY" ] || continue
    r=$(rank "$other")
    [ "$r" -lt "$MY_RANK" ] && return 1
    [ "$r" -gt "$MY_RANK" ] && continue
    theirs=$(num "$STATE/turn.$LANE.$other")
    [ "$theirs" -lt "$mine" ] && return 1
    [ "$theirs" = "$mine" ] && [ "$other" \< "$KEY" ] && return 1
  done
  return 0
}
# May this job start now? Sets WAITING_FOR when it may not.
free_now() {
  local running window_waiting build_waiting last
  tally
  look
  running=$((N_BUILD + N_WINDOW))
  WAITING_FOR=
  if [ "$N_ALONE" != 0 ]; then WAITING_FOR="a run that has the whole Mac"; return 1; fi
  # Something run by hand goes before any job; so does a job still waiting
  # under the guard before this one, which knows nothing of lanes.
  if [ "$(count "$STATE"/want.alone.* "$STATE"/want-excl.*)" != 0 ]; then
    WAITING_FOR="a run that needs the whole Mac, ahead in the queue"; return 1
  fi
  # Only jobs that rank at least as well as this one can hold it back.
  window_waiting=$(($(count "$STATE"/want.window.L*) + $(waiting noworse window)))
  build_waiting=$(waiting noworse build)
  last=$(cat "$STATE/turn.lane" 2>/dev/null)
  if [ "$LANE" = window ]; then
    if [ "$(count "$STATE"/want.window.L*)" != 0 ]; then WAITING_FOR="a local run (mac-ci-turn) ahead in the queue"; return 1; fi
    if [ "$N_WINDOW" != 0 ]; then WAITING_FOR="the window lane"; return 1; fi
    if [ "$running" -ge "$CAP_NOW" ]; then WAITING_FOR="a free place (${WHY:-$CAP at a time})"; return 1; fi
    # With one place for everything, the lanes take turns too.
    if [ "$CAP_NOW" = 1 ] && [ "$build_waiting" != 0 ] && [ "$last" = window ]; then
      WAITING_FOR="a build job whose turn it is (${WHY:-one at a time})"; return 1
    fi
  else
    # A window job that could start as soon as a place is free keeps one
    # place: two builds in a row would otherwise shut it out for good.
    local keep=0
    [ "$window_waiting" != 0 ] && [ "$N_WINDOW" = 0 ] && keep=1
    [ "$CAP_NOW" = 1 ] && [ "$last" != build ] && [ "$(count "$STATE"/want.window.L*)" = 0 ] && keep=0
    if [ $((running + keep)) -ge "$CAP_NOW" ]; then
      if [ "$keep" = 1 ] && [ "$running" -lt "$CAP_NOW" ]; then WAITING_FOR="a window job ahead in the queue"
      else WAITING_FOR="a free place (${WHY:-$CAP at a time})"; fi
      return 1
    fi
  fi
  if ! my_turn; then WAITING_FOR="another repository's turn in the $LANE lane"; return 1; fi
  # A repository that goes first waits in the other lane and could use the
  # last free place: leave it that place. (A window job cannot use it while
  # the window lane is taken.)
  local other_lane=build
  [ "$LANE" = build ] && other_lane=window
  if [ $((running + 1)) -ge "$CAP_NOW" ] && [ "$(waiting better "$other_lane")" != 0 ] &&
    { [ "$other_lane" = build ] || [ "$N_WINDOW" = 0 ]; }; then
    WAITING_FOR="a $other_lane job of a repository that goes first"; return 1
  fi
  # Nothing of ours is running and the Mac is busy anyway: someone is working
  # it by hand. Give it time, but not for ever.
  [ -n "$BUSY" ] || busy_since=
  if [ -n "$BUSY" ] && [ "$running" = 0 ]; then
    [ -n "$busy_since" ] || busy_since=$(date +%s)
    if [ $(($(date +%s) - busy_since)) -lt "$BUSY_WAIT" ]; then
      WAITING_FOR="$BUSY; waiting up to $((BUSY_WAIT / 60)) min for it to calm down"; return 1
    fi
    echo "maple-mac guard: $BUSY, still so after $((BUSY_WAIT / 60)) min; starting anyway"
  fi
  return 0
}
holders() {
  local d out=
  for d in "$STATE"/hold.* "$LOCK"; do
    [ -d "$d" ] || continue
    [ "$d" = "$LOCK" ] || live "$d" || continue
    out="$out$(cat "$d/owner" 2>/dev/null || echo '?') [$(cat "$d/mode" 2>/dev/null || echo alone), $(($(age "$d") / 60)) min]; "
  done
  echo "${out:-nothing}"
}
quit() { rm -f "$WANT"; echo "maple-mac guard: $1"; exit 1; }

# Cancelling the job signals this hook: leave at once so the worker can finish.
# (bash runs a trap only between commands, hence the short, waited-on sleep.)
trap 'quit "cancelled while waiting"' INT TERM HUP
started=$(date +%s)
said=
said_why=
busy_since=
while :; do
  gone && quit "this job was cancelled while waiting; giving up"
  enter
  reap
  [ -e "$WANT" ] || echo "$KEY" >"$WANT"
  if free_now; then
    mkdir "$STATE/hold.$ME"
    echo "$LANE" >"$STATE/hold.$ME/mode"
    echo "${RUNNER_NAME:-?} $REPO run ${GITHUB_RUN_ID:-?}" >"$STATE/hold.$ME/owner"
    rm -f "$WANT"
    seq=$(($(num "$STATE/seq") + 1))
    echo "$seq" >"$STATE/seq"
    echo "$seq" >"$STATE/turn.$LANE.$KEY"
    echo "$LANE" >"$STATE/turn.lane"
    chmod 666 "$STATE/seq" "$STATE/turn.lane" "$STATE/turn.$LANE.$KEY" 2>/dev/null
    leave
    break
  fi
  who=$(holders)
  leave
  now=$(date +%s)
  # Once a minute, and whenever the reason changes.
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ] || [ "$WAITING_FOR" != "$said_why" ]; then
    echo "maple-mac guard: $LANE job waiting $(((now - started) / 60)) min for $WAITING_FOR. Running now: $who"
    said=$now said_why=$WAITING_FOR
  fi
  sleep 3 &
  wait $!
done
trap - INT TERM HUP
if gone; then
  rm -rf "$STATE/hold.$ME"
  exit 1
fi
# The `cores` share for whatever this job compiles. Hooks may write the job's
# environment file; a build tool that reads none of these is simply unbounded.
if [ -n "${GITHUB_ENV:-}" ] && [ -w "${GITHUB_ENV:-}" ]; then
  {
    echo "MAPLE_MAC_LANE=$LANE"
    echo "MAPLE_MAC_CORES=$HALF"
    echo "CARGO_BUILD_JOBS=$HALF"
    echo "MAKEFLAGS=-j$HALF"
    echo "CMAKE_BUILD_PARALLEL_LEVEL=$HALF"
    echo "RAYON_NUM_THREADS=$HALF"
  } >>"$GITHUB_ENV"
fi
echo "maple-mac guard: running in the $LANE lane, $HALF of $NCPU cores for compiling (at most $CAP jobs at a time, one of them with a window)"
exit 0
