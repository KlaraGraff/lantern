#!/usr/bin/env bash
# Install an APK on the booted emulator, cold-start it, and check that it
# reaches the home screen (the library page).
#
#   scripts/android-launch-check.sh <app.apk> <out-dir>
#
# "Reached home" means: the process is alive and the WebView's accessibility
# tree (uiautomator dump) shows the library page's own controls. Writes
# launch.png (what the screen showed), ui.xml and logcat.txt to <out-dir>.
# Fails when the app dies, or when home does not appear within 90 seconds.
set -uo pipefail

APK=$1
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
PKG=com.klaragraff.lantern
ACT=$PKG/.MainActivity
# Home page strings in English and Chinese (src/i18n): the import button,
# the search field, the empty-library hint.
HOME_RE='Import|Search|导入|搜索|书架|Library'

say() { echo "android-launch: $*"; }

adb wait-for-device
say "device API $(adb shell -n getprop ro.build.version.sdk | tr -d '\r'), $(adb shell -n dumpsys webviewupdate 2>/dev/null | grep -m1 -i 'current webview package' | tr -d '\r')"
for key in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell -n settings put global "$key" 0 >/dev/null 2>&1 || true
done

adb install -r "$APK" </dev/null | tail -1
adb logcat -c
say "cold start: $(adb shell -n am start -W -n "$ACT" 2>&1 | grep -E '^(Status|TotalTime)' | tr -d '\r' | tr '\n' ' ')"

found=""
for i in $(seq 1 30); do
  sleep 3
  if [ -z "$(adb shell -n pidof "$PKG" | tr -d '\r')" ]; then
    say "the app is not running ($((i * 3)) s after launch)"
    break
  fi
  adb shell -n uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 </dev/null
  adb shell -n cat /sdcard/ui.xml >"$OUT/ui.xml" 2>/dev/null </dev/null
  if grep -qE "(text|content-desc)=\"[^\"]*($HOME_RE)" "$OUT/ui.xml"; then
    found="$((i * 3))"
    break
  fi
done

sleep 2
adb exec-out screencap -p >"$OUT/launch.png" </dev/null
adb logcat -d >"$OUT/logcat.txt" 2>&1 </dev/null
grep -E "FATAL|AndroidRuntime|panicked|Lantern|RustStdoutStderr|chromium" "$OUT/logcat.txt" | tail -60 || true

if [ -n "$found" ]; then
  say "PASS: home screen reached ${found} s after launch"
  grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -20
  exit 0
fi
say "FAIL: home screen not reached"
exit 1
