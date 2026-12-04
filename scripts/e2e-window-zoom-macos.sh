#!/usr/bin/env bash
# Real-window check that the top row and the traffic lights follow the window
# zoom on macOS (e2e-window-zoom.yml).
#
#   scripts/e2e-window-zoom-macos.sh <lantern-binary> <out-dir>
#
# <lantern-binary> is a CI-only debug build carrying
# scripts/e2e-window-zoom-driver.js set to run by itself
# (scripts/e2e-window-zoom-inject.mjs). The driver measures; this script only
# launches the app under a throwaway HOME with window actions enabled
# (LANTERN_E2E_WINDOW=1), follows the app log and photographs each step:
#   STEP <name>    screenshot, <out-dir>/zoom-<name>.png (for a person; the
#                  verdict comes from the numbers)
#   RESULT <json>  one line of <out-dir>/zoom-report.jsonl
#   DONE PASS|FAIL
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
IDENTIFIER=com.klaragraff.lantern-dev
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-zoom.XXXXXX")
HOME_DIR="$WORK/home"
LOG="$HOME_DIR/Library/Logs/$IDENTIFIER/lantern.log"
mkdir -p "$HOME_DIR"
APP_PID=
cleanup() { [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true; }
trap cleanup EXIT

sw_vers >"$OUT/os.txt"
HOME="$HOME_DIR" LANTERN_E2E_WINDOW=1 "$APP_BIN" >"$WORK/app.out" 2>&1 &
APP_PID=$!
# No display or idle sleep while the app runs.
caffeinate -di -w "$APP_PID" &
for _ in $(seq 1 120); do
  [ -f "$LOG" ] && grep -q "lantern start" "$LOG" && break
  kill -0 "$APP_PID" 2>/dev/null || { cat "$WORK/app.out"; echo "e2e: the app exited"; exit 1; }
  sleep 1
done

REPORT="$OUT/zoom-report.jsonl"
: >"$REPORT"
SEEN=0
STATUS=
DEADLINE=$((SECONDS + 300))
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  kill -0 "$APP_PID" 2>/dev/null || { STATUS=EXITED; break; }
  if [ -f "$LOG" ]; then
    TOTAL=$(wc -l <"$LOG" | tr -d ' ')
    if [ "$TOTAL" -gt "$SEEN" ]; then
      while IFS= read -r line; do
        message=${line#*webview fallback \[e2e-zoom\]: }
        case "$message" in
          "STEP "*)
            name=${message#STEP }
            screencapture -x "$OUT/zoom-$name.png" 2>/dev/null || echo "e2e: no screenshot for $name" ;;
          "RESULT "*)
            printf '%s\n' "${message#RESULT }" >>"$REPORT" ;;
          "DONE "*)
            STATUS=${message#DONE } ;;
          "START") echo "e2e: driver started" ;;
        esac
      done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-zoom\]" || true)
      SEEN=$TOTAL
    fi
  fi
  sleep 0.2
done

python3 - "$REPORT" <<'PY' || true
import json, sys
for raw in open(sys.argv[1]):
    try:
        row = json.loads(raw)
    except ValueError:
        continue
    if "name" in row:
        mark = "ok  " if row.get("pass") else "FAIL"
        print(f"e2e: {mark} {row['name']:<32} lights {row.get('lightsMiddles')} worst {row.get('lightsWorstOff')} row {row.get('rowMiddle')} "
              f"left {row.get('closeLeft')} {json.dumps(row.get('checks'))}")
    else:
        print("e2e:", json.dumps(row))
PY
cp "$WORK/app.out" "$OUT/app-output.txt" 2>/dev/null || true
[ -f "$LOG" ] && grep -E "traffic lights|e2e-zoom" "$LOG" | tail -n 200 >"$OUT/lantern-log.txt" || true
echo "e2e: driver says $STATUS"
[ "$STATUS" = PASS ] || exit 1
echo "e2e: PASS"
