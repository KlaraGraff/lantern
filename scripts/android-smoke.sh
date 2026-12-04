#!/usr/bin/env bash
# The Android emulator smoke run (package 9): one debug APK, one booted
# emulator, every check a reader's first minutes touch, in order.
#
#   scripts/android-smoke.sh <debug.apk> <books-dir> <out-dir>
#
#   1. install   android-launch-check.sh   install, cold start, first-run guide,
#                                          safe area, back key, search keyboard
#   2. import    android-import-check.sh   system file picker and "Open with"
#   3. reading   android-smoke-check.mjs   page turns, word card and dictionary,
#                                          pronounce, settings / position / library
#                                          surviving a kill and restart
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
step() {
  local name=$1
  shift
  echo "::group::$name"
  local start=$SECONDS
  "$@"
  local status=$?
  echo "::endgroup::"
  result[$name]="$([ $status = 0 ] && echo pass || echo FAIL) ($((SECONDS - start)) s)"
  echo "android-smoke: $name ${result[$name]}"
  return $status
}

step install bash scripts/android-launch-check.sh "$APK" "$OUT"
installed=$?
if [ $installed = 0 ]; then
  step import bash scripts/android-import-check.sh "$BOOKS" "$OUT"
  imported=$?
else
  result[import]="skipped (install failed)"
  imported=1
fi
if [ $imported = 0 ]; then
  step reading node scripts/android-smoke-check.mjs "$OUT"
else
  result[reading]="skipped (no imported book)"
fi
# Read aloud needs only the app; it reinstalls (keeping data) and starts it.
step speech bash scripts/android-speech-check.sh "$APK" "$OUT"

failed=0
{
  echo "### Android emulator smoke"
  echo
  echo "| Step | Result |"
  echo "|---|---|"
  for name in install import reading speech; do
    echo "| $name | ${result[$name]:-not run} |"
    case "${result[$name]:-}" in pass*) ;; *) failed=1 ;; esac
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
exit $failed
