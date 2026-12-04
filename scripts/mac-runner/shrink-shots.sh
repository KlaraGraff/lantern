#!/bin/bash
# Halve retina screenshots before a job prints and uploads them.
#
# maple's Mac has a retina screen, so a full-screen `screencapture` is 4–7 MB
# where GitHub's Mac gives well under 1 MB. A job with a few dozen of them then
# pushes hundreds of MB through the log and the artifact upload, which stalls
# ("Upload progress stalled") and leaves the runner busy long after the test
# ended. Anything wider than 2000 px is scaled to fit 1600; the rest is left alone.
#
#   shrink-shots.sh <dir>
set -u
DIR=${1:?usage: shrink-shots.sh <dir>}
[ -d "$DIR" ] || exit 0
command -v sips >/dev/null 2>&1 || exit 0
n=0
for f in "$DIR"/*.png; do
  [ -f "$f" ] || continue
  w=$(sips -g pixelWidth "$f" 2>/dev/null | awk '/pixelWidth/ {print $2}')
  case "$w" in '' | *[!0-9]*) continue ;; esac
  [ "$w" -gt 2000 ] || continue
  sips -Z 1600 "$f" >/dev/null 2>&1 && n=$((n + 1))
done
echo "shrink-shots: scaled $n screenshot(s) in $DIR; $(du -sh "$DIR" 2>/dev/null | cut -f1) to upload"
exit 0
