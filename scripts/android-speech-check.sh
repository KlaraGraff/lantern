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

say "emulator network: $(adb shell -n 'ping -c1 -W3 8.8.8.8 | tail -2; ping -c1 -W3 dl.google.com | tail -2' 2>&1 | tr '\n' ' ')"
say "TTS data: $(adb root >/dev/null 2>&1; sleep 2; adb shell -n 'ls -la /data/data/com.google.android.tts/files /data/user/0/com.google.android.tts/files 2>&1; du -sh /data/data/com.google.android.tts 2>&1; pm list packages -f tts 2>&1' 2>&1 | tr '\n' ' ')"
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
if [ $status = 3 ]; then
  # The page check saw nothing but failures from the engine; the engine's own
  # log has to agree before this is called the image's fault and not ours.
  if grep -qE "GoogleTTSServiceImpl: Synthesis failure with error status code" "$OUT/logcat.txt" \
    && ! grep -qE "FATAL EXCEPTION|SpeechPlugin.*(Exception|panicked)" "$OUT/logcat.txt"; then
    say "ENGINE-UNAVAILABLE: Google speech engine status -4 (voice data missing on this emulator image); Lantern's side passed"
    echo "::warning title=Android read-aloud not exercised::The emulator's system speech engine cannot synthesize (voice data missing or not downloadable). This is the emulator image, not Lantern; audio was not checked this run."
    exit 3
  fi
  say "FAIL: every sentence failed, but the engine log shows no engine failure, so this is on Lantern"
  exit 1
fi
exit $status
