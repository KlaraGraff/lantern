#!/usr/bin/env bash
# Import books on the emulator the two ways Android hands them over, both as
# content:// URIs (platform/book_intake.rs, BookIntakePlugin.kt):
#
#   1. the shelf's Import button -> the system file picker -> a book in Downloads;
#   2. another app's "Open with": an ACTION_VIEW intent for a book's content URI.
#      The book is opened as well as added: a book never read shows its open
#      card first. Back closes the card and nothing more: the app stays in
#      front, on the shelf, for the reading check.
#
#   scripts/android-import-check.sh <books-dir> <out-dir>
#
# Expects Lantern installed and on its home screen (android-launch-check.sh
# leaves it there). <books-dir> holds the public-domain test books
# (.github/actions/test-assets: perf/books). Writes picker.png,
# import-picker.png and import-open.png to <out-dir>. Fails when a book does
# not reach the shelf within 60 seconds.
set -uo pipefail

BOOKS=$1
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
PKG=com.klaragraff.lantern
ACT=$PKG/.MainActivity
PICKED=Pride_and_Prejudice.epub
OPENED=The_Great_Gatsby.epub

say() { echo "android-import: $*"; }
dump() {
  rm -f "$OUT/ui.xml"
  adb shell -n rm -f /sdcard/ui.xml </dev/null
  adb shell -n uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 </dev/null
  adb shell -n cat /sdcard/ui.xml >"$OUT/ui.xml" 2>/dev/null </dev/null
  grep -q '<hierarchy' "$OUT/ui.xml"
}
# Tap the centre of the first on-screen node whose text or description matches
# the extended regex $1 in full.
tap_label() {
  # The first match on screen: a label can also sit on a node that is laid
  # out but not shown (zero height, or below the screen).
  local x1 y1 x2 y2
  while read -r x1 y1 x2 y2; do
    [ "$y2" -gt "$y1" ] && [ "$y2" -lt "$SCREEN_H" ] || continue
    adb shell -n input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2))
    return 0
  done < <(grep -oE "(text|content-desc)=\"($1)\"[^>]*bounds=\"\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]\"" "$OUT/ui.xml" |
    grep -oE '\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]' | sed 's/\]\[/,/; s/[][]//g' | tr ',' ' ')
  return 1
}
# Wait for text matching $1 on the shelf; screenshot it as $2.png.
wait_shelf() {
  for i in $(seq 1 20); do
    sleep 3
    [ -n "$(adb shell -n pidof "$PKG" | tr -d '\r')" ] || { say "the app is not running"; return 1; }
    dump || continue
    if grep -qE "(text|content-desc)=\"[^\"]*($1)" "$OUT/ui.xml"; then
      sleep 2
      adb exec-out screencap -p >"$OUT/$2.png" </dev/null
      say "on the shelf after $((i * 3)) s: $1"
      return 0
    fi
  done
  adb exec-out screencap -p >"$OUT/$2.png" </dev/null
  say "not on the shelf after 60 s: $1; last screen's text:"
  grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" 2>/dev/null | sort -u | head -30
  return 1
}

SCREEN_H=$(adb shell -n wm size | grep -oE '[0-9]+x[0-9]+' | tail -1 | cut -dx -f2)
SCREEN_H=${SCREEN_H:-2400}

for pair in "jane-austen_pride-and-prejudice.epub:$PICKED" "f-scott-fitzgerald_the-great-gatsby.epub:$OPENED"; do
  src="$BOOKS/${pair%%:*}"
  [ -s "$src" ] || { say "FAIL: missing test book $src"; exit 1; }
  adb push "$src" "/sdcard/Download/${pair##*:}" >/dev/null </dev/null || { say "FAIL: push"; exit 1; }
done
# Let MediaStore index the pushed files (the picker lists them through it).
adb shell -n am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file:///sdcard/Download/$PICKED" >/dev/null 2>&1 </dev/null
adb shell -n am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file:///sdcard/Download/$OPENED" >/dev/null 2>&1 </dev/null
sleep 2
adb logcat -c

fail=0

# --- 1. The file picker ----------------------------------------------------
say "1/2 picker: pressing Import"
adb shell -n am start -n "$ACT" >/dev/null 2>&1 </dev/null
sleep 2
pressed=""
for i in $(seq 1 10); do
  dump || { sleep 2; continue; }
  if tap_label "Add a book|添一本书|Import Book|Import more books|导入书籍|导入更多书籍"; then pressed=1; break; fi
  # The import tile may be below the fold behind other books.
  adb shell -n input swipe 540 1800 540 700 300
  sleep 2
