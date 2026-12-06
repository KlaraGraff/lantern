#!/usr/bin/env bash
# iOS Simulator smoke check of a CI-only debug build that carries
# scripts/e2e-ios-smoke-driver.js (scripts/e2e-ios-smoke-inject.mjs).
#
#   scripts/e2e-ios-smoke.sh <Lantern.app> <book.epub> <out-dir>
#
# Boots an iPhone Simulator, installs the app, seeds its library with the book
# (the same `e2e_dock_morph_phase` seeding the desktop checks use, pointed at
# the app's own data container), launches it and follows its log:
#   STEP <name>   a Simulator screenshot, <out-dir>/ios-<name>.png
#   RESULT i/n    a piece of the report, joined into ios-report.json
#   DONE PASS|FAIL
# The app crashing, or no DONE within the deadline, fails the check. With
# LANTERN_EXPECT_TIME_ZONE set (e2e-ios-sim.yml), so does the app's log
# naming any other time zone than that one (src/time.rs logs it at start),
# or, with LANTERN_EXPECT_TIME_ZONE_SOURCE, finding it any other way.
set -euo pipefail

pick_device() {
  xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
best = None
for runtime, items in devices.items():
    if "iOS" not in runtime:
        continue
    version = tuple(int(x) for x in runtime.rsplit("iOS-", 1)[-1].split("-") if x.isdigit())
    for d in items:
        if d["name"].startswith("iPhone") and "SE" not in d["name"]:
            key = (version, "Pro" in d["name"] and "Max" not in d["name"], d["name"])
            if best is None or key > best[0]:
                best = (key, d["udid"], d["name"], runtime)
print(best[1], best[2], best[3], sep="|")'
}

APP=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
EPUB=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
mkdir -p "$3"
OUT=$(cd "$3" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")
DATA_ID=com.klaragraff.lantern-dev   # bundle_identifier_for_build() in a debug build
AI_PORT=4891

# The newest iPhone the runner's Xcode ships a runtime for.
DEVICE=$(pick_device)
UDID=${DEVICE%%|*}
echo "e2e: simulator $DEVICE"
echo "$DEVICE" >"$OUT/ios-device.txt"
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b

node "$ROOT/scripts/e2e-fake-ai.mjs" "$AI_PORT" "$OUT/fake-ai-requests.log" >"$OUT/fake-ai.out" 2>&1 &
AI_PID=$!
trap 'kill "$AI_PID" 2>/dev/null || true; xcrun simctl terminate "$UDID" "$BUNDLE_ID" 2>/dev/null || true' EXIT

xcrun simctl install "$UDID" "$APP"
CONTAINER=$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data)
DATA_DIR="$CONTAINER/Library/Application Support/$DATA_ID"
LOG="$CONTAINER/Library/Logs/$DATA_ID/lantern.log"
echo "e2e: data container $CONTAINER"

(cd "$ROOT/src-tauri" && LANTERN_E2E_DIR="$DATA_DIR" LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" \
  LANTERN_E2E_AI_URL="http://127.0.0.1:$AI_PORT" \
  cargo test --lib -- --ignored --exact --nocapture commands::ai::learning_card::tests::e2e_dock_morph_phase)

START=$(date +%s)
LAUNCH=$(xcrun simctl launch "$UDID" "$BUNDLE_ID")
APP_PID=${LAUNCH##*: }
echo "e2e: launched pid $APP_PID"

crashed() {
  # A Simulator app is a host process: gone before DONE means it died.
  ! kill -0 "$APP_PID" 2>/dev/null
}

RESULT="$OUT/ios-result.txt"
: >"$RESULT"
SEEN=0
STATUS=
DEADLINE=$((SECONDS + 480))
for _ in $(seq 1 120); do [ -f "$LOG" ] && break; sleep 1; done
while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  if crashed; then sleep 2; crashed && { STATUS=CRASHED; break; }; fi
  if [ -f "$LOG" ]; then
    TOTAL=$(wc -l <"$LOG" | tr -d ' ')
    # The app rotates its log at 10 MB: a shorter file is a new one, read from its top.
    [ "$TOTAL" -lt "$SEEN" ] && SEEN=0
    if [ "$TOTAL" -gt "$SEEN" ]; then
      while IFS= read -r line; do
        message=${line#*webview fallback \[e2e-ios\]: }
        case "$message" in
          "STEP "*)
            name=${message#STEP }
            xcrun simctl io "$UDID" screenshot "$OUT/ios-$name.png" >/dev/null 2>&1 && echo "e2e: screenshot $name" ;;
          "RESULT "*)
            printf '%s' "${message#RESULT * }" >>"$RESULT" ;;
          "DONE "*)
            STATUS=${message#DONE } ;;
          "START") echo "e2e: driver started after $(( $(date +%s) - START ))s" ;;
        esac
      done < <(sed -n "$((SEEN + 1)),${TOTAL}p" "$LOG" | grep "webview fallback \[e2e-ios\]" || true)
      SEEN=$TOTAL
    fi
  fi
  sleep 0.3
done
[ "$STATUS" = PASS ] || [ "$STATUS" = FAIL ] || xcrun simctl io "$UDID" screenshot "$OUT/ios-end-$STATUS.png" >/dev/null 2>&1 || true

python3 -c 'import json,sys; json.dump(json.loads(open(sys.argv[1]).read() or "{}"), open(sys.argv[2], "w"), indent=2, ensure_ascii=False)' \
  "$RESULT" "$OUT/ios-report.json" || true
python3 - "$OUT/ios-report.json" <<'EOF' || true
import json, sys
report = json.load(open(sys.argv[1]))
for name, check in report.get("checks", {}).items():
    print("e2e:", "PASS" if check["ok"] else "FAIL", name, "" if check["ok"] else json.dumps(check.get("detail"), ensure_ascii=False)[:400])
print("e2e: failures", report.get("failures"))
EOF
[ -f "$LOG" ] && awk '/lantern start/{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' "$LOG" | tail -n 200 >"$OUT/ios-lantern-log.txt"
# Crash reports for the app, if any.
find ~/Library/Logs/DiagnosticReports -newermt "@$START" -iname '*lantern*' -exec cp {} "$OUT/" \; 2>/dev/null || true
# Memory footprint at the end, as a first number for Q-002 (real devices differ).
# A Simulator app is a host process, so the host's footprint can measure it.
footprint "$APP_PID" >"$OUT/ios-footprint.txt" 2>&1 || true
echo "e2e: driver says $STATUS"
# The time zone the app found as it started, from the Mac's (the Simulator's).
# jiff alone would quietly take UTC where it finds none.
ZONE_OK=1
if [ -n "${LANTERN_EXPECT_TIME_ZONE:-}" ]; then
  ZONE=$(grep -oE 'time zone: [^(]*\([^)]*\)' "$LOG" 2>/dev/null | grep -v 'time zone: now ' | tail -1 || true)
  echo "e2e: app's ${ZONE:-log has no time zone line}" | tee "$OUT/ios-time-zone.txt"
  case "$ZONE" in
    "time zone: $LANTERN_EXPECT_TIME_ZONE (${LANTERN_EXPECT_TIME_ZONE_SOURCE:-}"*) ;;
    *) echo "e2e: FAIL time zone, expected $LANTERN_EXPECT_TIME_ZONE (${LANTERN_EXPECT_TIME_ZONE_SOURCE:-any way})"; ZONE_OK= ;;
  esac
fi
[ "$STATUS" = PASS ] && [ -n "$ZONE_OK" ] || exit 1
echo "e2e: PASS"
