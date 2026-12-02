#!/bin/bash
# Fetch the five public-domain books the perf probes read, into <dir> (default
# scripts/perf/.assets/books). A book already there is kept, so a cache restore
# costs nothing. Used by scripts/perf/run.sh and by .github/actions/test-assets.
#
#   scripts/perf/fetch-assets.sh [dir]
#
# Source: Standard Ebooks. Where that host is unreachable (some sandboxes only
# allow GitHub), the copies from 2026-12-01 kept on this repo's measurement commit
# fe07437 are used instead: the same bytes the review's reference numbers came from.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DIR="${1:-$HERE/.assets/books}"
PINNED_COMMIT=fe07437
PINNED_BRANCH=claude/project-thread-p9zrww
mkdir -p "$DIR"

# <Standard Ebooks path> — the file name is the path with "/" turned into "_".
BOOKS=(
  charles-dickens/bleak-house
  f-scott-fitzgerald/the-great-gatsby
  herman-melville/moby-dick
  jane-austen/pride-and-prejudice
  leo-tolstoy/war-and-peace/louise-maude_aylmer-maude
)

is_zip() { [ -s "$1" ] && [ "$(head -c 2 "$1")" = "PK" ]; }

from_pinned_commit() {
  local name="$1" out="$2"
  git -C "$ROOT" cat-file -e "$PINNED_COMMIT^{commit}" 2>/dev/null \
    || git -C "$ROOT" fetch -q origin "$PINNED_BRANCH" 2>/dev/null || return 1
  git -C "$ROOT" show "$PINNED_COMMIT:scripts/perf/assets/books/$name" > "$out" 2>/dev/null
}

for book in "${BOOKS[@]}"; do
  name="${book//\//_}.epub"
  out="$DIR/$name"
  is_zip "$out" && continue
  if curl -fsSL --retry 3 -A "Mozilla/5.0" -o "$out.part" \
      "https://standardebooks.org/ebooks/$book/downloads/$name?source=download" && is_zip "$out.part"; then
    mv "$out.part" "$out"
    echo "fetched $name"
  elif from_pinned_commit "$name" "$out.part" && is_zip "$out.part"; then
    mv "$out.part" "$out"
    echo "fetched $name (pinned copy, $PINNED_COMMIT)"
  else
    rm -f "$out.part"
    echo "could not fetch $name" >&2
    exit 1
  fi
done
