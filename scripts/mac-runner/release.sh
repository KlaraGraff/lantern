#!/bin/bash
# Job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED): gives back the place
# on the Mac that guard.sh took for this job's Runner.Worker.
set +e +o pipefail # the runner starts hooks with -e; nothing here may fail the job
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
p=$PPID
for i in 1 2 3 4 5; do
  case "$(ps -o command= -p "$p" 2>/dev/null)" in
    *Runner.Worker*)
      rm -rf "$STATE/hold.$p" "$STATE/want-excl.$p" "$STATE/want.build.$p" "$STATE/want.window.$p"
      [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$p" ] && rm -rf "$LOCK"
      break
      ;;
  esac
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  [ -n "$p" ] && [ "$p" -gt 1 ] || break
done
# A job that started under the first guard holds the one old lock instead.
owner=$(cat "$LOCK/owner" 2>/dev/null) || exit 0
case "$owner" in
  "${RUNNER_NAME:-?} "*) rm -rf "$LOCK" ;;
esac
exit 0
