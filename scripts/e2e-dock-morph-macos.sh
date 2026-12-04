#!/usr/bin/env bash
# Real-app check of the 「停靠」 move (PR #86) on macOS, the counterpart of
# scripts/e2e-dock-morph.mjs.
#
#   scripts/e2e-dock-morph-macos.sh <lantern-binary> <book.epub> <out-dir>
#
# <lantern-binary> is a CI-only debug build that carries
# scripts/e2e-dock-morph-driver.js set to run by itself
# (scripts/e2e-dock-morph-inject.mjs): WKWebView has no DevTools port, so the
# steps run inside the page and report through the app log. This script
# seeds the library (`e2e_dock_morph_phase`), starts the stand-in AI service
# (scripts/e2e-fake-ai.mjs), launches the app under a throwaway HOME and
# follows the log:
#   STEP <name>   a screenshot of the screen, <out-dir>/macos-dock-<name>.png
#   REC <name>    a 7 s screen recording of the move, macos-dock-<name>.mov
#   RESULT i/n    a piece of the report, joined into macos-report.json
#   DONE PASS|FAIL
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
EPUB=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
mkdir -p "$3"
OUT=$(cd "$3" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IDENTIFIER=com.klaragraff.lantern-dev
AI_PORT=4891
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-dock.XXXXXX")
HOME_DIR="$WORK/home"
LOG="$HOME_DIR/Library/Logs/$IDENTIFIER/lantern.log"
mkdir -p "$HOME_DIR"

node "$ROOT/scripts/e2e-fake-ai.mjs" "$AI_PORT" "$OUT/fake-ai-requests.log" >"$WORK/fake-ai.out" 2>&1 &
AI_PID=$!
APP_PID=
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  kill "$AI_PID" 2>/dev/null || true
}
trap cleanup EXIT
sleep 1

(cd "$ROOT/src-tauri" && LANTERN_E2E_DIR="$HOME_DIR/Library/Application Support/$IDENTIFIER" \
  LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" LANTERN_E2E_AI_URL="http://127.0.0.1:$AI_PORT" \
  cargo test --lib -- --ignored --exact --nocapture \
    commands::ai::learning_card::tests::e2e_dock_morph_phase)

# In the Mac CI account (a background login session) the web content process
# sometimes dies as the app starts and the window stays white. The app says
# so on its first line of output; start it again when it does.
for attempt in 1 2 3; do
  HOME="$HOME_DIR" "$APP_BIN" >"$WORK/app.out" 2>&1 &
  APP_PID=$!
  for _ in $(seq 1 120); do
    [ -f "$LOG" ] && grep -q "lantern start" "$LOG" && break
    kill -0 "$APP_PID" 2>/dev/null || { cat "$WORK/app.out"; echo "e2e: the app exited"; exit 1; }
    sleep 1
  done
  sleep 2
  grep -q "web content process terminated" "$WORK/app.out" || break
  echo "e2e: the web content process died at launch (attempt $attempt of 3)"
  [ "$attempt" = 3 ] && break
  kill "$APP_PID" 2>/dev/null || true
  wait "$APP_PID" 2>/dev/null || true
  rm -f "$LOG" # so the wait above sees the new start line
done
sleep 3
osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $APP_PID) to true" ||
  echo "e2e: could not bring the app forward"

RESULT="$WORK/result.txt"
: >"$RESULT"
SEEN=0
STATUS=
DEADLINE=$((SECONDS + 420))
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  kill -0 "$APP_PID" 2>/dev/null || { STATUS=EXITED; break; }
  if [ -f "$LOG" ]; then
    TOTAL=$(wc -l <"$LOG" | tr -d ' ')
    if [ "$TOTAL" -gt "$SEEN" ]; then
      while IFS= read -r line; do
        message=${line#*webview fallback \[e2e-dock\]: }
        case "$message" in
          "STEP "*)
            name=${message#STEP }
            screencapture -x "$OUT/macos-dock-$name.png" && echo "e2e: screenshot $name" ;;
          "REC "*)
            name=${message#REC }
            (screencapture -x -v -V 7 "$OUT/macos-dock-$name.mov" >/dev/null 2>&1 || echo "e2e: no recording for $name") &
            echo "e2e: recording $name" ;;
          "RESULT "*)
            printf '%s' "${message#RESULT * }" >>"$RESULT" ;;
          "DONE "*)
            STATUS=${message#DONE } ;;
          "START") echo "e2e: driver started" ;;
        esac
      done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-dock\]" || true)
      SEEN=$TOTAL
    fi
  fi
  sleep 0.2
done
sleep 5

python3 -c 'import json,sys; json.dump(json.loads(open(sys.argv[1]).read() or "{}"), open(sys.argv[2], "w"), indent=2)' \
  "$RESULT" "$OUT/macos-report.json" || cp "$RESULT" "$OUT/macos-report.txt"
python3 - "$OUT/macos-report.json" <<'EOF' || true
import json, sys
report = json.load(open(sys.argv[1]))
for run in report.get("runs", []):
    print("e2e:", run["name"], json.dumps(run["checks"]))
print("e2e: failures", report.get("failures"))
EOF
cp "$WORK/app.out" "$OUT/macos-app-output.txt" 2>/dev/null || true
[ -f "$LOG" ] && tail -n 80 "$LOG" >"$OUT/macos-lantern-log.txt"
echo "e2e: driver says $STATUS"
[ "$STATUS" = PASS ] || exit 1
echo "e2e: PASS"
