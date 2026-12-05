#!/bin/bash
# Run inside a job on maple's Mac: did the installed guard (root-owned, maybe
# older than this branch) give this job the place its lane should have, and
# did the limits it sets reach the job?   bash check-place.sh build|window
set -u
want=${1:?lane}
state=/tmp/maple-mac-ci.d
slug=${GITHUB_REPOSITORY/\//_}
guard=/usr/local/libexec/maple-mac-ci/guard-$slug$([ "$want" = build ] && echo .build).sh
if ! grep -q '^LANE=' "$guard" 2>/dev/null; then
  echo "::notice::The installed guard is older than this branch and knows no lanes yet; run setup.sh start on the Mac to install this one."
  exit 0
fi
bad=0
# Two jobs of one run can be on the Mac at once: tell them apart by runner.
mine=$(grep -lxF "${RUNNER_NAME:-?} $GITHUB_REPOSITORY run $GITHUB_RUN_ID" "$state"/hold.*/owner 2>/dev/null | head -1)
if [ -z "$mine" ]; then
  echo "::error::no place recorded for run $GITHUB_RUN_ID"; ls -la "$state"; exit 1
fi
mode=$(cat "$(dirname "$mine")/mode")
echo "place: $(cat "$mine") ($mode)"
[ "$mode" = "$want" ] || { echo "::error::this job sits in the '$mode' lane, expected '$want'"; bad=1; }
# The guard writes these to the job's environment file.
echo "from the guard: MAPLE_MAC_LANE=${MAPLE_MAC_LANE:-} MAPLE_MAC_CORES=${MAPLE_MAC_CORES:-} CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-} MAKEFLAGS=${MAKEFLAGS:-}"
[ "${MAPLE_MAC_LANE:-}" = "$want" ] || { echo "::error::the guard's environment did not reach the job (MAPLE_MAC_LANE='${MAPLE_MAC_LANE:-}')"; bad=1; }
# maple's `cores` limit (setup.sh limits): half the cores unless he set it.
ncpu=$(sysctl -n hw.ncpu)
cores=$(cat /usr/local/libexec/maple-mac-ci/cores 2>/dev/null || true)
case "$cores" in
  all) cores=$ncpu ;;
  '' | *[!0-9]*) cores=$((ncpu / 2)) ;;
esac
[ "$cores" -ge 1 ] && [ "$cores" -le "$ncpu" ] || cores=$((ncpu / 2))
[ "${CARGO_BUILD_JOBS:-}" = "$cores" ] || { echo "::error::CARGO_BUILD_JOBS is '${CARGO_BUILD_JOBS:-}', expected $cores (the cores limit, of $ncpu cores)"; bad=1; }
# What the guard can see of the Mac from this account's background session.
echo "load: $(sysctl -n vm.loadavg)"
echo "seconds since the last key or mouse input: $(ioreg -c IOHIDSystem | awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }')"
echo "heat:"; pmset -g therm 2>&1 | sed 's/^/  /'
ls "$state" | sed 's/^/state: /'
exit "$bad"
