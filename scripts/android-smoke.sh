#!/usr/bin/env bash
# The Android emulator smoke run (package 9): one debug APK, one booted
# emulator, every check a reader's first minutes touch, in order.
#
#   scripts/android-smoke.sh <debug.apk> <books-dir> <out-dir>
#
#   1. install   android-launch-check.sh   install, cold start, first-run guide,
#                                          safe area, back key, search keyboard
#      zone      android-smoke-zone.sh     the time zone the app found, when
#                                          LANTERN_EXPECT_TIME_ZONE names one
#                                          (android-smoke.yml): the emulator is
#                                          switched to it before install and
#                                          put back after this step
#   2. import    android-import-check.sh   system file picker and "Open with"
#                                          (the book is added and opened)
#   3. reading   android-smoke-check.mjs   page turns, word card and dictionary,
#                                          pronounce, settings / position / library
#                                          surviving a kill and restart, a book
#                                          shared again opening, not doubling
#   4. speech    android-speech-check.sh   read aloud through the system engine
#
# A step that needs an earlier one is skipped when that one failed. Writes a
# table of the results to $GITHUB_STEP_SUMMARY when it is set, and exits
# non-zero when any step failed.
set -uo pipefail

APK=$1
BOOKS=$2
mkdir -p "$3"
OUT=$(cd "$3" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

declare -A result
# The emulator itself can die under a step (seen twice before the build's
# Gradle daemons were stopped); every later step would only wait on adb.
alive() { timeout 20 adb get-state >/dev/null 2>&1; }
# step <name> <minutes> <command...>: a step that hangs is killed and fails.
step() {
  local name=$1 minutes=$2
  shift 2
  echo "::group::$name"
  local start=$SECONDS
  timeout --kill-after=30 "${minutes}m" "$@"
  local status=$?
  [ $status = 124 ] && echo "android-smoke: $name timed out after ${minutes} min"
  echo "::endgroup::"
  result[$name]="$([ $status = 0 ] && echo pass || echo FAIL) ($((SECONDS - start)) s)"
  # Exit 3: the step ran but the emulator image could not do its part (see the
  # speech check). Green with a loud note, never mistaken for a pass of the audio.
  [ $status = 3 ] && result[$name]="pass, audio NOT checked: system speech engine unavailable on this emulator image ($((SECONDS - start)) s)"
  alive || result[$name]="${result[$name]}, emulator gone afterwards"
  echo "android-smoke: $name ${result[$name]}"
  [ $status = 3 ] && return 0
  return $status
}

steps=(install)
ZONE=${LANTERN_EXPECT_TIME_ZONE:-}
if [ -n "$ZONE" ]; then
  # Before the app first starts: it logs the zone it found as it starts.
  echo "::group::zone: switch the emulator"
  bash scripts/android-smoke-zone.sh set "$ZONE" "$OUT"
  zone_set=$?
  echo "::endgroup::"
fi
step install 10 bash scripts/android-launch-check.sh "$APK" "$OUT"
installed=$?
if [ -n "$ZONE" ]; then
  steps+=(zone)
  if [ $zone_set != 0 ]; then
    result[zone]="FAIL (the emulator would not switch to $ZONE)"
  elif [ $installed = 0 ]; then
    step zone 2 bash scripts/android-smoke-zone.sh check "$ZONE" "$OUT" "${LANTERN_EXPECT_TIME_ZONE_SOURCE:-}"
  else
    result[zone]="skipped (install failed)"
  fi
  # The later steps run in the zone the emulator had, as they always have.
  bash scripts/android-smoke-zone.sh restore "$OUT"
fi
steps+=(import reading speech)
if [ $installed = 0 ]; then
  step import 10 bash scripts/android-import-check.sh "$BOOKS" "$OUT"
  imported=$?
else
  result[import]="skipped (install failed)"
  imported=1
fi
if [ $imported = 0 ]; then
  step reading 30 node scripts/android-smoke-check.mjs "$OUT"
else
  result[reading]="skipped (no imported book)"
fi
# Read aloud needs only the app; it reinstalls (keeping data) and starts it.
if alive; then
  step speech 10 bash scripts/android-speech-check.sh "$APK" "$OUT"
else
  result[speech]="skipped (the emulator is gone)"
fi

failed=0
for name in "${steps[@]}"; do
  case "${result[$name]:-}" in pass*) ;; *) failed=1 ;; esac
done
{
  echo "### Android emulator smoke"
  echo
  echo "| Step | Result |"
  echo "|---|---|"
  for name in "${steps[@]}"; do
    echo "| $name | ${result[$name]:-not run} |"
  done
  if [ -f "$OUT/smoke.json" ]; then
    echo
    echo "| Reading check | |"
    echo "|---|---|"
    node -e '
      const r = require(process.argv[1]);
      for (const [name, c] of Object.entries(r.checks)) console.log(`| ${name} | ${c.ok ? "ok" : "**FAIL**"} |`);
      for (const f of r.failures.filter((f) => !(f in r.checks))) console.log(`| ${f} | **FAIL** |`);
    ' "$OUT/smoke.json"
  fi
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
# The workflow also gates on this file: the emulator action's own exit status
# is not something to lean on when the emulator died under the script.
[ "$failed" = 0 ] && echo pass >"$OUT/status" || echo fail >"$OUT/status"
exit $failed
