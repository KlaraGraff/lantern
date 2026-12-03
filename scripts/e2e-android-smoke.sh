#!/usr/bin/env bash
# Android emulator probe of a CI-only build that carries
# scripts/e2e-android-probe.js and the iOS smoke driver
# (scripts/e2e-android-inject.mjs). The build is debuggable so `run-as` can
# reach the app's private directory.
#
#   scripts/e2e-android-smoke.sh <app.apk> <seed-dir> <book.epub> <out-dir>
#
# Runs on a booted emulator. Launches once empty (cold start, first screen),
# then copies a library seeded on the host (cargo test e2e_dock_morph_phase)
# into the app, launches again and follows the app log:
#   STEP <name>        a screenshot, <out-dir>/android-<name>.png
#   RESULT i/n         a piece of the smoke driver's JSON report
#   PROBE <name> i/n   a piece of one probe result (environment, network, …)
#   ASK back|picker    the shell presses the back key / picks a file
#   DONE PASS|FAIL
# Writes android-report.json. Never fails on findings: the job's purpose is to
# record what breaks; it fails only when it could not run at all.
set -uo pipefail

APK=$1
SEED=$2
EPUB=$3
mkdir -p "$4"
OUT=$(cd "$4" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PKG=com.klaragraff.lantern
ACT=$PKG/.MainActivity
DATA=/data/data/$PKG
AI_PORT=4891

say() { echo "e2e: $*"; }
shot() { adb exec-out screencap -p >"$OUT/android-$1.png" 2>/dev/null </dev/null && say "screenshot $1"; }
app_pid() { adb shell -n pidof "$PKG" 2>/dev/null | tr -d '\r'; }
in_app() { adb shell -n run-as "$PKG" sh -c "'$1'" 2>&1 | tr -d '\r'; }

adb wait-for-device
SDK=$(adb shell -n getprop ro.build.version.sdk | tr -d '\r')
RELEASE=$(adb shell -n getprop ro.build.version.release | tr -d '\r')
WEBVIEW=$( (adb shell -n dumpsys webviewupdate; adb shell -n dumpsys package com.google.android.webview | grep -m1 versionName; adb shell -n dumpsys package com.android.webview | grep -m1 versionName) 2>/dev/null | tr -d '\r' | grep -iE "current webview|versionName" | head -3 | tr '\n' ' ')
say "device API $SDK (Android $RELEASE), WebView: $WEBVIEW"
adb shell -n cat /proc/meminfo | head -1 >"$OUT/device-mem.txt"
adb shell -n settings put global window_animation_scale 0 >/dev/null 2>&1 || true
adb shell -n settings put global transition_animation_scale 0 >/dev/null 2>&1 || true
adb shell -n settings put global animator_duration_scale 0 >/dev/null 2>&1 || true

start=$SECONDS
adb install -r -g "$APK" >"$OUT/install.txt" 2>&1 </dev/null || adb install -r "$APK" >>"$OUT/install.txt" 2>&1 </dev/null
INSTALL_S=$((SECONDS - start))
say "install took ${INSTALL_S}s: $(tail -1 "$OUT/install.txt")"

node "$ROOT/scripts/e2e-fake-ai.mjs" "$AI_PORT" "$OUT/fake-ai-requests.log" >"$OUT/fake-ai.out" 2>&1 &
AI_PID=$!
trap 'kill "$AI_PID" 2>/dev/null || true' EXIT
adb reverse tcp:$AI_PORT tcp:$AI_PORT >/dev/null 2>&1 || say "adb reverse failed (AI checks will fail)"

total_time() { grep -E '^TotalTime' | head -1 | awk '{print $2}' | tr -d '\r'; }

# 1. First launch, empty library: cold start and the first screen.
adb logcat -c
COLD_EMPTY=$(adb shell -n am start -W -n "$ACT" 2>&1 | total_time)
say "cold start (empty) TotalTime ${COLD_EMPTY}ms"
sleep 15
shot first-launch
FIRST_PID=$(app_pid)
[ -n "$FIRST_PID" ] || say "app is not running 15 s after the first launch"
in_app "ls -la $DATA $DATA/logs" >"$OUT/first-launch-files.txt"
in_app "cat $DATA/logs/lantern.log" >"$OUT/first-launch-log.txt"
adb logcat -d >"$OUT/logcat-first.txt" 2>&1
adb shell -n am force-stop "$PKG"
sleep 1

# 2. Seed the library made on the host.
in_app "rm -rf $DATA/lantern.db $DATA/lantern.db-wal $DATA/lantern.db-shm $DATA/books $DATA/covers"
(cd "$SEED" && find . -type f) | while read -r rel; do
  rel=${rel#./}
  adb exec-in "run-as $PKG sh -c \"mkdir -p '$DATA/$(dirname "$rel")' && cat > '$DATA/$rel'\"" <"$SEED/$rel" ||
    say "could not copy $rel"
done
in_app "ls -la $DATA $DATA/books" >"$OUT/seeded-files.txt"
# A file the system picker can show.
adb push "$EPUB" /sdcard/Download/picker-pride.epub >/dev/null 2>&1 </dev/null || true
adb shell -n am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/picker-pride.epub >/dev/null 2>&1 || true

# 3. Launch with the library and follow the app log.
adb logcat -c
LAUNCH_AT=$SECONDS
COLD_LIBRARY=$(adb shell -n am start -W -n "$ACT" 2>&1 | total_time)
say "cold start (library) TotalTime ${COLD_LIBRARY}ms"
APP_PID=$(app_pid)

: >"$OUT/result.txt"
: >"$OUT/probe.txt"
STATUS=
SEEN=0
ASKED_BACK=0
DEADLINE=$((SECONDS + 900))
pick_file() {
  sleep 3
  shot picker
  local xml
  for attempt in 1 2 3; do
    adb shell -n uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
    xml=$(adb shell -n cat /sdcard/ui.xml 2>/dev/null)
    echo "$xml" >"$OUT/picker-ui-$attempt.xml"
    local bounds
    bounds=$(echo "$xml" | grep -o 'text="picker-pride[^"]*"[^>]*bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' | grep -o 'bounds="[^"]*"' | head -1)
    if [ -n "$bounds" ]; then
      read -r x1 y1 x2 y2 < <(echo "$bounds" | grep -o '[0-9]\+' | tr '\n' ' ')
      adb shell -n input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2))
      say "picker: tapped picker-pride.epub"
      echo "tapped" >"$OUT/picker-action.txt"
      return
    fi
    # Not on the first screen: try the Downloads root through the drawer.
    if [ "$attempt" = 1 ]; then
      bounds=$(echo "$xml" | grep -o '[^>]*content-desc="Show roots"[^>]*' | grep -o 'bounds="[^"]*"' | head -1)
      if [ -n "$bounds" ]; then
        read -r x1 y1 x2 y2 < <(echo "$bounds" | grep -o '[0-9]\+' | tr '\n' ' ')
        adb shell -n input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2)); sleep 2
        adb shell -n uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
        xml=$(adb shell -n cat /sdcard/ui.xml 2>/dev/null)
        bounds=$(echo "$xml" | grep -o 'text="Downloads"[^>]*bounds="[^"]*"' | grep -o 'bounds="[^"]*"' | head -1)
        if [ -n "$bounds" ]; then
          read -r x1 y1 x2 y2 < <(echo "$bounds" | grep -o '[0-9]\+' | tr '\n' ' ')
          adb shell -n input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2))
        fi
      fi
    fi
    sleep 2
  done
  say "picker: file not found on screen, cancelling"
  echo "not-found" >"$OUT/picker-action.txt"
  adb shell -n input keyevent 4
}

