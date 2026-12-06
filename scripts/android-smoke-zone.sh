#!/usr/bin/env bash
# The time zone step of the Android smoke run. Lantern logs the zone it found
# as it starts (src/time.rs): jiff alone would quietly take UTC where it finds
# none, and on Android the app reads persist.sys.timezone, with the APEX copy
# of the zone rules behind it (src/platform/timezone.rs).
#
#   scripts/android-smoke-zone.sh set <zone> <out-dir>
#       Before the app first starts: switch the emulator to <zone>, through
#       AlarmManager's setTimeZone with the shell's own permission (`service
#       call alarm 3`, what Appium does), automatic detection off so nothing
#       switches it back. No root, and no cold boot: the snapshot keeps the
#       zone it was saved in, and on the one run that cold-booted with
#       `-timezone` instead (12-06), Google's speech engine failed to start.
#   scripts/android-smoke-zone.sh check <zone> <out-dir> [<source>]
#       The zone the app logged at start must be <zone>, found as <source>
#       when given (android-smoke.yml: `persist.sys.timezone, APEX tzdata`,
#       the rules the system's own clock reads). Expects a debug Lantern
#       installed and started once (android-launch-check.sh), so run-as can
#       read its log.
#   scripts/android-smoke-zone.sh restore <out-dir>
#       Put back the zone and the automatic detection `set` found, so every
#       later step runs as it did before this step existed.
#
# Writes time-zone.txt (and, between set and restore, zone-before) to <out-dir>.
set -uo pipefail

MODE=${1:-}
shift
case "$MODE" in
  set | check) ZONE=$1 DIR=$2 SOURCE=${3:-} ;;
  restore) DIR=$1 ;;
  *)
    echo "usage: $0 set <zone> <out-dir> | check <zone> <out-dir> [<source>] | restore <out-dir>" >&2
    exit 2
    ;;
esac
mkdir -p "$DIR"
OUT=$(cd "$DIR" && pwd)
PKG=com.klaragraff.lantern
say() { echo "android-zone: $*" | tee -a "$OUT/time-zone.txt"; }
on_device() { adb shell -n "$@" </dev/null | tr -d '\r'; }
zone_now() { on_device getprop persist.sys.timezone; }
# switch_to <zone>: true once the system's own property says <zone>.
switch_to() {
  on_device service call alarm 3 s16 "$1" >/dev/null
  for _ in $(seq 20); do
    [ "$(zone_now)" = "$1" ] && return 0
    sleep 0.5
  done
  # The time zone detector's own way in, should the call above ever move.
  on_device cmd time_zone_detector suggest_manual_time_zone --zone_id "$1" >/dev/null 2>&1
  for _ in $(seq 20); do
    [ "$(zone_now)" = "$1" ] && return 0
    sleep 0.5
  done
  return 1
}

case "$MODE" in
  set)
    before=$(zone_now)
    auto=$(on_device settings get global auto_time_zone)
    echo "$before $auto" >"$OUT/zone-before"
    on_device settings put global auto_time_zone 0 >/dev/null
    if switch_to "$ZONE"; then
      say "emulator switched from ${before:-no zone} to $ZONE"
      exit 0
    fi
    say "FAIL: the emulator is still in $(zone_now), not $ZONE"
    exit 1
    ;;
  check)
    say "emulator set to $(zone_now)"
    zone=$(on_device run-as "$PKG" cat logs/lantern.log 2>/dev/null |
      grep -oE 'time zone: [^(]*\([^)]*\)' | grep -v 'time zone: now ' | tail -1)
    say "app's ${zone:-log has no time zone line}"
    case "$zone" in
      "time zone: $ZONE ($SOURCE"*)
        say "PASS"
        exit 0
        ;;
    esac
    say "FAIL: expected $ZONE (${SOURCE:-any way})"
    exit 1
    ;;
  restore)
    [ -f "$OUT/zone-before" ] || exit 0
    read -r before auto <"$OUT/zone-before"
    rm -f "$OUT/zone-before"
    if [ -n "$before" ] && switch_to "$before"; then
      say "emulator back in $before"
    else
      say "could not put the emulator back in ${before:-its zone}; it stays in $(zone_now)"
    fi
    case "$auto" in 0 | 1) on_device settings put global auto_time_zone "$auto" >/dev/null ;; esac
    exit 0
    ;;
esac
