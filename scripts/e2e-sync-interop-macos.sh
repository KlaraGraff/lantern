#!/usr/bin/env bash
# The Mac half of the real-window interop check between platforms: a Mac
# exports (导出到其他设备), Windows imports it, syncs it to a second Windows
# device through WebDAV and exports the merged library back
# (scripts/e2e-sync-interop.mjs), and the Mac imports that (从其他设备导入).
#
#   scripts/e2e-sync-interop-macos.sh export <lantern> <lib-test> <book.epub> <out-dir>
#   scripts/e2e-sync-interop-macos.sh import <lantern> <lib-test> <book.epub> <out-dir> <windows.lantern> <words>
#
# <lantern> is a debug build, <lib-test> the lib's test binary, which runs the
# ignored test `e2e_sync_interop_phase` between launches. `export` seeds a book
# and the word "harbour", opens the app, writes <out-dir>/mac.lantern and keeps
# the Mac's app folder in <out-dir>/mac-device.tgz; `import` brings that folder
# back, imports <windows.lantern>, checks every word in <words> (comma-separated)
# arrived with the book, and opens the app on the merged library. The app runs
# under a throwaway HOME, so a real library is never touched.
set -euo pipefail

MODE=$1
APP_BIN=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
TEST_BIN=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
EPUB=$(cd "$(dirname "$4")" && pwd)/$(basename "$4")
mkdir -p "$5"
OUT=$(cd "$5" && pwd)

WORK=$(mktemp -d "${TMPDIR:-/tmp}/lantern-interop.XXXXXX")
FAKE_HOME="$WORK/home"
SUPPORT="$FAKE_HOME/Library/Application Support"
DATA="$SUPPORT/com.klaragraff.lantern-dev"
LOG="$FAKE_HOME/Library/Logs/com.klaragraff.lantern-dev/lantern.log"
mkdir -p "$SUPPORT"
echo "e2e: work dir $WORK"

launch() {
  local label=$1 before=0
  [ -f "$LOG" ] && before=$(grep -c "lantern start" "$LOG" || true)
  HOME="$FAKE_HOME" "$APP_BIN" >"$WORK/app-$label.out" 2>&1 &
  local pid=$!
  for _ in $(seq 1 120); do
    if [ -f "$LOG" ] && [ "$(grep -c "lantern start" "$LOG" || true)" -gt "$before" ]; then
      break
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "e2e: app exited during launch '$label'"; cat "$WORK/app-$label.out"; exit 1
    fi
    sleep 1
  done
  [ "$(grep -c "lantern start" "$LOG" || true)" -gt "$before" ] || { echo "e2e: no start line for '$label'"; exit 1; }
  sleep 10 # let startup work (migrations, the library load) settle
  kill -0 "$pid" 2>/dev/null || { echo "e2e: app died after launch '$label'"; cat "$WORK/app-$label.out"; exit 1; }
  kill "$pid"; wait "$pid" 2>/dev/null || true
  echo "e2e: launch '$label' ok"
}

phase() {
  local name=$1; shift
  env "$@" LANTERN_E2E_PHASE="$name" LANTERN_E2E_DIR="$DATA" LANTERN_E2E_EPUB="$EPUB" \
    "$TEST_BIN" --ignored --exact --nocapture commands::transfer::tests::e2e_sync_interop_phase
}

check_log() {
  # The launch-time update check talks to the real feed; a hiccup there says nothing here.
  if grep -iE "panicked|\[ERROR\]" "$LOG" | grep -vq "tauri_plugin_updater"; then
    echo "e2e: errors in the app log:"; grep -iE "panicked|\[ERROR\]" "$LOG" | grep -v "tauri_plugin_updater"; exit 1
  fi
}

case "$MODE" in
  export)
    launch first-run
    phase seed LANTERN_E2E_WORD=harbour
    launch seeded
    phase export LANTERN_E2E_FILE="$OUT/mac.lantern"
    tar -czf "$OUT/mac-device.tgz" -C "$SUPPORT" com.klaragraff.lantern-dev
    check_log
    echo "e2e: PASS — the Mac exported $(du -h "$OUT/mac.lantern" | cut -f1)"
    ;;
  import)
    tar -xzf "$OUT/mac-device.tgz" -C "$SUPPORT"
    phase import LANTERN_E2E_FILE="$6"
    launch after-import
    phase expect LANTERN_E2E_WORDS="$7"
    check_log
    echo "e2e: PASS — the Mac has every device's words after importing the Windows export"
    ;;
  *)
    echo "usage: $0 export|import ..."; exit 2
    ;;
esac
rm -rf "$WORK"
