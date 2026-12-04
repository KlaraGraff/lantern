#!/bin/bash
# mac-ci-turn: run something by hand on maple's Mac with the Mac to itself.
#
#   mac-ci-turn [--wait SECONDS] <command> [args...]
#
# The self-hosted runners (scripts/mac-runner) share the Mac through places in
# /tmp/maple-mac-ci.d; guard.sh gives them to jobs. This takes an exclusive
# place the same way, for a local verification or a timing that must not run
# beside a CI job. It goes ahead of every job still waiting, waits for the
# jobs already running to finish (by default as long as it takes; with --wait,
# it gives up after that many seconds and exits 75), runs the command, and
# gives the place back when the command ends or this script is interrupted.
# If it is killed outright, the guards notice that its process is gone.
#
# setup.sh installs it as /usr/local/bin/mac-ci-turn. The name matters: the
# guards recognise a live turn by `mac-ci-turn` in its command line.
set -u
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
STALE_AFTER=1800
WAIT=
if [ "${1:-}" = --wait ]; then WAIT=${2:?--wait needs a number of seconds}; shift 2; fi
[ $# -gt 0 ] || { sed -n '2,5p' "$0"; exit 64; }

ME=L$$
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
busy() { # prints who holds a place; empty when the Mac is free
  local d out=
  for d in "$STATE"/hold.*; do
    [ "$d" = "$STATE/hold.$ME" ] && continue
    live "$d" || continue
    out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
  done
  # An earlier local turn that is still waiting goes first.
  for d in "$STATE"/want-excl.L*; do
    [ "$d" = "$STATE/want-excl.$ME" ] && continue
    live "$d" && [ "$d" -ot "$STATE/want-excl.$ME" ] && out="${out}an earlier local run; "
  done
  [ -d "$LOCK" ] && out="$out$(cat "$LOCK/owner" 2>/dev/null || echo 'an old lock'); "
  printf %s "$out"
}
give_back() { rm -rf "$STATE/hold.$ME" "$STATE/want-excl.$ME" 2>/dev/null; }
trap 'give_back; exit 130' INT TERM HUP
trap give_back EXIT

if ! : 2>/dev/null >"$STATE/want-excl.$ME"; then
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
    echo exclusive >"$STATE/hold.$ME/mode"
    echo "local $(id -un) mac-ci-turn: $1" >"$STATE/hold.$ME/owner"
    rm -f "$STATE/want-excl.$ME"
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
echo "mac-ci-turn: the Mac is yours; CI jobs wait until this ends" >&2
"$@"
status=$?
give_back
exit "$status"
