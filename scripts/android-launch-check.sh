#!/usr/bin/env bash
# Install an APK on the booted emulator, cold-start it, and check that it
# reaches the home screen (the library page).
#
#   scripts/android-launch-check.sh <app.apk> <out-dir>
#
# "Reached home" means: the process is alive and the WebView's accessibility
# tree (uiautomator dump) shows the library page's own controls. A fresh
# install opens the first-run guide over the library; the check screenshots
# it (first-run.png), steps through it with its own buttons, and screenshots the library
# (launch.png); home only counts once the guide is gone. Also writes ui.xml and logcat.txt to <out-dir>.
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
# The tab bar's search button, labelled by nav.search.
SEARCH_EN=$(node -p 'require("./src/i18n/en.json")["nav.search"]' 2>/dev/null || echo "Search and commands")
SEARCH_ZH=$(node -p 'require("./src/i18n/zh.json")["nav.search"]' 2>/dev/null || echo "搜索与命令")

say() { echo "android-launch: $*"; }
# A fresh accessibility dump in ui.xml, or failure: uiautomator often cannot
# get an idle state from a busy WebView, and a stale dump must not be read.
dump() {
  rm -f "$OUT/ui.xml"
  adb shell -n rm -f /sdcard/ui.xml </dev/null
  adb shell -n uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 </dev/null
  adb shell -n cat /sdcard/ui.xml >"$OUT/ui.xml" 2>/dev/null </dev/null
  grep -q '<hierarchy' "$OUT/ui.xml"
}
# Tap the centre of the first node whose text or description is exactly $1.
tap_label() {
  local bounds
  bounds=$(grep -oE "(text|content-desc)=\"$1\"[^>]*bounds=\"\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]\"" "$OUT/ui.xml" |
    head -1 | grep -oE '\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]' | sed 's/\]\[/,/; s/[][]//g' | tr ',' ' ')
  [ -n "$bounds" ] || return 1
  set -- $bounds
  # Off-screen nodes come back clipped to an empty box at the edge.
  [ "$4" -gt "$2" ] && [ "$4" -lt "$SCREEN_H" ] || return 1
  adb shell -n input tap $((($1 + $3) / 2)) $((($2 + $4) / 2))
}

adb wait-for-device
SCREEN_H=$(adb shell -n wm size | grep -oE '[0-9]+x[0-9]+' | tail -1 | cut -dx -f2)
SCREEN_H=${SCREEN_H:-2400}
say "device API $(adb shell -n getprop ro.build.version.sdk | tr -d '\r'), $(adb shell -n dumpsys webviewupdate 2>/dev/null | grep -m1 -i 'current webview package' | tr -d '\r')"
for key in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell -n settings put global "$key" 0 >/dev/null 2>&1 || true
done

if ! adb install -r "$APK" >"$OUT/install.txt" 2>&1 </dev/null; then
  cat "$OUT/install.txt"
  say "FAIL: install failed"
  exit 1
fi
adb logcat -c
say "cold start: $(adb shell -n am start -W -n "$ACT" 2>&1 | grep -E '^(Status|TotalTime)' | tr -d '\r' | tr '\n' ' ')"

found=""
for i in $(seq 1 30); do
  sleep 3
  if [ -z "$(adb shell -n pidof "$PKG" | tr -d '\r')" ]; then
    say "the app is not running ($((i * 3)) s after launch)"
    break
  fi
  dump || continue
  # A freshly booted emulator can show a system "isn't responding" dialog
  # (often the launcher's) over the app. Waiting only brings it back; closing
