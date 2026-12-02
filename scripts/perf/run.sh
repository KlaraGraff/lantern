#!/bin/bash
# Runs the perf probes and writes one log per probe.
#
#   scripts/perf/run.sh frontend    needs `npm ci` in the repo and a Playwright install
#   scripts/perf/run.sh backend     needs the Rust toolchain
#
# Environment:
#   PERF_BROWSER  chromium (default) | webkit
#   PW_DIR        a directory holding node_modules/playwright, when Playwright is not
#                 already reachable through NODE_PATH
#   PERF_OUT      where the logs go (default scripts/perf/.out/<engine> or .out/backend)
#   PERF_CARGO_FLAGS  cargo feature flags for the backend probe (default --all-features)
#
# Nothing here opens an application window, reads a real library, or calls a model.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
MODE="${1:-frontend}"
ASSETS="$HERE/assets"

environment() {
  {
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "uname: $(uname -a)"
    echo "cpu: $(sysctl -n machdep.cpu.brand_string 2>/dev/null || grep -m1 'model name' /proc/cpuinfo 2>/dev/null)"
    echo "cores: $(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null)"
    echo "os: $(sw_vers 2>/dev/null | tr '\n' ' ' || true)"
    echo "node: $(node -v 2>/dev/null)"
    echo "load: $(uptime)"
    echo "commit: $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null)"
  } > "$1"
}

if [ "$MODE" = "backend" ]; then
  OUT="${PERF_OUT:-$HERE/.out/backend}"
  mkdir -p "$OUT"
  environment "$OUT/environment.txt"
  cd "$ROOT/src-tauri" || exit 1
  # shellcheck disable=SC2086
  PERF_BOOKS="$ASSETS/books" cargo test --release --lib ${PERF_CARGO_FLAGS---all-features} perf_ -- \
    --ignored --nocapture --test-threads=1 > "$OUT/backend-raw.txt" 2>&1
  status=$?
  grep -E "^PERF|^test |^test result|^error|panicked" "$OUT/backend-raw.txt" > "$OUT/backend.txt"
  echo "backend exit=$status, results in $OUT/backend.txt"
  exit $status
fi

ENGINE="${PERF_BROWSER:-chromium}"
OUT="${PERF_OUT:-$HERE/.out/$ENGINE}"
DIST="$HERE/.out/harness-dist"
mkdir -p "$OUT"
[ -n "${PW_DIR:-}" ] && export NODE_PATH="$PW_DIR/node_modules${NODE_PATH:+:$NODE_PATH}"
export PERF_BROWSER="$ENGINE"

if [ ! -f "$DIST/index.html" ]; then
  echo "building the harness (production build)…"
  (cd "$ROOT" && npx vite build --config vite.config.harness.ts --outDir "$DIST" --emptyOutDir) > "$OUT/harness-build.txt" 2>&1 \
    || { echo "harness build failed:"; tail -20 "$OUT/harness-build.txt"; exit 1; }
fi

environment "$OUT/environment.txt"
cd "$HERE" || exit 1
node -e 'const { chromium, ENGINE } = require("./lib.cjs"); chromium.launch().then(async (b) => { console.log(`browser: ${ENGINE} ${b.version()}`); await b.close(); process.exit(0); }).catch((e) => { console.error(String(e)); process.exit(1); });' \
  >> "$OUT/environment.txt" 2>&1 || { echo "the browser did not launch:"; cat "$OUT/environment.txt"; exit 1; }

run() {
  local name="$1"; shift
  local started; started=$(date +%s)
  node "$@" > "$OUT/$name.txt" 2>&1
  echo "$name exit=$? $(( $(date +%s) - started ))s"
}

BIG="$ASSETS/pride-big.epub"
BLEAK="$ASSETS/books/charles-dickens_bleak-house.epub"
PRIDE="$ASSETS/books/jane-austen_pride-and-prejudice.epub"

run live-ranges        live-ranges.cjs     "$DIST" "$BIG"
run mark-unit-costs    mark-unit-costs.cjs "$DIST" "$BIG"
run marks-ordinary-300 marks.cjs "$DIST" "$BLEAK" 30 500 300 big
run marks-huge-none    marks.cjs "$DIST" "$BIG" 0 0 0 big
run marks-huge-vocab   marks.cjs "$DIST" "$BIG" 80 1500 0 big
run marks-huge-300     marks.cjs "$DIST" "$BIG" 30 500 300 big
run marks-huge-1000    marks.cjs "$DIST" "$BIG" 0 0 1000 big
run shelf-full         shelf.cjs "$DIST" "$ASSETS/cover-full.jpg" 300 full
run shelf-thumb        shelf.cjs "$DIST" "$ASSETS/cover-thumb.jpg" 300 thumb
run open               open.cjs  "$DIST" "$PRIDE" - 12
run card               card.cjs  "$DIST" "$BLEAK"
run switch             switch.cjs "$DIST" "$PRIDE"
echo "load after: $(uptime)" >> "$OUT/environment.txt"
echo "results in $OUT"
