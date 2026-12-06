#!/bin/bash
# Fetch the five public-domain books the perf probes read, into <dir> (default
# scripts/perf/.assets/books). A book already there is kept, so a cache restore
# costs nothing. Used by scripts/perf/run.sh and by .github/actions/test-assets.
#
#   scripts/perf/fetch-assets.sh [dir]
#
# Sources, in order: this repository's own pre-release `test-assets-v1` (same bytes,
# sha256-checked; needs `gh` signed in or GH_TOKEN, skipped quietly otherwise),
# then Standard Ebooks, then the pinned commit below. Standard Ebooks began
# serving non-zip pages to CI runners on 2026-12-03, which is why the release
# comes first. Where Standard Ebooks is unreachable (some sandboxes only
# allow GitHub), the copies from 2026-12-01 kept on this repo's measurement commit
# fe07437 are used instead: the same bytes the review's reference numbers came from.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DIR="${1:-$HERE/.assets/books}"
RELEASE_TAG=test-assets-v1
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

# sha256 of each file in release $RELEASE_TAG (the 2026-12-01 copies).
release_sha() {
  case "$1" in
    charles-dickens_bleak-house.epub) echo 30b80592542cc5e1208dbba62bce4492faae2fd5a06450fca45bd518575e8fef ;;
    f-scott-fitzgerald_the-great-gatsby.epub) echo 6cadc9963a41f0f46efe740442683f49e69a9203109ca0855db487900e86cabc ;;
    herman-melville_moby-dick.epub) echo 7c6ce9caed12bb4e0f3141dd6081ebc02ab359cf4bc20145993f5156a3e8cd91 ;;
    jane-austen_pride-and-prejudice.epub) echo 89afc9fecab961cd3bddfbdbf946d4acca5496bf575329f6c6770b7b4424bee9 ;;
    leo-tolstoy_war-and-peace_louise-maude_aylmer-maude.epub) echo b10009846884092022cab37031c7e0cc70ba2d176acc91a840745ec93e9f70ae ;;
  esac
}
sha256_of() { if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d' ' -f1; }

from_release() {
  local name="$1" out="$2" tmp
  command -v gh >/dev/null || return 1
  tmp="$(mktemp -d)"
  gh release download "$RELEASE_TAG" --repo "${GITHUB_REPOSITORY:-OA-Creation/lantern}" -p "$name" -D "$tmp" --clobber >/dev/null 2>&1 \
    && is_zip "$tmp/$name" && [ "$(sha256_of "$tmp/$name")" = "$(release_sha "$name")" ] && mv "$tmp/$name" "$out"
  local rc=$?; rm -rf "$tmp"; return $rc
}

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
  if from_release "$name" "$out.part"; then
    mv "$out.part" "$out"
    echo "fetched $name (release $RELEASE_TAG)"
  elif curl -fsSL --retry 3 -A "Mozilla/5.0" -o "$out.part" \
      "https://standardebooks.org/ebooks/$book/downloads/$name?source=download" && is_zip "$out.part"; then
    mv "$out.part" "$out"
    echo "fetched $name (standardebooks.org)"
  elif from_pinned_commit "$name" "$out.part" && is_zip "$out.part"; then
    mv "$out.part" "$out"
    echo "fetched $name (pinned copy, $PINNED_COMMIT)"
  else
    rm -f "$out.part"
    echo "could not fetch $name" >&2
    exit 1
  fi
done