# the launcher is harmless here (it restarts behind the app).
  if grep -q "isn&apos;t responding\|isn't responding" "$OUT/ui.xml"; then
    say "system dialog: $(grep -oE 'text="[^"]*responding"' "$OUT/ui.xml" | head -1); pressing Close app"
    tap_label "Close app" || adb shell -n input keyevent KEYCODE_BACK
    sleep 1
    continue
  fi
  # The first-run guide. Its buttons sit at the end of a scrolling card, below
  # the fold on a phone: press "Maybe later" (or the step's own button) when
  # it is on screen, otherwise scroll the card down.
  if grep -qE 'text="[^"]*(Step [0-9] of [0-9]|Last step|Got it|Start reading|Maybe later|Continue with recommended)' "$OUT/ui.xml"; then
    [ -f "$OUT/first-run.png" ] || {
      adb exec-out screencap -p >"$OUT/first-run.png" </dev/null
      say "first-run guide shown; stepping through it"
    }
    pressed=""
    for label in "Maybe later" "Continue with recommended" "Got it" "Start reading"; do
      if tap_label "$label"; then pressed=$label; break; fi
    done
    if [ -n "$pressed" ]; then
      say "pressed $pressed"
    else
      adb shell -n input swipe 540 1900 540 500 300
    fi
    sleep 2
    continue
  fi
  # Home counts once the shelf has loaded: while it still says Loading…, the
  # first-run guide may yet open over it, and a back press then lands on a
  # page that is still changing (seen once: the press read as answered).
  if grep -qE "(text|content-desc)=\"[^\"]*($HOME_RE)" "$OUT/ui.xml" &&
    ! grep -qE 'text="(Loading\.\.\.|加载中\.\.\.)"' "$OUT/ui.xml"; then
    found="$((i * 3))"
    break
  fi
done

sleep 2
adb exec-out screencap -p >"$OUT/launch.png" </dev/null
adb logcat -d >"$OUT/logcat.txt" 2>&1 </dev/null
grep -E "FATAL|AndroidRuntime|panicked|Lantern|RustStdoutStderr|chromium" "$OUT/logcat.txt" | tail -60 || true

if [ -n "$found" ] && [ -z "$(adb shell -n pidof "$PKG" | tr -d '\r')" ]; then
  say "the app died after the library appeared"
  found=""
fi
# The shell's own checks (package 7), on the library page with nothing open.
shell_fail=""
if [ -n "$found" ]; then
  # Safe area: nothing the page draws may sit under the status bar. Every
  # labelled node's top edge has to clear 24dp (the status bar is at least that).
  # Full-bleed containers are left out — the WebView itself (it carries the
  # page title) and anything taller than half the screen run under the bar
  # on purpose; only what sits inside them is checked.
  density=$(adb shell -n wm density | grep -oE '[0-9]+' | tail -1)
  min_top_px=$(( ${density:-420} * 24 / 160 ))
  top_node=$(grep -oE '<node [^>]*>' "$OUT/ui.xml" | grep -v 'class="android.webkit.WebView"' |
    grep -E '(text|content-desc)="[^"]+"' |
    grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | sed -E 's/bounds="\[[0-9]+,([0-9]+)\]\[[0-9]+,([0-9]+)\]"/\1 \2/' |
    awk -v half=$((SCREEN_H / 2)) '$2 > $1 && ($2 - $1) < half { print $1 }' | sort -n | head -1)
  say "safe area: highest labelled node at y=${top_node:-none}px, status bar needs ${min_top_px}px"
  if [ -n "$top_node" ] && [ "$top_node" -lt "$min_top_px" ]; then
    say "FAIL: content drawn under the status bar"
    shell_fail=1
  fi
  # Back on the bare shelf sends the app to the background (moveTaskToBack),
  # alive, and a relaunch brings it straight back.
  adb shell -n input keyevent KEYCODE_BACK
  sleep 3
  resumed=$(adb shell -n dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity' | tr -d '\r')
  if echo "$resumed" | grep -q "$PKG"; then
    say "FAIL: back on the shelf left the app in front ($resumed)"
    shell_fail=1
  elif [ -z "$(adb shell -n pidof "$PKG" | tr -d '\r')" ]; then
    say "FAIL: back on the shelf killed the app"
    shell_fail=1
  else
    say "back on the shelf: app in the background, still running"
    adb shell -n am start -n "$ACT" >/dev/null 2>&1
    sleep 3
    adb exec-out screencap -p >"$OUT/after-back-relaunch.png" </dev/null
    # Keyboard: the tab bar's search button (aria-label nav.search in
    # src/i18n) opens the command palette, whose field takes focus; the
    # keyboard has to come up. Screenshot it with the keys up.
    if dump && { tap_label "$SEARCH_EN" || tap_label "$SEARCH_ZH"; }; then
      shown=""
      for _ in 1 2 3 4 5; do
        sleep 1
        shown=$(adb shell -n dumpsys input_method | grep -m1 -oE 'mInputShown=[a-z]+' | tr -d '\r')
        [ "$shown" = "mInputShown=true" ] && break
      done
      say "keyboard: $shown"
      adb exec-out screencap -p >"$OUT/keyboard.png" </dev/null
      if [ "$shown" != "mInputShown=true" ]; then
        say "FAIL: the search field did not bring up the keyboard"
        shell_fail=1
      fi
      adb shell -n input keyevent KEYCODE_BACK
      sleep 1
      adb shell -n input keyevent KEYCODE_BACK
    else
      say "FAIL: no search button (\"$SEARCH_EN\" / \"$SEARCH_ZH\") on the shelf"
      shell_fail=1
    fi
  fi
  [ -z "$shell_fail" ] || found=""
fi
if [ -n "$found" ]; then
  say "PASS: home screen reached ${found} s after launch"
  grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -20
  exit 0
fi
say "FAIL: home screen not reached; last screen's text:"
grep -oE "(text|content-desc)=\"[^\"]+\"[^>]*bounds=\"[^\"]+\"" "$OUT/ui.xml" 2>/dev/null | sed -E 's/" [^>]*bounds=/" @ /' | head -40
exit 1
