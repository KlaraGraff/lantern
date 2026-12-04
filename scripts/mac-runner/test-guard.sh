#!/bin/bash
# Exercises guard.sh and release.sh for real, with stand-in Runner.Worker
# processes and a throwaway state directory: nothing here touches the Mac's
# live queue. Runs on macOS (bash 3.2) and Linux.
#   bash scripts/mac-runner/test-guard.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/guard-test.XXXXXX")
trap 'pkill -f "$T/" 2>/dev/null; rm -rf "$T"' EXIT
for f in guard release turn; do
  sed -e 's|__REPO__|test/repo|' -e "s|^STATE=[^ ]*|STATE=$T/state|" -e "s|^LOCK=[^ ]*|LOCK=$T/lock|" \
    -e "s|^SLOTS_FILE=.*|SLOTS_FILE=$T/slots|" "$HERE/$f.sh" >"$T/$f.sh"
done
mv "$T/turn.sh" "$T/mac-ci-turn" # the guards know a live turn by this name
echo 2 >"$T/slots"
# A stand-in worker: runs the guard, "works" for $2 seconds, runs release.
cat >"$T/Runner.Worker" <<W
#!/bin/bash
# usage: Runner.Worker name seconds [shared]
export GITHUB_REPOSITORY=test/repo GITHUB_EVENT_NAME=push RUNNER_NAME=\$1 GITHUB_RUN_ID=\$1 GITHUB_JOB=build
[ "\${3:-}" = shared ] && export GITHUB_JOB=shared-build
[ "\${3:-}" = health ] && export GITHUB_JOB=mac-health
# Started exactly as the runner starts a hook.
/bin/bash --noprofile --norc -e -o pipefail "$T/guard.sh" >"$T/\$1.log" 2>&1 || { echo refused >"$T/\$1.end"; exit 1; }
date +%s >"$T/\$1.start"
sleep "\$2"
date +%s >"$T/\$1.end"
/bin/bash --noprofile --norc -e -o pipefail "$T/release.sh"
W
worker() { bash "$T/Runner.Worker" "$@" >/dev/null 2>&1 & } # detached from our output: a killed worker's sleep lives on
fail=0
ok() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1"; fail=1; }
t() { cat "$T/$1" 2>/dev/null || echo 0; }
clean() { wait; rm -rf "$T/state" "$T/lock" "$T"/*.log "$T"/*.start "$T"/*.end; }

echo "1. two shared jobs run at the same time; a third waits for a slot"
worker a 6 shared; worker b 6 shared; sleep 1; worker c 1 shared; wait
[ "$(t b.start)" -lt "$(t a.end)" ] && [ "$(t a.start)" -lt "$(t b.end)" ] && ok "a and b overlapped" || bad "a and b did not overlap"
first=$(t a.end); [ "$(t b.end)" -lt "$first" ] && first=$(t b.end)
[ "$(t c.start)" -ge "$first" ] && ok "c started only when a slot was free" || bad "c started with both slots taken"
clean

echo "2. an exclusive job waits for shared jobs to finish, and goes ahead of later shared ones"
worker a 6 shared; sleep 1; worker x 4; sleep 1; worker d 1 shared; wait
[ "$(t x.start)" -ge "$(t a.end)" ] && ok "exclusive x waited for shared a" || bad "x ran beside a"
[ "$(t d.start)" -ge "$(t x.end)" ] && ok "shared d, queued later, waited for x" || bad "d ran beside or before x"
grep -q "waiting .* for: a test/repo run a \[shared" "$T/x.log" && ok "log names whom x waited for" || bad "log does not name the holder"
clean

echo "3. a place whose job died is cleared and the next job runs within a minute"
worker dead 300; sleep 2
pkill -KILL -f "$T/Runner.Worker dead" # the worker dies; release.sh never runs
[ -d "$T/lock" ] && ok "dead job left its lock behind" || bad "expected a leftover lock"
s=$(date +%s); worker next 1; wait
took=$(($(t next.start) - s))
[ "$(t next.start)" != 0 ] && [ "$took" -lt 60 ] && ok "next job started after ${took}s" || bad "next job did not start within 60s"
grep -q "gone without giving its place back" "$T/next.log" && ok "log says the leftover was cleared" || bad "no log line about the leftover"
clean

echo "4. a job cancelled while waiting leaves at once and takes nothing"
worker a 8; sleep 1; worker w 1; sleep 2
g=$(pgrep -f "$T/guard.sh" | tail -1); s=$(date +%s); kill -TERM "$g"
for i in 1 2 3 4 5 6 7 8 9 10; do [ -e "$T/w.end" ] && break; sleep 0.5; done
[ "$(cat "$T/w.end" 2>/dev/null)" = refused ] && [ $(($(date +%s) - s)) -le 5 ] && ok "waiting guard left within 5s" || bad "waiting guard did not leave"
[ "$(ls "$T/state" | grep -c want-excl)" = 0 ] && ok "its queue marker is gone" || bad "queue marker left behind"
clean

echo "5. the first guard's single lock: a dead pid goes at once; no pid is waited for, not fatal"
mkdir "$T/lock"; echo "old run" >"$T/lock/owner"; echo 999999 >"$T/lock/pid"
s=$(date +%s); worker n 1; wait
[ $(($(t n.start) - s)) -lt 10 ] && ok "old lock with a dead pid cleared" || bad "old lock with a dead pid blocked the job"
clean
mkdir "$T/lock"; echo "older run" >"$T/lock/owner" # no pid file: what the first guard wrote
worker p 1; sleep 5
[ ! -e "$T/p.end" ] && grep -q "waiting .* for: older run" "$T/p.log" && ok "job waits for a lock with no pid instead of failing" || bad "job did not wait: $(cat "$T/p.end" "$T/p.log" 2>/dev/null | tr '\n' ' ')"
rm -rf "$T/lock"; wait
[ "$(t p.start)" != 0 ] && ok "and runs once that lock is released" || bad "job never ran after the lock was released"
clean

echo "6. missing slots file and a mutex removed under the guard do not fail the job"
rm -f "$T/slots"; worker q 1 shared; wait
[ "$(t q.start)" != 0 ] && ok "ran with no slots file (default 2)" || bad "failed with no slots file"
echo 2 >"$T/slots"
clean

echo "7. mac-ci-turn: waits for the running job, goes before a waiting job, gives the place back"
turn() { bash "$T/mac-ci-turn" "$@" >"$T/turn.log" 2>&1 & }
worker a 5; sleep 1
turn sh -c "date +%s >$T/l.start; sleep 3; date +%s >$T/l.end"
sleep 1; worker z 1; wait
[ "$(t l.start)" -ge "$(t a.end)" ] && ok "local run waited for job a" || bad "local run ran beside a"
[ "$(t z.start)" -ge "$(t l.end)" ] && ok "job z, queued later, waited for the local run" || bad "z ran beside or before the local run"
grep -q "local run (mac-ci-turn) ahead\|for: local .* mac-ci-turn" "$T/z.log" && ok "log names the local run" || bad "z's log does not name the local run: $(tr '\n' ' ' <"$T/z.log")"
[ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "nothing of the local run is left" || bad "local run left a marker: $(ls "$T/state")"
clean
worker a 6; sleep 1
bash "$T/mac-ci-turn" --wait 2 true >"$T/turn.log" 2>&1; rc=$?
[ "$rc" = 75 ] && [ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "--wait gives up with 75 and leaves nothing" || bad "--wait: exit $rc, state $(ls "$T/state" | tr '\n' ' ')"
wait; clean
turn sleep 300; sleep 2
pkill -KILL -f "$T/mac-ci-turn sleep 300"; pkill -f "sleep 300"
s=$(date +%s); worker next 1; wait
[ "$(t next.start)" != 0 ] && [ $(($(t next.start) - s)) -lt 30 ] && ok "a killed local run does not hold up the next job" || bad "killed local run blocked the next job"
clean
bash "$T/mac-ci-turn" sh -c 'exit 7' >/dev/null 2>&1; [ $? = 7 ] && ok "passes the command's exit status on" || bad "exit status lost"
clean

echo "8. the health probe takes no place and does not wait"
worker a 5; sleep 1; s=$(date +%s); worker h 1 health; sleep 3
[ "$(t h.end)" != 0 ] && [ "$(t h.end)" != refused ] && [ "$(t h.end)" -lt "$(($(t a.start) + 5))" ] && ok "probe ran beside an exclusive job" || bad "probe waited or failed: $(cat "$T/h.log" 2>/dev/null | tr '\n' ' ')"
wait; clean

[ "$fail" = 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
exit "$fail"