while [ -z "$STATUS" ]; do
  if [ "$SECONDS" -gt "$DEADLINE" ]; then STATUS=TIMEOUT; break; fi
  if [ -z "$(app_pid)" ]; then
    sleep 2
    if [ -z "$(app_pid)" ]; then
      if [ "$ASKED_BACK" = 1 ]; then STATUS=EXITED_ON_BACK; else STATUS=CRASHED; fi
      break
    fi
  fi
  LOG=$(in_app "cat $DATA/logs/lantern.log" 2>/dev/null)
  TOTAL=$(printf '%s\n' "$LOG" | wc -l)
  if [ "$TOTAL" -gt "$SEEN" ]; then
    while IFS= read -r line; do
      message=${line#*webview fallback \[e2e-ios\]: }
      case "$message" in
        "STEP "*) shot "${message#STEP }" ;;
        "RESULT "*) printf '%s' "${message#RESULT * }" >>"$OUT/result.txt" ;;
        "PROBE "*) echo "${message#PROBE }" >>"$OUT/probe.txt"; say "probe ${message:6:60}" ;;
        "ASK back") ASKED_BACK=1; shot before-back; adb shell -n input keyevent 4; sleep 2; shot after-back; say "pressed back" ;;
        "ASK picker") pick_file ;;
        "DONE "*) STATUS=${message#DONE } ;;
        "START") say "driver started $((SECONDS - LAUNCH_AT))s after launch" ;;
      esac
    done < <(printf '%s\n' "$LOG" | sed -n "$((SEEN + 1)),${TOTAL}p" | grep "webview fallback \[e2e-ios\]" || true)
    SEEN=$TOTAL
  fi
  sleep 0.5
