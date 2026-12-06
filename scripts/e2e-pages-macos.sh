#!/usr/bin/env bash
# Real-window page check on macOS, the counterpart of scripts/e2e-pages.mjs.
#
#   scripts/e2e-pages-macos.sh <lantern-binary> <book.epub> <out-dir>
#
# Photographs each page of the library window and the reader in a real window,
# so the page headers can be checked against the traffic lights, which the
# system draws and the browser harness cannot show. The library is seeded by
# the ignored test `e2e_image_phase` under a throwaway HOME.
#
# There is no WebDriver for WKWebView, so pages are reached the way a person
# would: ⌘K, the command's name, Return, sent through System Events. The
# commands are the palette's own ("Go to Vocabulary", "Switch to dark
# appearance"), so the runner's English locale is assumed.
set -euo pipefail

APP_BIN=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
EPUB=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
mkdir -p "$3"
OUT=$(cd "$3" && pwd)
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IDENTIFIER=com.klaragraff.lantern-dev
WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-pages.XXXXXX")
HOME_DIR="$WORK/home"
FAILURES=0
PID=

fail() { echo "e2e: FAILED: $*"; FAILURES=$((FAILURES + 1)); }

mkdir -p "$HOME_DIR"
(cd "$ROOT/src-tauri" && LANTERN_E2E_PHASE=seed \
  LANTERN_E2E_DIR="$HOME_DIR/Library/Application Support/$IDENTIFIER" \
  LANTERN_E2E_OUT="$OUT" LANTERN_E2E_EPUB="$EPUB" \
  cargo test --lib -- --ignored --exact --nocapture \
    commands::books::mutate::cover_tests::e2e_image_phase)
BOOK=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[3]["title"])' "$OUT/books.json")

sw_vers >"$OUT/os.txt"
LOG="$HOME_DIR/Library/Logs/$IDENTIFIER/lantern.log"
HOME="$HOME_DIR" "$APP_BIN" >"$WORK/app.out" 2>&1 &
PID=$!
for _ in $(seq 1 120); do
  [ -f "$LOG" ] && grep -q "lantern start" "$LOG" && break
  kill -0 "$PID" 2>/dev/null || { cat "$WORK/app.out"; exit 1; }
  sleep 1
done
sleep 8
osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $PID) to true" ||
  echo "e2e: could not bring the app forward"
sleep 2

# Every page shot must be a real picture and differ from every earlier one,
# so a command that did not change the page, or a capture the system blanked
# for lack of Screen Recording permission, fails the run instead of passing.
. "$ROOT/scripts/lib/shot-check.sh"
shot() {
  screencapture -x "$OUT/$1.png" && echo "e2e: screenshot $1.png" || { fail "screenshot $1"; return; }
  shot_check "$OUT/$1.png" --unique || true
}
keys() { osascript -e "tell application \"System Events\" to $1"; }
# ⌘K, paste, Return: whatever the palette's first match does. Pasted, not
# typed: a Chinese input method turns typed keystrokes into pinyin (eating
# the spaces, and the Return that would confirm them), but a paste goes in
# as it is under any input method. The clipboard is put back afterwards.
SAVED_CLIPBOARD=$(pbpaste 2>/dev/null || true)
trap 'printf %s "$SAVED_CLIPBOARD" | pbcopy' EXIT
palette() {
  printf %s "$1" | pbcopy
  keys 'keystroke "k" using command down' && sleep 1.5 &&
    keys 'keystroke "v" using command down' && sleep 1.5 && keys 'key code 36' || fail "palette: $1"
  sleep 3
}

pages() {
  local suffix=$1
  palette "Go to Home"; shot "macos-01-library$suffix"
  palette "Go to Vocabulary"; shot "macos-02-vocab$suffix"
  palette "Go to Notes"; shot "macos-03-notes$suffix"
  palette "Go to Discuss"; shot "macos-04-qa$suffix"
  palette "Go to Reading history"; shot "macos-05-stats$suffix"
}

pages ""
palette "Switch to dark appearance"
pages "-dark"
palette "Switch to light appearance"
palette "$BOOK"; sleep 5; shot "macos-11-reader"
# The top row has to stay level with the lights at every window zoom.
keys 'keystroke "=" using command down'; keys 'keystroke "=" using command down'; sleep 2; shot "macos-11-reader-zoom125"
keys 'keystroke "0" using command down'; keys 'keystroke "-" using command down'; keys 'keystroke "-" using command down'; sleep 2; shot "macos-11-reader-zoom80"
keys 'keystroke "0" using command down'; sleep 1
# The reader leaves on a second Esc within a moment of the first (one alone
# only shows the hint), so a single press stayed in the book and every shot
# after this one was of the reader.
keys 'key code 53'; sleep 0.3; keys 'key code 53'; sleep 1.5
# The seed leaves words due (and asserts it), so this opens the review board
# with cards on it, not an empty one.
palette "Start review"; sleep 2; shot "macos-10-review"

# Settings in a real WKWebView, in the system's own fonts: a few panes, for the
# hint lines and the grouped rows (the hint widths are measured on Windows and
# in the Linux harness; here they are looked at).
# Settings is a modal dialog (an AXApplicationDialog to System Events); with
# the palette closed, none on screen means the pane never opened and the shot
# is of whatever was behind it. Only a successful query that finds none
# fails: without Accessibility access the query errors and is reported, not
# counted, since the screenshot still shows what happened.
settings_open() {
  local subroles
  if ! subroles=$(osascript -e "tell application \"System Events\" to tell (first process whose unix id is $PID) to get subrole of every UI element of entire contents of front window" 2>&1); then
    echo "e2e: note: could not ask Accessibility whether settings opened ($subroles)"
    return 0
  fi
  case "$subroles" in
    *AXApplicationDialog*) return 0 ;;
    *) return 1 ;;
  esac
}
# The palette names each pane by its path (Settings › Advanced › Automatic
# analysis), and matches what is typed anywhere in it; the shot keeps the
# pane's own name.
for pane in General Reading Learning "Advanced › Automatic analysis"; do
  palette "Open Settings › $pane"; sleep 1.5
  settings_open || fail "settings › $pane did not open (no dialog on screen)"
  shot "macos-20-settings-$(echo "${pane##* › }" | tr ' ' '-')"
  keys 'key code 53'; sleep 1
done

# The app must still be there at the end: a crash mid-run leaves later shots
# of whatever was behind it.
kill -0 "$PID" 2>/dev/null || fail "the app exited before the run finished"
kill "$PID" 2>/dev/null || true
cp "$WORK/app.out" "$OUT/macos-app-output.txt" 2>/dev/null || true
if [ "$FAILURES" -gt 0 ]; then
  echo "e2e: $FAILURES check(s) failed"
  exit 1
fi
echo "e2e: PASS"
