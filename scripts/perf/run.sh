#!/bin/bash
# Runs the perf probes and writes one log per probe.
#
#   scripts/perf/run.sh frontend    needs `npm ci`, python3 and Playwright (see README.md)
#   scripts/perf/run.sh backend     needs the Rust toolchain
#   scripts/perf/run.sh compare <before-ref> [frontend|backend|all]
#        builds <before-ref> and the working tree, then runs them in turn,
#        before / after / before / after …, PERF_RUNS times each, so a machine that
#        speeds up or slows down part way through affects both sides alike.
#        Finishes with the summary table (scripts/perf/summary.mjs).
#
# Environment:
#   PERF_BROWSER  chromium (default) | webkit
#   PERF_CHROME   a Chrome executable to drive instead of Playwright's bundled Chromium
#   PW_DIR        a directory holding node_modules/playwright, when Playwright is not
#                 already reachable through NODE_PATH
#   PERF_ASSETS   where the downloaded books live (default scripts/perf/.assets);
#                 books go in $PERF_ASSETS/books, the merged big-chapter book next to it
#   PERF_OUT      where the logs go (default scripts/perf/.out/<engine>, .out/backend,
#                 or .out/compare)
#   PERF_SCALE    default | large. large: 3,000-book shelf, 5,000-word vocabulary,
#                 a 150,000-row sync snapshot, 150,000 sync events (over several peer
#                 logs), a 200-book import. Default stays what CI runs.
#   PERF_PROBES   frontend probes to run, by log name (e.g. "marks-huge-300 open");
#                 default all
#   PERF_RUNS     compare: runs per side (default 5)
#   PERF_DIST     frontend: an already built harness to measure instead of building one
#   PERF_CARGO_FLAGS  cargo feature flags for the backend probe (default --all-features)
#
# The harness is built once into scripts/perf/.out/harness-dist. After changing
# page code, delete that directory or the probes keep measuring the old build.
# (compare always builds both sides afresh.)
#
# Nothing here opens an application window, reads a real library, or calls a model.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
MODE="${1:-frontend}"
ASSETS="${PERF_ASSETS:-$HERE/.assets}"
BOOKS="$ASSETS/books"
BIG="$ASSETS/pride-big.epub"
COVERS="$HERE/assets"
SCALE="${PERF_SCALE:-default}"
CARGO_FLAGS="${PERF_CARGO_FLAGS---all-features}"

"$HERE/fetch-assets.sh" "$BOOKS" || exit 1

if [ "$SCALE" = large ]; then
  SHELF_BOOKS=3000
  export PERF_SYNC_EVENTS="${PERF_SYNC_EVENTS:-5000,15000,150000}"
  export PERF_IMPORT_BOOKS="${PERF_IMPORT_BOOKS:-200}"
  export PERF_SNAPSHOT_ROWS="${PERF_SNAPSHOT_ROWS:-150000}"
else
  SHELF_BOOKS=300
fi

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-12; }

