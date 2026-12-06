#!/usr/bin/env bash
# Real-window check of opening books from Finder on macOS, the counterpart of
# scripts/e2e-open-with.mjs (e2e-open-with.yml, job macos). 打开方式 and a
# drop on the Dock icon send Lantern an open event (`RunEvent::Opened`);
# `open -a` sends the same one, starting Lantern first when it is closed.
#
#   scripts/e2e-open-with-macos.sh <Lantern.app> <book.epub> <other.epub> <out-dir>
#
# <Lantern.app> is a CI-only debug bundle carrying
# scripts/e2e-open-with-driver.js (scripts/e2e-open-with-inject.mjs), which
# runs the steps in the page and reports through the app log. This script makes
# the library with one launch, switches off onboarding and the open card and
# turns the driver on, opens <book.epub> with Lantern closed, then follows the
# log:
#   OPEN same     opens a copy of <book.epub> under another name
#   OPEN other    opens <other.epub>
#   STEP <name>   a screenshot, <out-dir>/open-with-<name>.png
#   RESULT <json> one line of <out-dir>/open-with-report.jsonl
#   DONE PASS|FAIL
# `open` starts the app as Finder does, with the user's own environment, so
# this uses the runner's home folder and empties the debug build's folders in
# it first: a GitHub Mac is thrown away after the job.
set -euo pipefail

APP=$(cd "$1" && pwd)
BOOK=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
OTHER=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
mkdir -p "$4"
OUT=$(cd "$4" && pwd)
IDENTIFIER=com.klaragraff.lantern-dev
DATA="$HOME/Library/Application Support/$IDENTIFIER"
LOGS="$HOME/Library/Logs/$IDENTIFIER"
LOG="$LOGS/lantern.log"
BIN="$APP/Contents/MacOS/$(defaults read "$APP/Contents/Info" CFBundleExecutable)"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-open-with.XXXXXX")
SAME="$WORK/another folder/the same book, another name.epub"
mkdir -p "$(dirname "$SAME")"
cp "$BOOK" "$SAME"
cleanup() { pkill -x "$(basename "$BIN")" 2>/dev/null || true; }
trap cleanup EXIT

say() { echo "e2e: $*"; }
running() { pgrep -x "$(basename "$BIN")" >/dev/null; }

cleanup
sleep 1
rm -rf "$DATA" "$LOGS"
sw_vers >"$OUT/os.txt"

# 1. The library, made by one launch without a book.
"$BIN" >"$WORK/first-launch.out" 2>&1 &
FIRST=$!
for _ in $(seq 1 120); do
  [ -f "$LOG" ] && grep -q "lantern start" "$LOG" && [ -f "$DATA/lantern.db" ] && break
  kill -0 "$FIRST" 2>/dev/null || { cat "$WORK/first-launch.out"; say "the first launch exited"; exit 1; }
  sleep 1
done
sleep 5
kill "$FIRST" 2>/dev/null || true
wait "$FIRST" 2>/dev/null || true
for _ in $(seq 1 20); do running || break; sleep 0.5; done
sqlite3 "$DATA/lantern.db" "INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by_device) VALUES
  ('onboarding_state', 'done', 0, ''), ('book_open_card_enabled', 'false', 0, ''), ('e2e_open_with', 'run', 0, '')"
say "library made; onboarding and the open card off, the driver on"

# 2. Lantern closed: open a book with it, as 打开方式 does.
SEEN=$(wc -l <"$LOG" | tr -d ' ')
open -a "$APP" "$BOOK"
OPENED_AT=$SECONDS
# No display or idle sleep while the app runs.
caffeinate -di -t 600 &

REPORT="$OUT/open-with-report.jsonl"
: >"$REPORT"
STATUS=
DEADLINE=$((SECONDS + 420))
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  if [ $((SECONDS - OPENED_AT)) -gt 30 ] && ! running; then STATUS=EXITED; break; fi
  TOTAL=$(wc -l <"$LOG" | tr -d ' ')
  if [ "$TOTAL" -gt "$SEEN" ]; then
    while IFS= read -r line; do
      message=${line#*webview fallback \[e2e-open-with\]: }
      case "$message" in
        "OPEN same")
          say "opening the same book under another name"
          open -a "$APP" "$SAME" ;;
        "OPEN other")
          say "opening another book"
          open -a "$APP" "$OTHER" ;;
        "STEP "*)
          name=${message#STEP }
          screencapture -x "$OUT/open-with-$name.png" 2>/dev/null || say "no screenshot for $name" ;;
        "RESULT "*)
          printf '%s\n' "${message#RESULT }" >>"$REPORT" ;;
        "DONE "*)
          STATUS=${message#DONE } ;;
        "START") say "driver started" ;;
      esac
    done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-open-with\]" || true)
    SEEN=$TOTAL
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
    print(f"e2e: {'ok  ' if row.get('pass') else 'FAIL'} {row.get('name')} {json.dumps(row.get('detail'), ensure_ascii=False)}")
PY
grep -E "open with|import_book|book-open|panicked|\[ERROR\]" "$LOG" | tail -40 >"$OUT/lantern-log.txt" || true
cat "$OUT/lantern-log.txt"
ERRORS=$(grep -E "panicked|\[ERROR\]" "$LOG" | grep -v tauri_plugin_updater || true)
if [ -n "$ERRORS" ]; then
  say "errors in the app log:"
  echo "$ERRORS"
  STATUS=FAIL
fi
say "result: $STATUS"
[ "$STATUS" = PASS ]
