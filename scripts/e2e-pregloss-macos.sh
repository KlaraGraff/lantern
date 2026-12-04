#!/usr/bin/env bash
# Real-app check of English-book pregloss on macOS, the counterpart of
# scripts/e2e-pregloss.mjs.
#
#   scripts/e2e-pregloss-macos.sh <lantern-binary> <book.epub> <book.txt> <out-dir>
#
# <lantern-binary> is a CI-only debug build that carries
# scripts/e2e-pregloss-driver.js set to run by itself
# (scripts/e2e-pregloss-inject.mjs): WKWebView has no DevTools port, so the
# steps run inside the page and report through the app log. This script
# seeds the library (`e2e_pregloss_phase`), starts the stand-in AI service
# (scripts/e2e-fake-ai.mjs), launches the app under a throwaway HOME and
# follows the log:
#   STEP <name>   a screenshot of the screen, <out-dir>/macos-<name>.png
#   RESULT i/n    a piece of the report, joined into macos-report.json
#   DONE
# The driver reloads the page once, into the English interface, carrying its
# report across (RELOAD, then ENGLISH). Every part must pass, as in
# e2e-pregloss.mjs.
#
# Real-model run: with LANTERN_E2E_ANTHROPIC_API_KEY set, the answers come
# from the real model through scripts/e2e-real-ai-relay.mjs instead (see
# scripts/e2e-ai-mode.sh for how the key is kept out of the app, the files
# and the pictures), the library is seeded by the `…_real_phase` twin, the
# driver checks only the structure of what the model gave, and the throwaway
# HOME is deleted at the end.
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
EPUB=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
TEXT=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
mkdir -p "$4"
OUT=$(cd "$4" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=e2e-ai-mode.sh
. "$ROOT/scripts/e2e-ai-mode.sh"
e2e_ai_mode
IDENTIFIER=com.klaragraff.lantern-dev
AI_PORT=4891
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-pregloss.XXXXXX")
HOME_DIR="$WORK/home"
LOG="$HOME_DIR/Library/Logs/$IDENTIFIER/lantern.log"
mkdir -p "$HOME_DIR"

e2e_ai_start "$ROOT" "$AI_PORT" "$OUT" "$WORK"
APP_PID=
cleanup() {
  local status=$?
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  kill "$AI_PID" 2>/dev/null || true
  if [ "$E2E_REAL" = 1 ]; then
    sleep 2
    e2e_ai_finish "$OUT" "$WORK" || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
sleep 1

(cd "$ROOT/src-tauri" && LANTERN_E2E_DIR="$HOME_DIR/Library/Application Support/$IDENTIFIER" \
  LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" LANTERN_E2E_TEXT="$TEXT" \
  LANTERN_E2E_AI_URL="http://127.0.0.1:$AI_PORT" \
  cargo test --lib -- --ignored --exact --nocapture "$(e2e_ai_phase commands::pregloss::tests::e2e_pregloss_phase)")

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
DEADLINE=$((SECONDS + $(e2e_ai_deadline 720)))
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  kill -0 "$APP_PID" 2>/dev/null || { STATUS=EXITED; break; }
  if [ -f "$LOG" ]; then
    TOTAL=$(wc -l <"$LOG" | tr -d ' ')
    if [ "$TOTAL" -gt "$SEEN" ]; then
      while IFS= read -r line; do
        message=${line#*webview fallback \[e2e-pregloss\]: }
        case "$message" in
          "STEP "*)
            name=${message#STEP }
            e2e_ai_shot "$OUT/macos-$name.png" "$APP_PID" && echo "e2e: screenshot $name" ;;
          "RESULT "*)
            printf '%s' "${message#RESULT * }" >>"$RESULT" ;;
          "DONE"*) STATUS=DONE ;;
          "START"*) echo "e2e: driver started${message#START}" ;;
          "RELOAD") echo "e2e: driver reloads into English" ;;
          "ENGLISH") echo "e2e: driver back after the reload" ;;
        esac
      done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-pregloss\]" || true)
      SEEN=$TOTAL
    fi
  fi
  sleep 0.2
done
sleep 2

cp "$WORK/app.out" "$OUT/macos-app-output.txt" 2>/dev/null || true
[ -f "$LOG" ] && tail -n 120 "$LOG" >"$OUT/macos-lantern-log.txt"
echo "e2e: driver says $STATUS"
[ "$STATUS" = DONE ] || { cp "$RESULT" "$OUT/macos-report.txt"; exit 1; }
python3 - "$RESULT" "$OUT/macos-report.json" <<'EOF'
import json, sys
report = json.loads(open(sys.argv[1]).read() or "{}")
failures = report.setdefault("failures", [])
for kind in ("epub", "text", "epubSentence", "textSentence", "english"):
    result = report.get(kind) or {}
    print("e2e:", kind, result.get("status"), json.dumps(result.get("checks") or result.get("footer")), json.dumps((result.get("card") or {}).get("checks")))
    if result.get("status") != "pass" and not any(item.startswith(kind + ":") for item in failures):
        failures.append(f"{kind}: {result.get('status', 'not run')}")
json.dump(report, open(sys.argv[2], "w"), indent=2, ensure_ascii=False)
print("e2e: failures", failures)
sys.exit(1 if failures else 0)
EOF
echo "e2e: PASS"
