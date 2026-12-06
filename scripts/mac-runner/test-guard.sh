#!/bin/bash
# Exercises guard.sh, release.sh and turn.sh for real, with stand-in
# Runner.Worker processes, stand-in readings of the Mac's load, heat and
# keyboard, and a throwaway state directory: nothing here touches the Mac's
# live queue. Runs on macOS (bash 3.2) and Linux.
#   bash scripts/mac-runner/test-guard.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/guard-test.XXXXXX")
trap 'pkill -f "$T/" 2>/dev/null; rm -rf "$T"' EXIT
mkdir "$T/fake"
quiet() { echo 8 >"$T/fake/ncpu"; echo 0 >"$T/fake/load"; echo 99999 >"$T/fake/idle"; rm -f "$T/fake/hot"; }
quiet
place() { # the scripts as setup.sh installs them, pointed at the throwaway state
  sed -e "s|^STATE=[^ ]*|STATE=$T/state|" -e "s|^LOCK=[^ ]*|LOCK=$T/lock|" -e "s|^CAP_FILE=.*|CAP_FILE=$T/slots|" \
    -e "s|^FAKE=[^ ]*|FAKE=$T/fake|" -e "s|^BUSY_WAIT=[0-9]*|BUSY_WAIT=6|" "$@"
}
for repo in r1 r2; do
  for lane in build window; do
    place -e "s|__REPO__|test/$repo|" -e "s|__REPO_ID__||" -e "s|__LANE__|$lane|" "$HERE/guard.sh" >"$T/guard-$repo-$lane.sh"
  done
