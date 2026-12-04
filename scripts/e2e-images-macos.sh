#!/usr/bin/env bash
# Real-app image check on macOS, the counterpart of scripts/e2e-images.mjs.
#
#   scripts/e2e-images-macos.sh <lantern-binary> <book.epub> <out-dir>
#
# <lantern-binary> is a debug build (`npx tauri build --debug --no-bundle`).
# Between launches the ignored test `e2e_image_phase` seeds the library and
# picks a reader background through the real cover and background code.
# Everything runs under a throwaway HOME, so nothing real is touched.
#
# There is no WebDriver for WKWebView, so the reader is reached the way a
# person would: ⌘K, the book's title, Return, sent through System Events.
# Each check leaves a screenshot of the whole screen in <out-dir>.
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
EPUB=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
mkdir -p "$3"
OUT=$(cd "$3" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IDENTIFIER=com.klaragraff.lantern-dev
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-images.XXXXXX")
FAILURES=0
PID=

fail() { echo "e2e: FAILED: $*"; FAILURES=$((FAILURES + 1)); }

phase() {
  local name=$1 home=$2 picture=${3:-}
  (cd "$ROOT/src-tauri" && LANTERN_E2E_PHASE=$name \
    LANTERN_E2E_DIR="$home/Library/Application Support/$IDENTIFIER" \
    LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" LANTERN_E2E_PICTURE="$picture" \
    cargo test --lib -- --ignored --exact --nocapture \
      commands::books::mutate::cover_tests::e2e_image_phase)
}

# Start the app under `home` and wait for its start line plus a settle.
launch() {
  local home=$1 log="$1/Library/Logs/$IDENTIFIER/lantern.log" before=0
  [ -f "$log" ] && before=$(grep -c "lantern start" "$log" || true)
  # In the Mac CI account (a background login session) the web content process
  # sometimes dies as the app starts and the window stays white. The app says
  # so in its output; start it again when it does.
  local attempt died
  for attempt in 1 2 3; do
    died=$(grep -c "web content process terminated" "$WORK/app.out" 2>/dev/null || true)
    HOME="$home" "$APP_BIN" >>"$WORK/app.out" 2>&1 &
    PID=$!
    for _ in $(seq 1 120); do
      [ -f "$log" ] && [ "$(grep -c "lantern start" "$log" || true)" -gt "$before" ] && break
      kill -0 "$PID" 2>/dev/null || { cat "$WORK/app.out"; return 1; }
      sleep 1
    done
    sleep 2
    [ "$(grep -c "web content process terminated" "$WORK/app.out" 2>/dev/null || true)" -gt "${died:-0}" ] || break
    echo "e2e: the web content process died at launch (attempt $attempt of 3)"
    [ "$attempt" = 3 ] && break
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    before=$(grep -c "lantern start" "$log" || true)
  done
  sleep 8
  # Bring the window forward so the screenshot and keystrokes reach it.
  osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $PID) to true" ||
    echo "e2e: could not bring the app forward"
  sleep 2
}

quit() {
  [ -n "$PID" ] && kill "$PID" 2>/dev/null && wait "$PID" 2>/dev/null || true
  PID=
  sleep 2
}

. "$(dirname "$0")/lib/shot-check.sh"
shot() {
  screencapture -x "$OUT/$1.png" && echo "e2e: screenshot $1.png" || { fail "screenshot $1"; return; }
  shot_check "$OUT/$1.png" || true
}

keys() { osascript -e "tell application \"System Events\" to $1"; }

title_of() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[int(sys.argv[2])]["title"])' "$OUT/books.json" "$1"; }
input_of() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[int(sys.argv[2])]["input"])' "$OUT/books.json" "$1"; }

LIBRARY="$WORK/library"
mkdir -p "$LIBRARY"
phase seed "$LIBRARY"

echo "e2e: covers"
launch "$LIBRARY" || fail "launch for covers"
shot macos-library-covers
quit
# Each cover has its thumbnail file in the app's local data, which is what
# the shelf loads (the screenshot above shows them drawn).
THUMBS="$LIBRARY/Library/Application Support/$IDENTIFIER/cover-thumbs"
thumb_count=$(find "$THUMBS" -type f 2>/dev/null | wc -l | tr -d ' ')
book_count=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$OUT/books.json")
echo "e2e: $thumb_count thumbnail file(s) for $book_count book(s)"
mkdir -p "$OUT/cover-thumbs" && cp "$THUMBS"/* "$OUT/cover-thumbs/" 2>/dev/null || true
[ "$thumb_count" -ge "$book_count" ] || fail "covers without a thumbnail file"

# The first three books are the HEIC, TIFF and transparent PNG.
for index in 0 1 2; do
  title=$(title_of "$index")
  slug=$(echo "$title" | cut -d' ' -f1 | tr '[:upper:]' '[:lower:]')
  echo "e2e: background $title"
  phase background "$LIBRARY" "$(input_of "$index")"
  launch "$LIBRARY" || { fail "launch for background $title"; continue; }
  if keys 'keystroke "k" using command down'; then
    sleep 2
    keys "keystroke \"$(title_of 3)\"" && sleep 2 && keys 'key code 36' || fail "typing in the palette"
    sleep 8
  else
    fail "keystrokes are not allowed on this runner"
  fi
  shot "macos-reader-background-$slug"
  quit
done

echo "e2e: startup failure"
BROKEN="$WORK/broken"
mkdir -p "$BROKEN/Library/Application Support/$IDENTIFIER"
for _ in $(seq 1 512); do echo "this is not a SQLite database"; done \
  >"$BROKEN/Library/Application Support/$IDENTIFIER/lantern.db"
launch "$BROKEN" || fail "launch with a corrupt library"
grep "lantern start" "$BROKEN/Library/Logs/$IDENTIFIER/lantern.log" | tail -1 | tee "$OUT/macos-startup-failure.log"
grep -q "would not open" "$OUT/macos-startup-failure.log" || fail "the app did not report the broken library"
shot macos-startup-failure
quit

cp "$WORK/app.out" "$OUT/macos-app-output.txt" 2>/dev/null || true
if [ "$FAILURES" -gt 0 ]; then
  echo "e2e: $FAILURES check(s) failed"
  exit 1
fi
echo "e2e: PASS"
