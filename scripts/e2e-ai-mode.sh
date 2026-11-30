# Sourced by scripts/e2e-weave-macos.sh and scripts/e2e-pregloss-macos.sh:
# which AI service a real-app run talks to.
#
# By default it is the stand-in service (scripts/e2e-fake-ai.mjs): fixed
# answers, no model, no key. With LANTERN_E2E_ANTHROPIC_API_KEY set, the run
# is a real-model run instead: scripts/e2e-real-ai-relay.mjs answers on the
# same port and forwards to the real model. The app keeps its keyless LM
# Studio profile pointed at 127.0.0.1, so the key never reaches the app, its
# database or the keychain:
#   - e2e_ai_mode moves the key into a shell variable that is not exported
#     and unsets the environment variable, so nothing started after it (the
#     seeding, the app) inherits it; only the relay gets it, in its own
#     environment, never on a command line;
#   - screenshots take the app's window only, never the whole screen;
#   - e2e_ai_finish deletes the throwaway HOME and work dir and fails the run
#     if the key turns up in any file of the out dir (naming the file, never
#     printing the key).
# Kept to bash 3.2, the one macOS ships.

E2E_REAL=0
E2E_KEY=

# Reads (and unsets) LANTERN_E2E_ANTHROPIC_API_KEY; sets E2E_REAL.
e2e_ai_mode() {
  E2E_KEY=${LANTERN_E2E_ANTHROPIC_API_KEY:-}
  unset LANTERN_E2E_ANTHROPIC_API_KEY
  if [ -n "$E2E_KEY" ]; then
    E2E_REAL=1
    echo "e2e: real-model run: the app's AI requests go to the real model through scripts/e2e-real-ai-relay.mjs"
  else
    E2E_REAL=0
  fi
}

# e2e_ai_start <repo-root> <port> <out-dir> <work-dir>: starts the service in
# the background; sets AI_PID.
e2e_ai_start() {
  if [ "$E2E_REAL" = 1 ]; then
    LANTERN_E2E_ANTHROPIC_API_KEY="$E2E_KEY" node "$1/scripts/e2e-real-ai-relay.mjs" "$2" "$3/relay-requests.log" >"$4/relay.out" 2>&1 &
  else
    node "$1/scripts/e2e-fake-ai.mjs" "$2" "$3/fake-ai-requests.log" >"$4/fake-ai.out" 2>&1 &
  fi
  AI_PID=$!
}

# e2e_ai_phase <seeding test>: the seeding test this run uses, the
# `…_real_phase` twin of `…_phase` in a real-model run.
e2e_ai_phase() {
  if [ "$E2E_REAL" = 1 ]; then
    echo "${1%_phase}_real_phase"
  else
    echo "$1"
  fi
}

# e2e_ai_deadline <seconds>: how long the driver gets; the real model is
# slower, so a real-model run gets three times as long.
e2e_ai_deadline() {
  if [ "$E2E_REAL" = 1 ]; then
    echo $(($1 * 3))
  else
    echo "$1"
  fi
}

# e2e_ai_shot <file> <app-pid>: a screenshot. In a real-model run only the
# app's front window is taken, so a terminal behind it never ends up in a
# picture; with no window to take, no picture.
e2e_ai_shot() {
  if [ "$E2E_REAL" != 1 ]; then
    screencapture -x "$1"
    return
  fi
  local bounds
  bounds=$(osascript -e "tell application \"System Events\" to tell (first process whose unix id is $2) to get {position, size} of front window" 2>/dev/null | tr -d ' ')
  case "$bounds" in
    *,*,*,*) screencapture -x -R"$bounds" "$1" ;;
    *)
      echo "e2e: no app window to take for $(basename "$1"); skipped rather than taking the whole screen"
      return 1
      ;;
  esac
}

# e2e_ai_key_found <dir>: whether the key is in any file under <dir>; names
# the files, never the key. The key goes to grep as a pattern file, not on
# its command line.
e2e_ai_key_found() {
  [ "$E2E_REAL" = 1 ] && [ -n "$E2E_KEY" ] || return 1
  local found
  found=$(grep -rlF -f <(printf '%s\n' "$E2E_KEY") "$1" 2>/dev/null || true)
  [ -n "$found" ] || return 1
  echo "e2e: FAIL: the API key appears in these files (delete them, and revoke the key):" >&2
  echo "$found" >&2
  return 0
}

# e2e_ai_finish <out-dir> <work-dir>: after a real-model run, success or not,
# deletes the throwaway HOME and work dir and checks the out dir for the key.
# Returns 1 when the key was found.
e2e_ai_finish() {
  [ "$E2E_REAL" = 1 ] || return 0
  rm -rf "$2"
  if e2e_ai_key_found "$1"; then
    return 1
  fi
  echo "e2e: key check passed: the API key is in no file of $1"
}
