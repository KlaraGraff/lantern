#!/usr/bin/env bash
# Install a debug APK on the booted emulator, start it, forward its WebView's
# DevTools socket, and run scripts/android-speech-check.mjs against it.
#
#   scripts/android-speech-check.sh <debug.apk> <out-dir>
set -uo pipefail

APK=$1
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
PKG=com.klaragraff.lantern
say() { echo "android-speech: $*"; }

adb wait-for-device
say "device API $(adb shell -n getprop ro.build.version.sdk | tr -d '\r')"
say "TTS engines: $(adb shell -n cmd package query-services -a android.intent.action.TTS_SERVICE 2>/dev/null | grep -oE 'packageName=[^ ]+' | sort -u | tr '\n' ' ')"
say "default engine: $(adb shell -n settings get secure tts_default_synth | tr -d '\r')"

adb install -r "$APK" >"$OUT/install.txt" 2>&1 </dev/null || { cat "$OUT/install.txt"; say "FAIL: install"; exit 1; }
adb logcat -c
adb shell -n am start -W -n "$PKG/.MainActivity" >/dev/null </dev/null

socket=""
for _ in $(seq 1 60); do
  sleep 2
  pid=$(adb shell -n pidof "$PKG" | tr -d '\r')
  [ -n "$pid" ] || continue
  if adb shell -n cat /proc/net/unix </dev/null | grep -q "webview_devtools_remote_$pid"; then
    socket="webview_devtools_remote_$pid"
    break
  fi
done
[ -n "$socket" ] || { say "FAIL: no WebView DevTools socket (is this a debug build?)"; adb logcat -d >"$OUT/logcat.txt"; exit 1; }
adb forward tcp:9222 "localabstract:$socket" >/dev/null
# Let the page finish loading before asking it anything.
sleep 8

node scripts/android-speech-check.mjs 9222 "$OUT/speech.json"
status=$?
adb exec-out screencap -p >"$OUT/screen.png" </dev/null
adb logcat -d >"$OUT/logcat.txt" 2>&1 </dev/null
grep -iE "SpeechPlugin|TextToSpeech|TTS|FATAL|AndroidRuntime|panicked" "$OUT/logcat.txt" | tail -40 || true
exit $status