environment() { # <file> [<tree>]
  {
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "uname: $(uname -a)"
    echo "cpu: $(sysctl -n machdep.cpu.brand_string 2>/dev/null || grep -m1 'model name' /proc/cpuinfo 2>/dev/null)"
    echo "cores: $(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null)"
    echo "os: $(sw_vers 2>/dev/null | tr '\n' ' ' || true)"
    echo "node: $(node -v 2>/dev/null)"
    echo "load: $(uptime)"
    echo "commit: $(git -C "${2:-$ROOT}" rev-parse --short HEAD 2>/dev/null)$(git -C "${2:-$ROOT}" diff --quiet HEAD 2>/dev/null || echo "+changes")"
    echo "scale: $SCALE"
    for f in "$BOOKS"/*.epub "$BIG"; do [ -f "$f" ] && echo "asset: $(basename "$f") sha256:$(sha "$f")"; done
  } > "$1"
}

# ---- backend ---------------------------------------------------------------

# Prints the path of the release test binary of <tree>/src-tauri, building it.
build_backend() { # <tree> <target-dir>
  (cd "$1/src-tauri" && CARGO_TARGET_DIR="$2" cargo test --release --lib $CARGO_FLAGS --no-run --message-format=json 2>/dev/null) \
    | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const exe=s.split("\n").filter(Boolean).map((l)=>{try{return JSON.parse(l)}catch{return {}}}).filter((m)=>m.reason==="compiler-artifact"&&m.executable&&m.profile&&m.profile.test).map((m)=>m.executable).pop();if(!exe)process.exit(1);console.log(exe)})'
}

run_backend() { # <test-binary> <tree> <out>
  mkdir -p "$3"
  [ -f "$3/environment.txt" ] || environment "$3/environment.txt" "$2"
  (cd "$2/src-tauri" && PERF_BOOKS="$BOOKS" "$1" perf_ --ignored --nocapture --test-threads=1) > "$3/backend-raw.txt" 2>&1
  local status=$?
  grep -E "^PERF|^test |^test result|^error|panicked" "$3/backend-raw.txt" > "$3/backend.txt"
  echo "backend exit=$status ($3)"
  return $status
}

if [ "$MODE" = "backend" ]; then
  OUT="${PERF_OUT:-$HERE/.out/backend}"
  echo "building the backend probes (release)…"
  BIN="$(build_backend "$ROOT" "$ROOT/src-tauri/target")" || { echo "backend build failed; run: cd src-tauri && cargo test --release --lib $CARGO_FLAGS --no-run"; exit 1; }
  rm -f "$OUT/environment.txt"
  run_backend "$BIN" "$ROOT" "$OUT"
  exit $?
fi

# ---- frontend --------------------------------------------------------------

# The "huge chapters" book: Pride and Prejudice merged into ~256 KB sections, the
# shape Calibre conversions and single-file EPUBs have.
if [ ! -s "$BIG" ]; then
  python3 "$HERE/merge.py" "$BOOKS/jane-austen_pride-and-prejudice.epub" "$BIG" 260000 > /dev/null \
    || { echo "could not build $BIG"; exit 1; }
fi

ENGINE="${PERF_BROWSER:-chromium}"
[ -n "${PW_DIR:-}" ] && export NODE_PATH="$PW_DIR/node_modules${NODE_PATH:+:$NODE_PATH}"
export PERF_BROWSER="$ENGINE"

build_harness() { # <tree> <dist> <log>
  echo "building the harness (production build) from $1…"
  (cd "$1" && npx vite build --config vite.config.harness.ts --outDir "$2" --emptyOutDir) > "$3" 2>&1 \
    || { echo "harness build failed:"; tail -20 "$3"; return 1; }
}

check_browser() { # <environment file>
  (cd "$HERE" && node -e 'const { launch, ENGINE } = require("./lib.cjs"); launch().then(async (b) => { console.log(`browser: ${ENGINE} ${b.version()}`); await b.close(); process.exit(0); }).catch((e) => { console.error(String(e)); process.exit(1); });') \
    >> "$1" 2>&1 || { echo "the browser did not launch:"; cat "$1"; return 1; }
}

failed=0
run_frontend() { # <dist> <out> [<tree>]
  local DIST="$1" OUT="$2"
  mkdir -p "$OUT"
  environment "$OUT/environment.txt" "${3:-$ROOT}"
  check_browser "$OUT/environment.txt" || return 1
  local BLEAK="$BOOKS/charles-dickens_bleak-house.epub"
  local PRIDE="$BOOKS/jane-austen_pride-and-prejudice.epub"
  run() {
    local name="$1"; shift
    if [ -n "${PERF_PROBES:-}" ] && ! [[ " $PERF_PROBES " == *" $name "* ]]; then return 0; fi
    local started; started=$(date +%s)
    (cd "$HERE" && node "$@") > "$OUT/$name.txt" 2>&1
    local status=$?
    [ $status -eq 0 ] || [ -n "${REPORT_ONLY:-}" ] || failed=1
    echo "$name exit=$status $(( $(date +%s) - started ))s"
  }
  run live-ranges        live-ranges.cjs     "$DIST" "$BIG"
  run mark-unit-costs    mark-unit-costs.cjs "$DIST" "$BIG"
  run marks-ordinary-300 marks.cjs "$DIST" "$BLEAK" ordinary-300
  run marks-huge-none    marks.cjs "$DIST" "$BIG" huge-none
  run marks-huge-vocab   marks.cjs "$DIST" "$BIG" huge-vocab
  run marks-huge-300     marks.cjs "$DIST" "$BIG" huge-300
  run marks-huge-1000    marks.cjs "$DIST" "$BIG" huge-1000
  [ "$SCALE" = large ] && run marks-huge-vocab-5000 marks.cjs "$DIST" "$BIG" huge-vocab-5000
  # Reported, not gating, until the gloss underline difference after a whole
  # reinstall is fixed (package 5): exit 1 means a difference beyond screen boundaries.
  run marks-equivalence  marks-equivalence.cjs "$DIST" "$BIG"
  # Inline originals stay at 300 books at any scale: 3,000 would be ~2 GB of JSON.
  run shelf-full         shelf.cjs "$DIST" "$COVERS/cover-full.jpg" 300 full
  run shelf-thumb        shelf.cjs "$DIST" "$COVERS/cover-thumb.jpg" "$SHELF_BOOKS" thumb
  run shelf-file         shelf.cjs "$DIST" "$COVERS/cover-thumb.jpg" "$SHELF_BOOKS" file
  run open               open.cjs  "$DIST" "$PRIDE" - 12
  # The same open with every reading aid off, and with the AI aids' caches full
  # (budgets.mjs counts each aid's commands apart from the base).
  run open-aids-off      open.cjs  "$DIST" "$PRIDE" - 0 off
  run open-aids-cached   open.cjs  "$DIST" "$PRIDE" - 0 cached
  run card               card.cjs  "$DIST" "$BLEAK"
  run switch             switch.cjs "$DIST" "$PRIDE"
  echo "load after: $(uptime)" >> "$OUT/environment.txt"
}

if [ "$MODE" = "frontend" ]; then
  OUT="${PERF_OUT:-$HERE/.out/$ENGINE}"
  DIST="${PERF_DIST:-$HERE/.out/harness-dist}"
  mkdir -p "$OUT"
  if [ ! -f "$DIST/index.html" ]; then build_harness "$ROOT" "$DIST" "$OUT/harness-build.txt" || exit 1; fi
  run_frontend "$DIST" "$OUT"
  node "$HERE/budgets.mjs" "$OUT" | tee "$OUT/budgets.txt"
  [ "${PIPESTATUS[0]}" -eq 0 ] || failed=1
  echo "results in $OUT"
  exit $failed
fi

# ---- compare ---------------------------------------------------------------

if [ "$MODE" = "compare" ]; then
  REF="${2:-}"
  WHAT="${3:-frontend}"
  [ -n "$REF" ] || { echo "usage: run.sh compare <before-ref> [frontend|backend|all]"; exit 2; }
  RUNS="${PERF_RUNS:-5}"
  OUT="${PERF_OUT:-$HERE/.out/compare}"
  TREE="$HERE/.out/before-tree"
  mkdir -p "$OUT"
  git -C "$ROOT" worktree remove --force "$TREE" 2>/dev/null; rm -rf "$TREE"
  git -C "$ROOT" worktree add --detach "$TREE" "$REF" > /dev/null || exit 1
  echo "before: $REF ($(git -C "$TREE" rev-parse --short HEAD)); after: working tree ($(git -C "$ROOT" rev-parse --short HEAD))"

  if [ "$WHAT" != backend ]; then
    # Same lock file: share node_modules instead of installing a second copy.
    if cmp -s "$ROOT/package-lock.json" "$TREE/package-lock.json"; then ln -s "$ROOT/node_modules" "$TREE/node_modules"
    else (cd "$TREE" && npm ci --no-audit --no-fund > "$OUT/npm-before.txt" 2>&1) || { echo "npm ci failed for $REF"; exit 1; }; fi
    build_harness "$TREE" "$OUT/dist-before" "$OUT/build-before.txt" || exit 1
    build_harness "$ROOT" "$OUT/dist-after" "$OUT/build-after.txt" || exit 1
  fi
  if [ "$WHAT" != frontend ]; then
    echo "building the backend probes (release) for both sides…"
    BIN_BEFORE="$(build_backend "$TREE" "$HERE/.out/target-before")" || { echo "backend build failed for $REF"; exit 1; }
    BIN_AFTER="$(build_backend "$ROOT" "$ROOT/src-tauri/target")" || { echo "backend build failed for the working tree"; exit 1; }
  fi

  for i in $(seq 1 "$RUNS"); do
    echo "== run $i of $RUNS"
    if [ "$WHAT" != backend ]; then
      run_frontend "$OUT/dist-before" "$OUT/before/$i" "$TREE"
      run_frontend "$OUT/dist-after" "$OUT/after/$i"
    fi
    if [ "$WHAT" != frontend ]; then
      run_backend "$BIN_BEFORE" "$TREE" "$OUT/before/$i" || failed=1
      run_backend "$BIN_AFTER" "$ROOT" "$OUT/after/$i" || failed=1
    fi
  done
  git -C "$ROOT" worktree remove --force "$TREE"
  node "$HERE/summary.mjs" "$OUT/before" "$OUT/after" | tee "$OUT/summary.md"
  echo "results in $OUT"
  exit $failed
fi

echo "unknown mode: $MODE (frontend | backend | compare)"
exit 2