done
say "status $STATUS after $((SECONDS - LAUNCH_AT))s"
[ "$STATUS" = PASS ] || [ "$STATUS" = FAIL ] || shot "end-$STATUS"
sleep 2
adb shell -n dumpsys meminfo "$PKG" >"$OUT/meminfo.txt" 2>&1 || true
adb logcat -d >"$OUT/logcat.txt" 2>&1 || true
in_app "cat $DATA/logs/lantern.log" >"$OUT/lantern-log.txt"
grep -E "LANTERN-PROBE|chromium|Console|AndroidRuntime|FATAL|lantern|rustls|panicked" "$OUT/logcat.txt" | tail -n 400 >"$OUT/logcat-filtered.txt" || true

python3 - "$OUT" "$SDK" "$RELEASE" "$WEBVIEW" "$STATUS" "${COLD_EMPTY:-}" "${COLD_LIBRARY:-}" "$INSTALL_S" "$(du -k "$APK" | cut -f1)" <<'EOF'
import json, os, re, sys
out, sdk, release, webview, status, cold_empty, cold_lib, install_s, apk_kb = sys.argv[1:]
def chunks(lines):
    parts = {}
    for line in lines:
        m = re.match(r"(\S+) (\d+)/(\d+) (.*)", line)
        if not m:
            continue
        name, i, n, body = m.group(1), int(m.group(2)), int(m.group(3)), m.group(4)
        parts.setdefault(name, {})[i] = body
    result = {}
    for name, pieces in parts.items():
        text = "".join(pieces[i] for i in sorted(pieces))
        try:
            result[name] = json.loads(text)
        except Exception:
            result[name] = {"unparsed": text[:2000]}
    return result
probe_lines = open(os.path.join(out, "probe.txt")).read().splitlines()
# Fallback: probe lines that only reached logcat (no Tauri bridge on an old WebView).
if not probe_lines:
    for line in open(os.path.join(out, "logcat.txt"), errors="replace"):
        m = re.search(r"LANTERN-PROBE PROBE (.*?)(\", source:.*)?$", line)
        if m:
            probe_lines.append(m.group(1))
smoke = {}
raw = open(os.path.join(out, "result.txt")).read()
if raw:
    try:
        smoke = json.loads(raw)
    except Exception:
        smoke = {"unparsed": raw[:2000]}
report = {
    "device": {"sdk": sdk, "release": release, "webview": webview.strip()},
    "status": status,
    "coldStartMs": {"empty": cold_empty or None, "library": cold_lib or None},
    "installSeconds": int(install_s),
    "apkKB": int(apk_kb),
    "probe": chunks(probe_lines),
    "smoke": smoke,
}
mem = open(os.path.join(out, "meminfo.txt"), errors="replace").read()
m = re.search(r"TOTAL PSS:\s+(\d+)", mem) or re.search(r"TOTAL\s+(\d+)", mem)
report["memoryPssKB"] = int(m.group(1)) if m else None
json.dump(report, open(os.path.join(out, "android-report.json"), "w"), indent=2, ensure_ascii=False)
checks = smoke.get("checks", {}) if isinstance(smoke, dict) else {}
for name, check in checks.items():
    print("e2e:", "PASS" if check.get("ok") else "FAIL", name)
print("e2e: probe keys", sorted(report["probe"]))
print("e2e: summary", json.dumps({k: report[k] for k in ("device", "status", "coldStartMs", "memoryPssKB", "apkKB")}, ensure_ascii=False))
EOF
exit 0