done
place "$HERE/release.sh" >"$T/release.sh"
place "$HERE/turn.sh" >"$T/mac-ci-turn" # the guards know a live turn by this name
echo 2 >"$T/slots"
# A stand-in worker: runs the guard, "works" for $2 seconds, runs release.
cat >"$T/Runner.Worker" <<W
#!/bin/bash
# usage: Runner.Worker name seconds build|window [r1|r2] [job id]
repo=\${4:-r1}
export GITHUB_REPOSITORY=test/\$repo GITHUB_EVENT_NAME=push RUNNER_NAME=\$1 GITHUB_RUN_ID=\$1 GITHUB_JOB=\${5:-job}
export GITHUB_ENV=$T/\$1.env; : >"\$GITHUB_ENV"
# Started exactly as the runner starts a hook.
/bin/bash --noprofile --norc -e -o pipefail "$T/guard-\$repo-\$3.sh" >"$T/\$1.log" 2>&1 || { echo refused >"$T/\$1.end"; exit 1; }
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
ran() { [ "$(t "$1.start")" != 0 ]; }
overlap() { ran "$1" && ran "$2" && [ "$(t "$1.start")" -lt "$(t "$2.end")" ] && [ "$(t "$2.start")" -lt "$(t "$1.end")" ]; }
after() { ran "$1" && ran "$2" && [ "$(t "$1.start")" -ge "$(t "$2.end")" ]; } # $1 started once $2 had ended
clean() { wait; rm -rf "$T/state" "$T/lock" "$T"/*.log "$T"/*.start "$T"/*.end "$T"/*.env; quiet; }

echo "1. build lane: two at once, a third waits for a place"
worker a 6 build r1; worker b 6 build r2; sleep 1; worker c 1 build r1; wait
overlap a b && ok "a and b overlapped" || bad "a and b did not overlap"
first=$(t a.end); [ "$(t b.end)" -lt "$first" ] && first=$(t b.end)
ran c && [ "$(t c.start)" -ge "$first" ] && ok "c started only when a place was free" || bad "c started with both places taken"
grep -q "CARGO_BUILD_JOBS=4" "$T/a.env" && grep -q "MAPLE_MAC_LANE=build" "$T/a.env" && ok "job is told to compile on half the cores (4 of 8)" || bad "no core limit in the job's environment: $(tr '\n' ' ' <"$T/a.env")"
clean

echo "2. window lane: one at a time, beside one build; never three jobs"
worker w1 6 window r1; sleep 1; worker b1 6 build r1; sleep 1; worker w2 2 window r2; worker b2 2 build r2; wait
overlap w1 b1 && ok "a window job and a build of the same repository ran together" || bad "window and build did not overlap"
after w2 w1 && ok "the second window job waited for the first" || bad "two window jobs ran together"
first=$(t w1.end); [ "$(t b1.end)" -lt "$first" ] && first=$(t b1.end)
ran b2 && [ "$(t b2.start)" -ge "$first" ] && ok "a third job waited for a place" || bad "three jobs ran at once"
grep -q "waiting .* for the window lane. Running now: w1 test/r1 run w1 \[window" "$T/w2.log" && ok "log says what w2 waited for and who was running" || bad "log does not explain the wait: $(tr '\n' ' ' <"$T/w2.log")"
clean

echo "3. a waiting window job is not shut out by builds that keep coming"
worker a 5 build r1; worker b 9 build r2; sleep 1; worker x 3 window r1; sleep 1; worker c 1 build r1; wait
after x a && [ "$(t x.start)" -lt "$(t b.end)" ] && ok "window x took the first free place" || bad "x did not start when a place came free"
ran c && [ "$(t c.start)" -ge "$(t x.start)" ] && ok "build c, queued later, did not jump ahead of x" || bad "c took the place x was waiting for"
clean

echo "4. repositories take turns within a lane"
worker w0 4 window r1; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w2 w0 && after w1 w2 && ok "r2 went before r1's second job: r1 had just been served" || bad "r1 ran twice in a row while r2 waited (w1 $(t w1.start), w2 $(t w2.start))"
grep -q "another repository's turn" "$T/w1.log" && ok "log says it is another repository's turn" || bad "w1's log does not say whose turn it was"
clean

echo "5. a place whose job died is cleared and the next job runs within a minute"
worker dead 300 window r1; sleep 2
pkill -KILL -f "$T/Runner.Worker dead" # the worker dies; release.sh never runs
s=$(date +%s); worker next 1 window r2; wait
took=$(($(t next.start) - s))
ran next && [ "$took" -lt 60 ] && ok "next job started after ${took}s" || bad "next job did not start within 60s"
grep -q "gone without giving its place back" "$T/next.log" && ok "log says the leftover was cleared" || bad "no log line about the leftover"
clean

echo "6. a job cancelled while waiting leaves at once and takes nothing"
worker a 8 window r1; sleep 1; worker w 1 window r2; sleep 2
g=$(pgrep -f "$T/guard-r2-window.sh" | tail -1); s=$(date +%s); kill -TERM "$g"
for i in 1 2 3 4 5 6 7 8 9 10; do [ -e "$T/w.end" ] && break; sleep 0.5; done
[ "$(cat "$T/w.end" 2>/dev/null)" = refused ] && [ $(($(date +%s) - s)) -le 5 ] && ok "waiting guard left within 5s" || bad "waiting guard did not leave"
[ "$(ls "$T/state" | grep -c '^want')" = 0 ] && ok "its queue marker is gone" || bad "queue marker left behind: $(ls "$T/state" | tr '\n' ' ')"
clean

echo "7. places left by the guards before this one are honoured"
mkdir "$T/lock"; echo "old run" >"$T/lock/owner"; echo 999999 >"$T/lock/pid"
s=$(date +%s); worker n 1 build r1; wait
ran n && [ $(($(t n.start) - s)) -lt 10 ] && ok "the first guard's lock with a dead pid is cleared" || bad "old lock with a dead pid blocked the job"
clean
mkdir "$T/lock"; echo "older run" >"$T/lock/owner" # no pid file: what the first guard wrote
worker p 1 build r1; sleep 5
[ ! -e "$T/p.end" ] && grep -q "the whole Mac.*older run" "$T/p.log" && ok "a job waits for a lock with no pid instead of failing" || bad "job did not wait: $(cat "$T/p.end" "$T/p.log" 2>/dev/null | tr '\n' ' ')"
rm -rf "$T/lock"; wait
ran p && ok "and runs once that lock is released" || bad "job never ran after the lock was released"
clean
mkdir -p "$T/state/hold.u1"; echo exclusive >"$T/state/hold.u1/mode"; echo "job from before" >"$T/state/hold.u1/owner"
worker q 1 build r1; sleep 4
[ ! -e "$T/q.start" ] && ok "a build waits for an 'exclusive' place of the second guard" || bad "build ran beside an exclusive place"
rm -rf "$T/state/hold.u1"; wait; ran q && ok "and runs when it is given back" || bad "never ran"
clean

echo "8. maple at the keyboard: a quiet Mac still runs two; a third of the cores busy is one at a time, lanes in turn"
echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 2 build r1; wait
overlap a b && ok "a build ran beside a window job while maple was typing on a quiet Mac" || bad "maple typing alone held the build job back"
clean
echo 10 >"$T/fake/idle"; echo 3 >"$T/fake/load"
worker a 4 build r1; sleep 1; worker b 3 build r2; sleep 1; worker x 3 window r1; wait
after b a || after x a && ok "nothing ran beside a" || bad "a second job ran while maple was using the Mac"
! overlap b x && ok "b and x did not overlap either" || bad "b and x overlapped"
after x a && [ "$(t x.start)" -le "$(t b.start)" ] && ok "after a build, the window job went next" || bad "the build lane went twice in a row (b $(t b.start), x $(t x.start))"
grep -q "load 3 on 8 cores, maple is using the Mac" "$T/b.log" && ok "log gives the reason" || bad "log does not say why: $(tr '\n' ' ' <"$T/b.log")"
clean

echo "9. a busy or hot Mac: nothing is added on top; with nothing of ours running, wait, then go"
touch "$T/fake/hot"
worker a 5 build r1; sleep 8; worker b 1 build r2; sleep 2
ran a && ok "with nothing running, the job started after the wait ($(($(t a.start) - $(stat -c %Y "$T/a.log" 2>/dev/null || stat -f %B "$T/a.log")))s)" || bad "job never started on a hot Mac"
grep -q "throttling for heat.*waiting up to" "$T/a.log" && grep -q "starting anyway" "$T/a.log" && ok "log shows the wait and the decision" || bad "log: $(tr '\n' ' ' <"$T/a.log")"
[ ! -e "$T/b.start" ] && ok "a second job was not added to a hot Mac" || bad "second job started beside the first on a hot Mac"
rm -f "$T/fake/hot"; wait
overlap a b || ran b && ok "and ran once the Mac had cooled" || bad "b never ran"
clean
echo 7 >"$T/fake/load"
worker c 1 build r1; sleep 3
[ ! -e "$T/c.start" ] && grep -q "the Mac is busy (load 7 on 8 cores)" "$T/c.log" && ok "load 7 of 8 counts as busy" || bad "busy Mac not noticed: $(tr '\n' ' ' <"$T/c.log")"
echo 2 >"$T/fake/load"; wait; ran c && ok "and the job runs when the load drops" || bad "c never ran"
clean

echo "10. mac-ci-turn: one place, ahead of waiting jobs; --alone takes the whole Mac"
turn() { bash "$T/mac-ci-turn" "$@" >"$T/turn.log" 2>&1 & }
worker w 5 window r1; worker b 9 build r2; sleep 1
turn sh -c "date +%s >$T/l.start; sleep 3; date +%s >$T/l.end"
sleep 1; worker z 1 window r2; wait
after l w && [ "$(t l.start)" -lt "$(t b.end)" ] && ok "local run waited for the window job and ran beside the build" || bad "local run: start $(t l.start), w end $(t w.end), b end $(t b.end)"
after z l && ok "window job z, queued later, waited for the local run" || bad "z ran beside or before the local run"
grep -q "local run (mac-ci-turn) ahead\|Running now:.*mac-ci-turn" "$T/z.log" && ok "log names the local run" || bad "z's log does not name the local run: $(tr '\n' ' ' <"$T/z.log")"
[ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "nothing of the local run is left" || bad "local run left a marker: $(ls "$T/state")"
clean
worker b 5 build r1; sleep 1
turn --alone sh -c "date +%s >$T/l.start; sleep 3; date +%s >$T/l.end"
sleep 1; worker c 1 build r2; wait
after l b && ok "--alone waited for the build to finish" || bad "--alone ran beside a build"
after c l && ok "and a build queued later waited for it" || bad "a build ran beside or before the --alone run"
clean
worker a 6 window r1; sleep 1
bash "$T/mac-ci-turn" --wait 2 true >"$T/turn.log" 2>&1; rc=$?
[ "$rc" = 75 ] && [ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "--wait gives up with 75 and leaves nothing" || bad "--wait: exit $rc, state $(ls "$T/state" | tr '\n' ' ')"
wait; clean
turn sleep 300; sleep 2
pkill -KILL -f "$T/mac-ci-turn sleep 300"; pkill -f "sleep 300"
s=$(date +%s); worker next 1 window r1; wait
ran next && [ $(($(t next.start) - s)) -lt 30 ] && ok "a killed local run does not hold up the next job" || bad "killed local run blocked the next job"
clean
bash "$T/mac-ci-turn" sh -c 'exit 7' >/dev/null 2>&1; [ $? = 7 ] && ok "passes the command's exit status on" || bad "exit status lost"
clean

echo "11. odds and ends"
rm -f "$T/slots"; worker q 1 build r1; wait
ran q && ok "ran with no slots file (default 2)" || bad "failed with no slots file"
echo 2 >"$T/slots"; clean

echo "12. maple's limits: cores, busy, busy-typing"
echo all >"$T/cores"; worker a 1 build r1; wait
grep -q "^CARGO_BUILD_JOBS=8$" "$T/a.env" && ok "cores=all: the job gets every core" || bad "cores=all: $(tr '\n' ' ' <"$T/a.env")"
echo 3 >"$T/cores"; worker b 1 build r1; wait
grep -q "^CARGO_BUILD_JOBS=3$" "$T/b.env" && ok "cores=3" || bad "cores=3: $(tr '\n' ' ' <"$T/b.env")"
rm -f "$T/cores"; clean
echo off >"$T/busy"; echo off >"$T/busy-typing"; echo 30 >"$T/fake/load"; echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 2 build r1; wait
overlap a b && ok "busy=off typing=off: two jobs at load 30 with maple typing" || bad "limits off, yet a job waited: $(tr '\n' ' ' <"$T/b.log")"
clean
echo 3 >"$T/slots"; echo 30 >"$T/fake/load"; echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 4 build r1; sleep 1; worker c 2 build r2; wait
overlap a b && overlap b c && overlap a c && ok "slots=3 with the load checks off: three at once" || bad "three did not run together"
touch "$T/fake/hot"; worker d 3 build r1; sleep 8; worker e 1 build r2; sleep 1
[ ! -e "$T/e.start" ] && ok "heat still holds a second job back with busy=off" || bad "second job started on a hot Mac"
rm -f "$T/fake/hot"; wait
rm -f "$T/busy" "$T/busy-typing"; echo 2 >"$T/slots"; clean
worker a 5 window r1; sleep 1; worker h 1 window r1 mac-health; sleep 3
ran h && [ "$(t h.end)" != refused ] && [ "$(t h.end)" -lt "$(($(t a.start) + 5))" ] && ok "the health probe takes no place and does not wait" || bad "probe waited or failed: $(cat "$T/h.log" 2>/dev/null | tr '\n' ' ')"
wait; clean
GITHUB_REPOSITORY=someone/else GITHUB_EVENT_NAME=push /bin/bash --noprofile --norc -e -o pipefail "$T/guard-r1-build.sh" >"$T/deny.log" 2>&1
[ $? != 0 ] && grep -q "only runs test/r1's own jobs" "$T/deny.log" && ok "another repository's job is refused" || bad "foreign job was not refused"

# A renamed or transferred repository keeps its number: the guard goes by it.
place -e "s|__REPO__|old/r1|" -e "s|__REPO_ID__|42|" -e "s|__LANE__|build|" "$HERE/guard.sh" >"$T/guard-id.sh"
id_guard() { /bin/bash --noprofile --norc -e -o pipefail "$T/guard-id.sh" >"$T/id.log" 2>&1; }
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=push GITHUB_JOB=mac-health id_guard &&
  ok "a job of the same repository under its new name is allowed" || bad "renamed repository refused: $(tr '\n' ' ' <"$T/id.log")"
GITHUB_REPOSITORY=old/r1 GITHUB_REPOSITORY_ID=43 GITHUB_EVENT_NAME=push GITHUB_JOB=mac-health id_guard
[ $? != 0 ] && ok "another repository under the old name is refused" || bad "a different repository number was allowed"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=merge_group GITHUB_JOB=mac-health id_guard &&
  ok "the merge queue's runs are allowed" || bad "merge_group refused: $(tr '\n' ' ' <"$T/id.log")"
echo '{"pull_request":{"head":{"repo":{"full_name":"new/r1","id":42}}}}' >"$T/pr-own.json"
echo '{"pull_request":{"head":{"repo":{"full_name":"fork/r1","id":77}}}}' >"$T/pr-fork.json"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH=$T/pr-own.json GITHUB_JOB=mac-health id_guard &&
  ok "a pull request from a branch of the renamed repository is allowed" || bad "own pull request refused: $(tr '\n' ' ' <"$T/id.log")"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH=$T/pr-fork.json GITHUB_JOB=mac-health id_guard
[ $? != 0 ] && grep -q "pull request from 'fork/r1'" "$T/id.log" && ok "a pull request from a fork is refused" || bad "fork pull request was not refused"

echo "13. repositories in \`first\` go ahead of the others; nothing running is stopped"
echo r2 >"$T/first"
worker w0 4 window r2; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w1 w0 && after w2 w0 && after w1 w2 && ok "r2's job went before r1's, though r2 had just been served" || bad "r1 went first (w1 $(t w1.start), w2 $(t w2.start))"
clean
echo 1 >"$T/slots"
worker a 4 build r1; sleep 1; worker x 2 window r1; sleep 1; worker y 2 build r2; wait
after x y && after y a && ok "with one place, r2's build went before r1's window job queued earlier" || bad "r1's window job took the place (x $(t x.start), y $(t y.start))"
grep -q "of a repository that goes first" "$T/x.log" && ok "log says it waits for a repository that goes first" || bad "x's log does not say why: $(tr '\n' ' ' <"$T/x.log")"
clean
echo none >"$T/first"
worker w0 4 window r2; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w2 w1 && ok "first=none: plain turns again" || bad "first=none still put r2 first"
rm -f "$T/first"; echo 2 >"$T/slots"; clean

[ "$fail" = 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
exit "$fail"
