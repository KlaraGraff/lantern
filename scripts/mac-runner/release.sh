#!/bin/bash
# Job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED): frees the Mac-wide
# one-job lock that guard.sh took, if this runner holds it.
LOCK=/tmp/maple-mac-ci.lock
owner=$(cat "$LOCK/owner" 2>/dev/null) || exit 0
case "$owner" in
  "${RUNNER_NAME:-?} "*) rm -rf "$LOCK" ;;
esac
exit 0
