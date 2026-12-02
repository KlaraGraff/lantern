# Shared screenshot checks for the macOS real-window scripts. Source it, set
# `fail` (a function taking a message) first, then:
#
#   shot_check <png> [--unique]
#
# A screenshot only counts when it is a real picture of something:
#   - the file exists and is a PNG of a plausible size. `screencapture`
#     exits 0 and writes a blank or wallpaper-only picture when the terminal
#     lacks Screen Recording permission, so its exit status proves nothing;
#   - with --unique, no earlier shot of this run is byte-for-byte the same.
#     A page command that did not change the page, or a permission-starved
#     capture that shows the same wallpaper twice, repeats a picture. Shots
#     that are meant to match (a page before and after a no-op) must not use
#     --unique.
SHOT_MIN_BYTES=${SHOT_MIN_BYTES:-8000}
SHOT_SEEN=""

shot_check() {
  local file=$1 unique=${2:-}
  if [ ! -s "$file" ]; then
    fail "$(basename "$file"): no screenshot was written"
    return 1
  fi
  if [ "$(head -c 8 "$file" | od -An -tx1 | tr -d ' \n')" != "89504e470d0a1a0a" ]; then
    fail "$(basename "$file"): not a PNG"
    return 1
  fi
  local bytes
  bytes=$(wc -c <"$file" | tr -d ' ')
  if [ "$bytes" -lt "$SHOT_MIN_BYTES" ]; then
    fail "$(basename "$file"): only $bytes bytes, the screen was blank (Screen Recording permission?)"
    return 1
  fi
  if [ "$unique" = "--unique" ]; then
    local sum
    sum=$(shasum "$file" | cut -d' ' -f1)
    case " $SHOT_SEEN " in
      *" $sum "*)
        fail "$(basename "$file"): identical to an earlier shot, so the page did not change"
        return 1 ;;
    esac
    SHOT_SEEN="$SHOT_SEEN $sum"
  fi
}
