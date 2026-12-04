#!/bin/bash
# mac-ci-turn: run something heavy by hand on maple's Mac, in the same queue
# as the CI jobs.
#
#   mac-ci-turn [--alone] [--wait SECONDS] <command> [args...]
#
# The self-hosted runners (scripts/mac-runner) share the Mac through places in
# /tmp/maple-mac-ci.d; guard.sh gives them to jobs: at most two at a time, at
# most one of them with a window. This takes one of those places for a local
# build, a simulator run or a test script, counted as the window one, so one
# CI build may still run beside it. With --alone it takes the whole Mac, for
# a timing that nothing may disturb. Either way it goes ahead of every job
# still waiting, waits for the jobs in its way to finish (by default as long
# as it takes; with --wait, it gives up after that many seconds and exits
# 75), runs the command, and gives the place back when the command ends or
# this script is interrupted. If it is killed outright, the guards notice
# that its process is gone.
#
# setup.sh installs it as /usr/local/bin/mac-ci-turn. The name matters: the
# guards recognise a live turn by `mac-ci-turn` in its command line.
set -u
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
CAP_FILE=/usr/local/libexec/maple-mac-ci/slots
STALE_AFTER=1800
WAIT=
KIND=window
while :; do
  case "${1:-}" in
    --alone) KIND=alone; shift ;;
    --wait) WAIT=${2:?--wait needs a number of seconds}; shift 2 ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { sed -n '2,6p' "$0"; exit 64; }
CAP=$(cat "$CAP_FILE" 2>/dev/null)
case "$CAP" in [1-9]) ;; *) CAP=2 ;; esac

ME=L$$
WANT=$STATE/want.$KIND.$ME
age() {
  local m
  m=$(stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null)
  case "$m" in '' | *[!0-9]*) echo 0 ;; *) echo $(($(date +%s) - m)) ;; esac
}
live() {
  local id=${1##*.}
  [ -e "$1" ] || return 1
  case "$id" in
    u*) [ "$(age "$1")" -le "$STALE_AFTER" ] ;;
    L*) case "$(ps -o command= -p "${id#L}" 2>/dev/null)" in *mac-ci-turn*) return 0 ;; esac; return 1 ;;
    *) case "$(ps -o command= -p "$id" 2>/dev/null)" in *Runner.Worker*) return 0 ;; esac; return 1 ;;
  esac
}
mkdir -p "$STATE" 2>/dev/null && chmod 1777 "$STATE" 2>/dev/null
MUTEX=$STATE/mutex
enter() {
  local n=0
  until mkdir "$MUTEX" 2>/dev/null; do
    n=$((n + 1))
    # A guard that died inside its critical section: the guards clear it after
    # 20 s; this script may not be allowed to, so it only stops waiting for it.
    if [ "$n" -gt 150 ]; then rmdir "$MUTEX" 2>/dev/null; return 0; fi
    sleep 0.2
  done
}
leave() { rmdir "$MUTEX" 2>/dev/null; }
busy() { # prints what is in the way; empty when this run may start
  local d out= running=0 mode
  for d in "$STATE"/hold.*; do
    [ "$d" = "$STATE/hold.$ME" ] && continue
    live "$d" || continue
    mode=$(cat "$d/mode" 2>/dev/null)
    running=$((running + 1))
    # A build job may stay beside a run that only needs one place.
    [ "$KIND" = window ] && { [ "$mode" = build ] || [ "$mode" = shared ]; } && continue
    out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
  done
  [ -z "$out" ] && [ "$KIND" = window ] && [ "$running" -ge "$CAP" ] && out="$running jobs running, $CAP at most; "
  # An earlier local turn that is still waiting goes first.
  for d in "$STATE"/want.window.L* "$STATE"/want.alone.L* "$STATE"/want-excl.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && [ "$d" -ot "$WANT" ] && out="${out}an earlier local run; "
  done
  [ -d "$LOCK" ] && out="$out$(cat "$LOCK/owner" 2>/dev/null || echo 'an old lock'); "
  printf %s "$out"
}
give_back() { rm -rf "$STATE/hold.$ME" "$WANT" 2>/dev/null; }
trap 'give_back; exit 130' INT TERM HUP
trap give_back EXIT

if ! : 2>/dev/null >"$WANT"; then
  echo "mac-ci-turn: cannot write to $STATE; run scripts/mac-runner/setup.sh start once. Not running." >&2
  exit 73
fi
started=$(date +%s)
said=
while :; do
  enter
  who=$(busy)
  if [ -z "$who" ]; then
    mkdir "$STATE/hold.$ME" || { leave; echo "mac-ci-turn: cannot take a place in $STATE. Not running." >&2; exit 73; }
    echo "$KIND" >"$STATE/hold.$ME/mode"
    echo "local $(id -un) mac-ci-turn: $1" >"$STATE/hold.$ME/owner"
    chmod -R a+rX "$STATE/hold.$ME" 2>/dev/null
    rm -f "$WANT"
    leave
    break
  fi
  leave
  now=$(date +%s)
  if [ -n "$WAIT" ] && [ $((now - started)) -ge "$WAIT" ]; then
    echo "mac-ci-turn: still busy after ${WAIT}s ($who); not running" >&2
    exit 75
  fi
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ]; then
    echo "mac-ci-turn: waiting $(((now - started) / 60)) min for: $who" >&2
    said=$now
  fi
  sleep 3 &
  wait $!
done
if [ "$KIND" = alone ]; then
  echo "mac-ci-turn: the Mac is yours alone; CI jobs wait until this ends" >&2
else
  echo "mac-ci-turn: you have a place; at most one CI build runs beside this" >&2
fi
"$@"
status=$?
give_back
exit "$status"