done
if [ -z "$pressed" ]; then
  say "FAIL: no Import button on the shelf"
  grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -30
  fail=1
else
  picked=""
  shot=""
  for i in $(seq 1 15); do
    sleep 2
    dump || continue
    grep -q 'package="com\.[a-z.]*documentsui"' "$OUT/ui.xml" || continue
    [ -n "$shot" ] || { adb exec-out screencap -p >"$OUT/picker.png" </dev/null; shot=1; }
    if tap_label "${PICKED//./\\.}"; then picked=1; say "picked $PICKED"; break; fi
    # Not in the first list the picker shows: open its roots and go to Downloads.
    tap_label "Downloads|Download" && continue
    tap_label "Show roots" && continue
  done
  if [ -z "$picked" ]; then
    say "FAIL: could not pick $PICKED in the system picker; its text:"
    grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -30
    fail=1
  elif ! wait_shelf "Pride and Prejudice" import-picker; then
    say "FAIL: the picked book did not import"
    fail=1
  fi
fi

# --- 2. Open with -----------------------------------------------------------
say "2/2 open with: ACTION_VIEW on a content:// URI"
# MediaStore's URI for the pushed file.
id=$(adb shell -n content query --uri content://media/external/file --projection _id \
  --where "_display_name=\'$OPENED\'" </dev/null | grep -oE '_id=[0-9]+' | head -1 | cut -d= -f2)
uris=()
[ -n "$id" ] && uris+=("content://media/external/file/$id")
uris+=("content://com.android.externalstorage.documents/document/primary%3ADownload%2F$OPENED")
opened=""
for uri in "${uris[@]}"; do
  say "am start VIEW $uri"
  # -p (not -n): the system resolves the intent through the manifest's
  # intent filters, as a file manager's "Open with" does.
  adb shell -n am start -W -a android.intent.action.VIEW -d "$uri" -t application/epub+zip \
    --grant-read-uri-permission -p "$PKG" </dev/null 2>&1 | grep -E '^(Status|Error|Activity)' | tr -d '\r'
  if wait_shelf "Great Gatsby" import-open; then opened=1; break; fi
done
if [ -z "$opened" ]; then
  say "FAIL: the opened book did not import"
  fail=1
else
  # Opened, not only added: a book never read opens on its open card.
  card=""
  for i in $(seq 1 10); do
    if dump && grep -qE "(text|content-desc)=\"(Start reading|开始阅读|Continue reading|继续读)\"" "$OUT/ui.xml"; then
      card=1
      break
    fi
    sleep 2
  done
  if [ -n "$card" ]; then
    say "open with: the book was opened (its open card is up); back closes it"
    adb shell -n input keyevent KEYCODE_BACK </dev/null
    closed=""
    for i in $(seq 1 5); do
      sleep 2
      dump || continue
      grep -qE "(text|content-desc)=\"(Start reading|开始阅读|Continue reading|继续读)\"" "$OUT/ui.xml" && continue
      closed=1
      break
    done
    if [ -z "$closed" ]; then
      say "FAIL: back did not close the open card; its text:"
      grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -30
      fail=1
    elif ! grep -q "package=\"$PKG\"" "$OUT/ui.xml"; then
      # The card let the press through to the shelf's own back, which sends
      # the app to the background. Bring it back so the next steps still run.
      say "FAIL: back on the open card sent the app to the background"
      adb shell -n am start -n "$ACT" </dev/null >/dev/null 2>&1
      sleep 3
      fail=1
    fi
  else
    say "FAIL: the book opened from another app was added but not opened"
    grep -oE "(text|content-desc)=\"[^\"]+\"" "$OUT/ui.xml" | sort -u | head -30
    fail=1
  fi
fi

adb logcat -d >"$OUT/import-logcat.txt" 2>&1 </dev/null
grep -E "book-intake|book intake|import|FATAL|panicked" "$OUT/import-logcat.txt" | tail -40 || true
[ -n "$(adb shell -n pidof "$PKG" | tr -d '\r')" ] || { say "FAIL: the app died"; fail=1; }

if [ "$fail" = 0 ]; then
  say "PASS: imported through the picker and through Open with"
  exit 0
fi
exit 1
