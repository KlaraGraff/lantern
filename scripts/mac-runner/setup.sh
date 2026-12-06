#!/bin/bash
# Self-hosted macOS runners on maple's Mac, two per repository (a build lane and
# a window lane), all inside one separate standard account.
#
# Run as maple (an admin), never with sudo. REPO is owner/name; with none given
# the command acts on every repository already installed (install: lantern).
#   bash setup.sh install [REPO...]   # asks for your Mac password once
#   bash setup.sh start   [REPO...]   # that repo's Mac jobs come to this Mac; with no
#                                     # REPO: refresh scripts, self-check, routes untouched
#   bash setup.sh stop    [REPO...]   # that repo's Mac jobs go back to GitHub's Macs
#   bash setup.sh status
#   bash setup.sh limits [builds=N] [slots=N] [cores=half|all|N] [busy=PCT|off] [typing=PCT|off] [first=repo,repo|none]
#                                     # how much the Mac takes on; alone: show them
#   bash setup.sh uninstall [REPO...] # unregister; with no REPO, can delete the account
#
# What it sets up (lantern's docs/guide/mac-runner.md has the why):
# - a separate standard account `macci` (not an admin) that owns the
#   runners, so jobs cannot read maple's files; maple's home is closed;
# - for each repository, two runners registered to that repository only:
#     window lane  labels `<name>-mac-window`, `<name>-mac` (the label from
#                  before lanes, so nothing has to change on the same day) and
#                  `maple-mac`: real windows, UI tests, the simulator;
#     build lane   labels `<name>-mac-build` and `maple-mac-build`: compiling,
#                  unit tests, anything that opens no window;
# - for each runner, a root-owned guard (guard.sh) that fails any job that is
#   not that repository's own (fork pull requests above all) before its first
#   step, and gives each job its place on the Mac: at most `slots` jobs at a
#   time (2), at most one of them in the window lane, repositories taking
#   turns, fewer while maple is at the keyboard or the Mac is hot;
# - for each public repository, the setting that holds fork pull requests'
#   workflows until maple approves them;
# - the repository variable MAC_RUNNER (`self` / `hosted`), which the
#   workflows read to pick this Mac or GitHub's;
# - the runners start inside Terminal in macci's own login session, so
#   test windows open there and never on maple's screen;
# - Xcode UI tests can start there with nobody to click "allow": developer
#   mode on, macci in the `_developer` group, automation mode without a prompt;
# - a LaunchAgent in maple's account that keeps the Mac from sleeping while
#   it is on mains power, so the runners stay online;
# - /usr/local/bin/mac-ci-turn (turn.sh): run something heavy by hand in the
#   same queue, ahead of the jobs that are waiting (`--alone`: the whole Mac).
set -Eeuo pipefail
# Never stop without saying where: a command that fails outside an `if`/`||`
# ends the script, and without this it would end it silently.
trap 'printf "\n!! 脚本在第 %s 行意外停下（%s）。把这一行发给 Claude。\n" "$LINENO" "$BASH_COMMAND" >&2' ERR

CI_USER=macci
CI_HOME=/Users/$CI_USER
RUNNERS=$CI_HOME/runners
LIBEXEC=/usr/local/libexec/maple-mac-ci
LAUNCHER=$CI_HOME/mac-ci.command
AGENT=$CI_HOME/Library/LaunchAgents/dev.maple.macci.plist
HERE=$(cd "$(dirname "$0")" && pwd)
cd / # sudo -u macci cannot enter maple's home, so never run from there

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

need_maple() {
  [ "$(id -u)" != 0 ] || die "请用你自己的账户运行，不要加 sudo。"
  command -v gh >/dev/null || die "找不到 gh。"
  gh auth status >/dev/null 2>&1 || die "gh 没有登录。"
}

ci_uid() { id -u "$CI_USER" 2>/dev/null; }
slug() { echo "$1" | tr '/' '_'; }                       # OA-Creation/lantern -> OA-Creation_lantern
# A repository has one window runner and BUILDS build runners (1 to 4, the
# file $LIBEXEC/builds, `setup.sh limits builds=N`): two of its windowless
# jobs can only run side by side on two runners. The second and later ones are
# lanes `build2`, `build3`, ...: same labels, same guard rules as `build`.
ALL_LANES="window build build2 build3 build4"
BUILDS=$(cat "$LIBEXEC/builds" 2>/dev/null || echo 1)
case "$BUILDS" in [1-4]) ;; *) BUILDS=1 ;; esac
LANES=$(echo "$ALL_LANES" | cut -d' ' -f1-$((BUILDS + 1)))
lane_kind() { case "$1" in build*) echo build ;; *) echo window ;; esac; }
lane_n() { local n=${1#build}; echo "${n:-1}"; } # build -> 1, build2 -> 2
lane_sfx() { case "${1:-window}" in build*) echo ".$1" ;; esac; }
# The window lane keeps the directory, the runner name and the guard file each
# repository had before lanes, so that runner is not registered again.
dir_of() { echo "$RUNNERS/$(slug "$1")$(lane_sfx "${2:-}")"; }       # repo [lane]
guard_of() { echo "$LIBEXEC/guard-$(slug "$1")$(lane_sfx "${2:-}").sh"; }
runner_name() { # build -> ...-build, build2 -> ...-build-2
  local s=
  case "${2:-window}" in build) s=-build ;; build*) s=-build-$(lane_n "$2") ;; esac
  echo "$(scutil --get LocalHostName)-$(label_of "$1")$s"
}
lane_word() { case "$1" in build) echo 并行道 ;; build*) echo "并行道 $(lane_n "$1")" ;; *) echo 窗口道 ;; esac; }
label_of() { echo "${1#*/}" | tr '[:upper:]' '[:lower:]' | tr '_' '-'; } # XL_Translator -> xl-translator
installed_repos() { { sudo find "$RUNNERS" -mindepth 2 -maxdepth 2 -name .repo -exec cat {} \; 2>/dev/null || true; } | sort -u; }
runner_count() { { sudo find "$RUNNERS" -mindepth 2 -maxdepth 2 -name .runner 2>/dev/null || true; } | wc -l | tr -d ' '; }
# pgrep does not see processes in another user's login session; ps does.
ci_ps() { ps -axo user=,pid=,command= | awk -v u="$CI_USER" '$1 == u'; }
listener_pids() { ci_ps | awk '/Runner\.Listener/ { print $2 }'; }
worker_pids() { ci_ps | awk '/Runner\.Worker/ { print $2 }'; }
any_listener() { [ -n "$(listener_pids)" ]; }
# Prints nothing, and still succeeds, when that runner is not up: under
# `set -e -o pipefail` a grep that finds nothing would otherwise end the caller
# (and macOS's bash 3.2 runs the ERR trap for it even inside `[ -n "$(...)" ]`).
listener_of() { ci_ps | grep -F "$(dir_of "$1" "${2:-window}")/bin/Runner.Listener" | awk '{ print $2 }' | head -1 || true; }
runsh_pids() { ci_ps | awk '/run(-helper)?\.sh/ { print $2 }'; }
count_words() { echo $#; }
guard_pids() { ci_ps | awk '/maple-mac-ci\/guard-/ { print $2 }'; }
# A cancelled job can leave its guard waiting with no worker above it (parent
# 1). An old guard in that state would take the lock and never free it.
kill_orphan_guards() {
  local p
  p=$(ps -axo user=,pid=,ppid=,command= | awk -v u="$CI_USER" '$1 == u && $3 == 1 && /maple-mac-ci\/guard-/ { print $2 }')
  [ -z "$p" ] && return 0
  sudo kill -KILL $p 2>/dev/null || true
  echo "  清掉了 $(count_words $p) 个被取消的检查留下的排队进程"
}
# The listener ignores SIGINT when it has no terminal, so: stop run.sh (which
# would restart it), ask the listener to quit, and kill it if it lingers. A
# worker left behind would keep the one-job lock and its test window.
stop_listeners() {
  local p i
  p=$(runsh_pids); [ -z "$p" ] || sudo kill -TERM $p 2>/dev/null || true
  p=$(listener_pids); [ -z "$p" ] || sudo kill -TERM $p 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do
    any_listener || break
    printf '  等运行器退出…（%s/10）\n' "$i"
    sleep 2
  done
  p="$(listener_pids) $(worker_pids) $(guard_pids)"
  [ -z "${p// /}" ] || sudo kill -KILL $p 2>/dev/null || true
  sleep 1
}
# guard.sh keeps a place per running job in STATE (hold.<worker pid>) and
# clears dead ones itself. LOCK is the one lock of the first guard, which jobs
# that started under it may still hold.
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
is_worker() { case "$(ps -o command= -p "$1" 2>/dev/null)" in *Runner.Worker*) return 0 ;; esac; return 1; }
lock_repo() { sudo cat "$LOCK/owner" 2>/dev/null | awk '{ print $2 }'; }
lock_is_dead() {
  local repo pid w
  sudo test -d "$LOCK" || return 1
  pid=$(sudo cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$pid" ]; then
    if is_worker "$pid"; then return 1; else return 0; fi
  fi
  repo=$(lock_repo)
  [ -n "$repo" ] || return 1
  # No pid on record (the first guard wrote it): the lock is live only if that
  # repository has a worker that is past its guard, i.e. actually running a job.
  for w in $(ci_ps | grep -F "$(slug "$repo")" | awk '/Runner\.Worker/ { print $2 }' || true); do
    ps -axo ppid=,command= | awk -v w="$w" '$1 == w && /maple-mac-ci\/guard-/ { found = 1 } END { exit !found }' || return 1
  done
  return 0
}
clear_dead_lock() {
  local d
  if lock_is_dead; then
    echo "  旧的那把锁被已经结束的检查占着（$(lock_repo)），已清掉"
    sudo rm -rf "$LOCK"
  fi
  for d in $(sudo sh -c "ls -d $STATE/hold.* $STATE/want.* $STATE/want-excl.* 2>/dev/null" || true); do
    case "${d##*.}" in
      u*) continue ;;
      L*) case "$(ps -o command= -p "${d##*.L}" 2>/dev/null)" in *mac-ci-turn*) continue ;; esac ;;
      *) is_worker "${d##*.}" && continue ;;
    esac
    echo "  清掉一个已经结束的检查留下的名额（$(sudo cat "$d/owner" 2>/dev/null || echo "${d##*.}")）"
    sudo rm -rf "$d"
  done
}
show_holders() { # one line per job that has a place on the Mac right now
  local d any= lane
  for d in $(sudo sh -c "ls -d $STATE/hold.* 2>/dev/null" || true); do
    any=1
    case "$(sudo cat "$d/mode" 2>/dev/null)" in
      build | shared) lane=并行道 ;;
      window) lane=窗口道 ;;
      *) lane=占整台 ;;
    esac
    echo "  ✓ 正在跑：$(sudo cat "$d/owner" 2>/dev/null | awk '{ print ($1 == "local") ? "本机手动运行（mac-ci-turn）" : $2 }')（${lane}）"
  done
  if sudo test -d "$LOCK" && ! sudo test -e "$LOCK/pid"; then
    any=1
    echo "  ✓ 正在跑（旧守门脚本下开始的）：$(lock_repo)"
  fi
  [ -n "$any" ] || echo "  ✓ Mac 现在空着，没有检查在跑"
  echo "  ✓ 上限：builds=$(cat "$LIBEXEC/builds" 2>/dev/null || echo 1) slots=$(cat "$LIBEXEC/slots" 2>/dev/null || echo 2) cores=$(cat "$LIBEXEC/cores" 2>/dev/null || echo half) busy=$(cat "$LIBEXEC/busy" 2>/dev/null || echo 67) typing=$(cat "$LIBEXEC/busy-typing" 2>/dev/null || echo 33) first=$(cat "$LIBEXEC/first" 2>/dev/null || echo lantern)（开窗口的始终最多 1 个；改：setup.sh limits）"
}

# Checksums of what a running runner has already read. When the job
# environment did not change, start leaves the runners (and any job in
# progress, in any repository) alone.
env_sum() {
  local r f l
  # Only runners that are up: one that is not running yet reads its files when
  # it starts, so adding it is no reason to restart the others.
  { for r in $(installed_repos); do
      for l in $ALL_LANES; do
        [ -n "$(listener_of "$r" "$l")" ] || continue
        for f in .env .path; do sudo cat "$(dir_of "$r" "$l")/$f" 2>/dev/null || true; done
      done
    done; } | shasum | cut -d' ' -f1
}
launcher_sum() { { sudo cat "$LAUNCHER" 2>/dev/null || true; } | shasum | cut -d' ' -f1; }

set_route() { # repo self|hosted
  gh variable set MAC_RUNNER --repo "$1" --body "$2" >/dev/null
  echo "  $1 的 Mac 检查现在走：$([ "$2" = self ] && echo '这台 Mac' || echo 'GitHub 的 Mac')"
}

make_account() {
  say "建普通账户 ${CI_USER}（不是管理员）"
  if ci_uid >/dev/null; then
    echo "  已存在，跳过。"
  else
    local pw1 pw2
    while :; do
      read -r -s -p "  给 $CI_USER 设一个登录密码（之后切换账户要用）：" pw1; echo
      read -r -s -p "  再输一次：" pw2; echo
      [ -n "$pw1" ] && [ "$pw1" = "$pw2" ] && break
      echo "  两次不一致或为空，重来。"
    done
    sudo sysadminctl -addUser "$CI_USER" -fullName "Mac CI" -home "$CI_HOME" -password "$pw1" 2>&1 | grep -v '^$' || true
    unset pw1 pw2
    sudo createhomedir -c -u "$CI_USER" >/dev/null
    ci_uid >/dev/null || die "账户没建成。"
  fi
  if dseditgroup -o checkmember -m "$CI_USER" admin >/dev/null 2>&1; then
    die "$CI_USER 在管理员组里，停止。"
  fi
  sudo -u "$CI_USER" mkdir -p "$RUNNERS"

  say "你的主目录改成只有你能进"
  chmod go-rwx "$HOME"
  ls -ld "$HOME"

  say "补工作流要用的工具"
  command -v xcodegen >/dev/null || brew install xcodegen
}

fetch_runner() { # -> path of a verified tarball in a world-readable /tmp dir
  local ver url tmp sha want
  ver=$(gh api repos/actions/runner/releases/latest --jq .tag_name | sed 's/^v//')
  url="https://github.com/actions/runner/releases/download/v$ver/actions-runner-osx-arm64-$ver.tar.gz"
  # Not $TMPDIR: macci cannot enter maple's private temp folder.
  tmp=$(mktemp -d /tmp/maple-mac-ci.XXXXXX)
  chmod 755 "$tmp"
  curl -fsSL "$url" -o "$tmp/runner.tgz"
  chmod 644 "$tmp/runner.tgz"
  want=$(gh api repos/actions/runner/releases/latest --jq .body |
    sed -n 's/.*BEGIN SHA osx-arm64 -->\([0-9a-f]\{64\}\)<!-- END SHA osx-arm64.*/\1/p' | head -1)
  sha=$(shasum -a 256 "$tmp/runner.tgz" | cut -d' ' -f1)
  if [ -n "$want" ]; then
    [ "$sha" = "$want" ] || die "下载的运行器校验不对（$sha ≠ ${want}），停止。"
    echo "  运行器 v${ver}，校验通过" >&2
  else
    echo "  运行器 v${ver}（发布说明里没找到校验值，已从 github.com 官方地址下载）" >&2
  fi
  echo "$tmp/runner.tgz"
}

# Jobs get the PATH the runner process starts with. run.sh (unlike the
# service wrapper) ignores .path, but the runner loads .env, so PATH goes in
# both. Homebrew's rustup keeps the rustc/cargo proxies in its opt/bin, which
# nothing links.
JOB_PATH="$CI_HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
write_path_file() { # runner dir
  echo "$JOB_PATH" | sudo -u "$CI_USER" tee "$1/.path" >/dev/null
  sudo -u "$CI_USER" touch "$1/.env"
  sudo -u "$CI_USER" sed -i '' '/^PATH=/d' "$1/.env"
  echo "PATH=$JOB_PATH" | sudo -u "$CI_USER" tee -a "$1/.env" >/dev/null
}

install_guard() { # repo — root-owned hook files, one guard per lane; jobs read them fresh each time
  local dir guard lane name id
  # The repository's current name and its number, which a rename or a transfer
  # does not change: the runner directory keeps the name it was installed
  # under, and GitHub redirects that name. No answer: the guard checks the name.
  name=$(gh api "repos/$1" --jq .full_name 2>/dev/null) || name=$1
  id=$(gh api "repos/$1" --jq .id 2>/dev/null) || id=
  [ -n "$name" ] || name=$1
  sudo mkdir -p "$LIBEXEC"
  # Replace by rename, never in place: bash reads a script as it runs, and
  # guards from jobs that are waiting right now still have the old file open.
  sudo cp "$HERE/release.sh" "$LIBEXEC/release.sh.new"
  sudo chown root:wheel "$LIBEXEC/release.sh.new"
  sudo chmod 755 "$LIBEXEC/release.sh.new"
  sudo mv -f "$LIBEXEC/release.sh.new" "$LIBEXEC/release.sh"
  # How many jobs may run at once on the whole Mac.
  sudo test -s "$LIBEXEC/slots" || echo 2 | sudo tee "$LIBEXEC/slots" >/dev/null
  for lane in $LANES; do
    dir=$(dir_of "$1" "$lane")
    sudo test -e "$dir/.runner" || continue
    guard=$(guard_of "$1" "$lane")
    sed -e "s|__REPO__|$name|" -e "s|__REPO_ID__|$id|" -e "s|__LANE__|$(lane_kind "$lane")|" "$HERE/guard.sh" | sudo tee "$guard.new" >/dev/null
    sudo chown root:wheel "$guard.new"
    sudo chmod 755 "$guard.new"
    sudo mv -f "$guard.new" "$guard"
    sudo -u "$CI_USER" touch "$dir/.env"
    sudo -u "$CI_USER" sed -i '' '/^ACTIONS_RUNNER_HOOK_JOB_/d' "$dir/.env"
    printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\nACTIONS_RUNNER_HOOK_JOB_COMPLETED=%s\n' "$guard" "$LIBEXEC/release.sh" |
      sudo -u "$CI_USER" tee -a "$dir/.env" >/dev/null
    echo "  守门脚本（$(lane_word "$lane")）：$guard"
  done
}

install_turn() { # mac-ci-turn: a place in the same queue for something run by hand
  sudo mkdir -p /usr/local/bin
  sudo cp "$HERE/turn.sh" /usr/local/bin/mac-ci-turn.new
  sudo chown root:wheel /usr/local/bin/mac-ci-turn.new
  sudo chmod 755 /usr/local/bin/mac-ci-turn.new
  sudo mv -f /usr/local/bin/mac-ci-turn.new /usr/local/bin/mac-ci-turn
  # The queue's directory: the guards (macci) and mac-ci-turn (maple) both write here.
  sudo mkdir -p "$STATE"
  sudo chown "$CI_USER" "$STATE"
  sudo chmod 1777 "$STATE"
  echo "  本机插队命令：/usr/local/bin/mac-ci-turn"
}

# With no job running nothing keeps the Mac awake, and it is set to sleep
# after a minute: the runners then go offline and jobs wait for nothing. A
# LaunchAgent in maple's own account holds `caffeinate -s`: no system sleep
# while on mains power (the display still sleeps; on battery it does nothing,
# and closing the lid still sleeps the Mac). It cannot stop the sleep macOS
# forces on an overheating Mac; the guards' load limits are there for that.
KEEPAWAKE=com.maple.mac-ci-keepawake
install_keepawake() {
  local plist="$HOME/Library/LaunchAgents/$KEEPAWAKE.plist" uid
  uid=$(id -u)
  if launchctl print "gui/$uid/$KEEPAWAKE" >/dev/null 2>&1; then
    echo "  防休眠已在运行（接电源时不自动睡眠）"
    return 0
  fi
  mkdir -p "$(dirname "$plist")"
  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$KEEPAWAKE</string>
  <key>ProgramArguments</key><array><string>/usr/bin/caffeinate</string><string>-s</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
PLIST
  if launchctl bootstrap "gui/$uid" "$plist" 2>/dev/null; then
    echo "  防休眠已装好：接电源时不自动睡眠（屏幕照常熄灭；合盖仍会睡眠）"
  else
    echo "  ✗ 防休眠没装成（launchctl bootstrap 失败）"
  fi
}

# Xcode UI tests (XCUITest) ask a person to allow debugging and UI automation.
# In the Mac CI account nobody is there to answer, and the test run gives up
# (exit 65 after about 90 s). These three settings are the ones Apple gives CI
# machines; each is checked first and left alone when already on. They let
# macci debug and drive the programs of its own session without being asked.
ui_tests_state() { # prints one word per setting: dev=on|off group=on|off auto=on|off|none
  local dev=off group=off auto=off out
  /usr/sbin/DevToolsSecurity -status 2>/dev/null | grep -qi 'enabled' && dev=on
  /usr/sbin/dseditgroup -o checkmember -m "$CI_USER" _developer 2>/dev/null | grep -q '^yes' && group=on
  if command -v automationmodetool >/dev/null 2>&1; then
    out=$(automationmodetool 2>&1 || true)
    echo "$out" | grep -qi 'DOES NOT REQUIRE' && auto=on
  else
    auto=none
  fi
  echo "dev=$dev group=$group auto=$auto"
}
allow_ui_tests() {
  local s
  s=$(ui_tests_state)
  case "$s" in *dev=off*)
    sudo /usr/sbin/DevToolsSecurity -enable >/dev/null 2>&1 || echo "  ✗ 没能打开开发者模式（DevToolsSecurity）" ;;
  esac
  case "$s" in *group=off*)
    sudo /usr/sbin/dseditgroup -o edit -a "$CI_USER" -t user _developer ||
      echo "  ✗ 没能把 $CI_USER 加进 _developer 组" ;;
  esac
  case "$s" in *auto=off*)
    # Not with sudo: the tool refuses to run as root ("must not be run as root
    # or via sudo") and asks an admin for the password itself. The setting is
    # the device's, so it covers the CI account too. Its own words are the only
    # clue when it refuses, so they are shown.
    echo "  打开「界面自动化免确认」（它会自己再问一次你的密码）："
    automationmodetool enable-automationmode-without-authentication 2>&1 | sed 's/^/    automationmodetool: /' || true
    case "$(ui_tests_state)" in *auto=on*) ;; *) echo "  ✗ 没能打开「界面自动化免确认」（原因见上一行）" ;; esac ;;
  esac
  echo "  界面测试免确认：$(ui_tests_state)"
}

# One runner of one lane, registered to one repository. The tarball is only
# fetched when a runner actually has to be unpacked (TGZ, set on first use).
TGZ=
register_runner() { # repo lane
  local repo=$1 lane=$2 dir name labels token
  dir=$(dir_of "$repo" "$lane")
  name=$(runner_name "$repo" "$lane")
  if [ "$(lane_kind "$lane")" = build ]; then
    labels="maple-mac-build,$(label_of "$repo")-mac-build"
  else
    labels="maple-mac,$(label_of "$repo")-mac,$(label_of "$repo")-mac-window"
  fi
  if sudo test -e "$dir/.runner"; then
    echo "  $(lane_word "$lane")：已注册（${name}）"
  else
    [ -n "$TGZ" ] || { echo "  下载 GitHub 官方运行器…"; TGZ=$(fetch_runner); }
    sudo -u "$CI_USER" mkdir -p "$dir"
    sudo -u "$CI_USER" tar xzf "$TGZ" -C "$dir"
    token=$(gh api -X POST "repos/$repo/actions/runners/registration-token" --jq .token)
    sudo -u "$CI_USER" -H bash -c "cd '$dir' && ./config.sh --unattended --replace \
      --url 'https://github.com/$repo' --token '$token' --name '$name' \
      --labels '$labels' --work _work" | grep -v -i token || true
    sudo test -e "$dir/.runner" || die "$repo 的$(lane_word "$lane")运行器注册失败。"
    echo "  $(lane_word "$lane")：新注册（${name}，标签 ${labels}）"
  fi
  echo "$repo" | sudo -u "$CI_USER" tee "$dir/.repo" >/dev/null
}
# The runner each repository had before lanes becomes its window runner and
# needs the new label next to the old one.
label_window_runner() { # repo
  local repo=$1 name want id
  name=$(runner_name "$repo" window)
  want=$(label_of "$repo")-mac-window
  id=$(gh api "repos/$repo/actions/runners?per_page=100" --jq ".runners[] | select(.name == \"$name\") | select([.labels[].name] | index(\"$want\") | not) | .id" 2>/dev/null || true)
  [ -n "$id" ] || return 0
  if gh api -X POST "repos/$repo/actions/runners/$id/labels" -f "labels[]=$want" >/dev/null 2>&1; then
    echo "  窗口道运行器加上了标签 ${want}"
  else
    echo "  !! 没能给 ${name} 加标签 ${want}：到 $repo 的 Settings → Actions → Runners 手动加"
  fi
}
both_lanes() { # repo
  local lane
  for lane in $LANES; do register_runner "$1" "$lane"; done
  label_window_runner "$1"
  # The hooks, then PATH: a runner whose .env comes out the same as before is
  # not restarted, and the order is part of "the same".
  install_guard "$1"
  for lane in $LANES; do write_path_file "$(dir_of "$1" "$lane")"; done
}

add_repo() { # repo
  local repo=$1 vis
  say "${repo}：两个运行器，只注册到这一个仓库"
  vis=$(gh api "repos/$repo" --jq .visibility) || die "读不到 ${repo}。"
  both_lanes "$repo"

  if [ "$vis" = public ]; then
    if gh api -X PUT "repos/$repo/actions/permissions/fork-pr-contributor-approval" \
      -f approval_policy=all_external_contributors >/dev/null 2>&1; then
      echo "  公开仓库：外部贡献者的工作流一律要你批准"
    else
      echo "  !! 没设成：请到 $repo 的 Settings → Actions → General 选「Require approval for all external contributors」"
    fi
  else
    echo "  私有仓库：外人看不到也提不了 PR"
  fi
  gh variable get MAC_RUNNER --repo "$repo" >/dev/null 2>&1 || set_route "$repo" hosted
}

write_launcher() {
  say "登录 $CI_USER 时自动在它自己的终端里启动全部运行器"
  sudo -u "$CI_USER" tee "$LAUNCHER" >/dev/null <<'CMD'
#!/bin/bash
# Starts every runner in ~/runners. Runs in Terminal so that macOS's
# screen-recording, accessibility and automation grants to Terminal cover the
# window tests.
if [ ! -f "$HOME/.mac-ci-granted" ]; then
  echo "第一次启动：弹出「屏幕录制」「辅助功能」「自动化」授权时全部点允许。"
  screencapture -x /tmp/maple-mac-ci-probe.png || true
  osascript -e 'tell application "System Events" to get name of first process' >/dev/null || true
  touch "$HOME/.mac-ci-granted"
fi
export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# Every start: can this Terminal, in this login session, photograph the screen
# and drive windows? setup.sh's self-check reads the answer.
{
  echo "time=$(date '+%Y-%m-%d %H:%M:%S')"
  shot=/tmp/maple-mac-ci-probe.png
  rm -f "$shot"
  if err=$(screencapture -x "$shot" 2>&1); then
    echo "screencapture=ok bytes=$(stat -f %z "$shot" 2>/dev/null || echo 0)"
  else
    echo "screencapture=fail $(echo "$err" | head -1)"
  fi
  if err=$(osascript -e 'tell application "System Events" to get name of first process' 2>&1); then
    echo "system_events=ok"
  else
    echo "system_events=fail $(echo "$err" | head -1)"
  fi
} >"$HOME/mac-ci-probe.txt" 2>&1
# Closing this Terminal window (or quitting Terminal) must not stop the runners:
# ignore the hang-up it sends. The runners stay Terminal's children, so the
# screen-recording grant still covers them.
trap '' HUP
# What this window did, for setup.sh's self-check and for whoever has to find
# out later why a runner is not up: nobody sees this window.
exec > >(tee -a "$HOME/mac-ci-launch.log") 2>&1
echo "== $(date '+%Y-%m-%d %H:%M:%S') mac-ci.command"
running() { ps -axww -o user=,command= | awk -v u="$(id -un)" '$1 == u && /Runner\.Listener/'; }
# Nothing runs yet, so any place is left from before.
running | grep -q . || rm -rf /tmp/maple-mac-ci.lock /tmp/maple-mac-ci.d
started=0
for dir in "$HOME"/runners/*/; do
  dir=${dir%/}
  [ -f "$dir/.runner" ] || continue
  # Only the runners that are not up: the others may be in the middle of a job.
  running | grep -qF "$dir/bin/Runner.Listener" && continue
  echo "启动 $(cat "$dir/.repo" 2>/dev/null || basename "$dir")（$(basename "$dir")）"
  mkdir -p "$dir/_diag"
  (cd "$dir" && exec nohup nice -n 5 ./run.sh >>"$dir/_diag/terminal.log" 2>&1) &
  started=$((started + 1))
done
if [ "$started" = 0 ]; then
  echo "运行器已经都在跑了，这个窗口可以关掉。"
  exit 0
fi
echo "已在后台启动 $started 个。这个窗口可以关掉，运行器会继续跑。"
wait
CMD
  sudo chmod 755 "$LAUNCHER"
  sudo -u "$CI_USER" mkdir -p "$(dirname "$AGENT")"
  sudo -u "$CI_USER" tee "$AGENT" >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.maple.macci</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/open</string><string>-a</string><string>Terminal</string><string>$LAUNCHER</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST
}

remove_legacy() { # the first draft kept lantern's runner in ~/actions-runner
  local old=$CI_HOME/actions-runner token
  sudo test -e "$old/.runner" || return 0
  say "移走旧位置的 lantern 运行器"
  token=$(gh api -X POST repos/OA-Creation/lantern/actions/runners/remove-token --jq .token)
  sudo -u "$CI_USER" -H bash -c "cd '$old' && ./config.sh remove --token '$token'" | grep -v -i token || true
  sudo rm -rf "$old"
  sudo rm -f /usr/local/libexec/lantern-runner-guard.sh
}

install_runners() {
  need_maple
  # macOS ships bash 3.2: plain word lists, no arrays (repo names have no spaces)
  local repos=${*:-OA-Creation/lantern} r
  echo "会问一次你的 Mac 开机密码（sudo）。"
  sudo -v
  make_account

  if [ -f "$HOME/.lantern-e2e-key" ] || [ -f "$HOME/.lantern-webdav-test" ]; then
    say "Lantern 的两份测试专用钥匙复制给 ${CI_USER}（只有它自己能读）"
    for r in .lantern-e2e-key .lantern-webdav-test; do
      [ -f "$HOME/$r" ] && sudo install -m 600 -o "$CI_USER" -g staff "$HOME/$r" "$CI_HOME/$r" && echo "  $r"
    done
  fi

  remove_legacy
  for r in $repos; do add_repo "$r"; done
  [ -z "$TGZ" ] || rm -rf "$(dirname "$TGZ")"
  write_launcher

  cat <<EOF

装好了。最后一步要你手动做一次（约 2 分钟）：
  1. 点屏幕右上角菜单栏的用户图标 → 选「Mac CI」，输入刚设的密码。
     第一次登录会有欢迎向导，一路「以后」「跳过」即可（不用登录 Apple 账户）。
  2. 终端会自动打开并启动运行器；弹出的「屏幕录制」「辅助功能」「自动化」授权全部点允许。
     如果提示要重开终端才生效：关掉终端，在 Mac CI 的主目录里双击 mac-ci.command。
  3. 再从菜单栏切回你自己的账户。Mac CI 留在后台登录着，测试窗口都开在它那边。
  （电脑重启后要再切换登录一次；没登录时运行器离线，Mac 检查要切回 GitHub 的 Mac。）
EOF
}

# Prints one line per fact and a verdict; returns non-zero if anything is off.
self_check() {
  local r dir pid gh_state route path t out bad=0 uid probe shot bytes all lane line
  say "自检"
  uid=$(ci_uid) || { echo "  ✗ 没有 ${CI_USER} 账户：先运行 install"; return 1; }
  if sudo launchctl print "gui/$uid" >/dev/null 2>&1; then
    echo "  ✓ Mac CI 账户已在后台登录"
  else
    echo "  ✗ Mac CI 账户没登录：从菜单栏切换登录一次再切回来"; bad=$((bad + 1))
  fi
  for r in $(installed_repos); do
    route=$(gh variable get MAC_RUNNER --repo "$r" 2>/dev/null || echo 未设)
    all=$(gh api "repos/$r/actions/runners?per_page=100" --jq '.runners[] | "\(.name)\t\(.status)\(if .busy then "，正在跑检查" else "" end)\t\([.labels[] | select(.type == "custom") | .name] | join(" "))"' 2>/dev/null || true)
    for lane in $LANES; do
      dir=$(dir_of "$r" "$lane")
      if ! sudo test -e "$dir/.runner"; then
        echo "  ✗ ${r}：还没有$(lane_word "$lane")的运行器：运行 start 会补上"; bad=$((bad + 1)); continue
      fi
      pid=$(listener_of "$r" "$lane")
      line=$(echo "$all" | awk -F'\t' -v n="$(runner_name "$r" "$lane")" '$1 == n')
      gh_state=$(echo "$line" | cut -f2)
      if [ -n "$pid" ] && [ -n "$gh_state" ] && [ "${gh_state%%，*}" != offline ]; then
        echo "  ✓ ${r} $(lane_word "$lane")：运行器在跑（进程 ${pid}），GitHub 看到 ${gh_state}；标签 $(echo "$line" | cut -f3)"
      else
        echo "  ✗ ${r} $(lane_word "$lane")：本机进程 ${pid:-没有}，GitHub 看到 ${gh_state:-查不到}"
        bad=$((bad + 1))
        sudo tail -n 5 "$dir/_diag/terminal.log" 2>/dev/null | sed 's/^/      /' || true
      fi
    done
    [ "$route" = self ] || echo "  - ${r}：仓库变量 MAC_RUNNER 是 ${route}（只有按这个变量选路的工作流才看它）"
    dir=$(dir_of "$r" window)
    # The tools as a job sees them: the PATH from .env and nothing else.
    path=$(sudo sed -n 's/^PATH=//p' "$dir/.env" 2>/dev/null | tail -1)
    if [ -z "$path" ]; then
      echo "  ✗ ${r}：.env 里没有 PATH"; bad=$((bad + 1)); continue
    fi
    for t in rustc cargo; do
      if out=$(sudo -u "$CI_USER" env -i HOME="$CI_HOME" PATH="$path" "$t" --version 2>&1); then
        echo "  ✓ ${r}：${t} → $(echo "$out" | head -1)"
      else
        echo "  ✗ ${r}：${t} 用不了 → $(echo "$out" | head -1)"; bad=$((bad + 1))
      fi
    done
    for t in node xcodegen; do # not fatal: workflows install node themselves
      if out=$(sudo -u "$CI_USER" env -i HOME="$CI_HOME" PATH="$path" /bin/sh -c "command -v $t" 2>/dev/null); then
        echo "  ✓ ${r}：${t} → ${out}"
      else
        echo "  - ${r}：PATH 里没有 ${t}（工作流自己装的不受影响）"
      fi
    done
  done
  if lock_is_dead; then
    echo "  ✗ 旧的那把锁被已经结束的检查占着（$(lock_repo)）：运行 start 会清掉"; bad=$((bad + 1))
  fi
  show_holders
  # Written by the launcher from inside macci's own Terminal at each start.
  probe=$(sudo cat "$CI_HOME/mac-ci-probe.txt" 2>/dev/null || true)
  if [ -z "$probe" ]; then
    echo "  - 还没有截图自测结果（运行器下次重启时才会测）"
  else
    shot=$(echo "$probe" | sed -n 's/^screencapture=//p')
    bytes=$(echo "$shot" | sed -n 's/.*bytes=\([0-9]*\).*/\1/p')
    case "$shot" in
      ok*)
        if [ "${bytes:-0}" -gt 50000 ]; then
          echo "  ✓ 在 Mac CI 里截图成功（${bytes} 字节，$(echo "$probe" | sed -n 's/^time=//p')）"
        else
          echo "  ✗ 在 Mac CI 里截到的图只有 ${bytes:-0} 字节，多半是黑屏或没有「屏幕录制」授权"; bad=$((bad + 1))
        fi ;;
      *) echo "  ✗ 在 Mac CI 里截图失败：${shot#fail }"; bad=$((bad + 1)) ;;
    esac
    case "$(echo "$probe" | sed -n 's/^system_events=//p')" in
      ok*) echo "  ✓ 在 Mac CI 里能控制窗口（自动化授权有效）" ;;
      *) echo "  ✗ 在 Mac CI 里控制不了窗口：$(echo "$probe" | sed -n 's/^system_events=fail //p')"; bad=$((bad + 1)) ;;
    esac
  fi
  case "$(ui_tests_state)" in
    "dev=on group=on auto=on") echo "  ✓ 界面测试（XCUITest）不用人点确认就能启动" ;;
    *auto=none*) echo "  - 没装 Xcode 的 automationmodetool，界面测试免确认没法设置" ;;
    *) echo "  ✗ 界面测试还会等人点确认（$(ui_tests_state)）：运行 start 会设置"; bad=$((bad + 1)) ;;
  esac
  if launchctl print "gui/$(id -u)/$KEEPAWAKE" >/dev/null 2>&1; then
    echo "  ✓ 防休眠在运行（接电源时不自动睡眠）"
  else
    echo "  ✗ 防休眠没在运行：运行 start 会装"; bad=$((bad + 1))
  fi
  if [ -x /usr/local/bin/mac-ci-turn ]; then
    echo "  ✓ 本机的重任务用 mac-ci-turn <命令> 排进同一个队（占 1 个名额，优先于等待中的检查；--alone 占整台）"
  else
    echo "  ✗ 还没装 mac-ci-turn：运行 start 会装"; bad=$((bad + 1))
  fi
  if [ "$bad" = 0 ]; then
    printf '\n结果：全部正常。\n'
  else
    printf '\n结果：有 %s 项不正常，见上面带 ✗ 的行。\n' "$bad"
  fi
  return "$bad"
}

start_runners() {
  need_maple
  # Only the repositories named are pointed at this Mac. With none named,
  # start refreshes the scripts and checks, and leaves every route as it is.
  local uid repos=${*:-} r before after want have i restart
  uid=$(ci_uid) || die "还没安装，先运行 install。"
  sudo -v
  sudo launchctl print "gui/$uid" >/dev/null 2>&1 ||
    die "Mac CI 账户现在没登录：从菜单栏切换登录一次再回来，然后重跑这条命令。"
  before="$(env_sum) $(launcher_sum)"
  write_launcher
  for r in $(installed_repos); do
    say "${r}：1 个窗口道运行器，${BUILDS} 个并行道运行器"
    both_lanes "$r"
  done
  [ -z "$TGZ" ] || rm -rf "$(dirname "$TGZ")"
  install_turn
  install_keepawake
  allow_ui_tests
  after="$(env_sum) $(launcher_sum)"
  want=$(runner_count)
  have=$(count_words $(listener_pids))
  restart=yes
  # The runners that are up read .env and .path when they started. If those
  # did not change, nobody is restarted: the ones that are missing (a lane just
  # added, or a runner that died) are started beside the rest.
  if [ "${before% *}" = "${after% *}" ] && [ "$have" != 0 ]; then
    restart=
  elif [ -n "$(worker_pids)" ]; then
    say "有检查正在跑：不打断它，改过的运行器配置下次重启时生效"
    restart=
  fi
  if [ -z "$restart" ]; then
    kill_orphan_guards
    clear_dead_lock
    if [ "$have" = "$want" ]; then
      say "${want} 个运行器都在跑，配置没变，不重启"
    else
      say "启动还没在跑的 $((want - have)) 个运行器（正在跑的不动）"
    fi
  else
    say "重启运行器（约半分钟）"
    if any_listener; then stop_listeners; fi
  fi
  if [ -n "$restart" ] || [ "$have" != "$want" ]; then
    if window_runners_down; then
      # The launcher starts every runner that is not up, build ones included.
      sudo launchctl asuser "$uid" sudo -u "$CI_USER" /usr/bin/open -a Terminal "$LAUNCHER" ||
        die "没能在 Mac CI 的会话里打开终端（原因见上一行）。"
      sleep 8
    fi
    start_build_runners "$uid"
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      [ "$(count_words $(listener_pids))" = "$want" ] && break
      printf '  等运行器启动…（%s/%s 个）\n' "$(count_words $(listener_pids))" "$want"
      sleep 3
    done
    sleep 5 # let them reach GitHub before the self-check asks it
    for r in $(installed_repos); do
      for i in $ALL_LANES; do
        sudo test -e "$(dir_of "$r" "$i")/.runner" || continue
        [ -z "$(listener_of "$r" "$i")" ] || continue
        echo "  ✗ ${r} 的$(lane_word "$i")运行器没起来，它最后的输出："
        sudo tail -5 "$(dir_of "$r" "$i")/_diag/terminal.log" 2>/dev/null | sed 's/^/      /' || true
      done
    done
  fi
  for r in $repos; do set_route "$r" self; done
  self_check || true
}

# A build-lane runner needs none of Terminal's grants (it opens no window and
# takes no screenshot), so it is started straight into macci's login session
# and checked here. On 2026-12-04 the launcher, reopened in Terminal while the
# window runners were up, wrote its probe and started nothing; why was not
# found. Window runners still start through the launcher: their jobs need to
# be Terminal's children.
start_build_runners() { # uid -> starts every build runner that is not up
  local uid=$1 r dir n=0 l
  for r in $(installed_repos); do for l in $ALL_LANES; do
    [ "$(lane_kind "$l")" = build ] || continue
    dir=$(dir_of "$r" "$l")
    sudo test -e "$dir/.runner" || continue
    [ -z "$(listener_of "$r" "$l")" ] || continue
    sudo -u "$CI_USER" mkdir -p "$dir/_diag"
    sudo launchctl asuser "$uid" sudo -u "$CI_USER" -H /bin/bash -c \
      "export LANG=en_US.UTF-8 PATH=\"\$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\"
       cd '$dir' && (exec nohup nice -n 5 ./run.sh >>_diag/terminal.log 2>&1 </dev/null &)" ||
      echo "  ✗ 没能启动 ${r} 的$(lane_word "$l")运行器（原因见上一行）"
    n=$((n + 1))
  done; done
  [ "$n" = 0 ] || echo "  已直接启动 $n 个并行道运行器"
}
window_runners_down() { # is any window runner registered but not running?
  local r
  for r in $(installed_repos); do
    sudo test -e "$(dir_of "$r" window)/.runner" || continue
    [ -n "$(listener_of "$r" window)" ] || return 0
  done
  return 1
}

stop_runners() {
  need_maple
  local repos=${*:-$(installed_repos)} r
  for r in $repos; do set_route "$r" hosted; done
  if [ $# -eq 0 ] && ci_uid >/dev/null && any_listener; then
    stop_listeners
    echo "运行器已全部停下。"
  fi
}

status_runners() {
  need_maple
  sudo -v
  self_check || true
}

uninstall_runners() {
  need_maple
  local repos=${*:-$(installed_repos)} r dir token all= lane pid
  [ $# -gt 0 ] || all=1
  for r in $repos; do
    set_route "$r" hosted
    for lane in $ALL_LANES; do
      dir=$(dir_of "$r" "$lane")
      pid=$(listener_of "$r" "$lane")
      # Only this repository's runners stop; the others keep their jobs.
      [ -z "$pid" ] || { sudo pkill -TERM -u "$CI_USER" -f "$dir/run" 2>/dev/null || true; sudo kill -TERM "$pid" 2>/dev/null || true; sleep 2; }
      if sudo test -x "$dir/config.sh"; then
        token=$(gh api -X POST "repos/$r/actions/runners/remove-token" --jq .token)
        sudo -u "$CI_USER" -H bash -c "cd '$dir' && ./config.sh remove --token '$token'" | grep -v -i token || true
        sudo rm -rf "$dir"
        echo "  ${r} 的$(lane_word "$lane")运行器已从这台 Mac 和 GitHub 上撤掉"
      fi
      sudo rm -f "$(guard_of "$r" "$lane")"
    done
  done
  if [ -n "$all" ]; then
    stop_listeners 2>/dev/null || true
    sudo rm -f "$AGENT"
    sudo rm -rf "$LIBEXEC"
    read -r -p "连同 $CI_USER 账户和它的全部文件一起删掉？[y/N] " yn
    if [ "$yn" = y ] || [ "$yn" = Y ]; then sudo sysadminctl -deleteUser "$CI_USER"; fi
  fi
  echo "已卸载。"
}

# maple's limits, one small root-owned file each; guard.sh reads them when a
# job starts, so a change applies from the next job on and restarts nothing.
show_limits() {
  local slots cores busy typing builds first
  first=$(cat "$LIBEXEC/first" 2>/dev/null || echo lantern)
  builds=$(cat "$LIBEXEC/builds" 2>/dev/null || echo 1)
  slots=$(cat "$LIBEXEC/slots" 2>/dev/null || echo 2)
  cores=$(cat "$LIBEXEC/cores" 2>/dev/null || echo half)
  busy=$(cat "$LIBEXEC/busy" 2>/dev/null || echo 67)
  typing=$(cat "$LIBEXEC/busy-typing" 2>/dev/null || echo 33)
  echo "现在的上限（下一个检查开始时生效）："
  echo "  slots=$slots   整台 Mac 最多同时跑几个检查；其中开窗口的始终最多 1 个"
  echo "  builds=$builds  每个仓库几个并行道运行器（它自己的不开窗口检查能同时跑几个；改后要跑一次 start）"
  case "$cores" in
    half) echo "  cores=half  每个检查编译时用一半的核" ;;
    all) echo "  cores=all   每个检查编译时不限核" ;;
    *) echo "  cores=$cores    每个检查编译时最多用 $cores 个核" ;;
  esac
  case "$busy" in
    off) echo "  busy=off    不看负载（机器发烫降速时仍会降到 1 个）" ;;
    *) echo "  busy=$busy     负载超过核数的 ${busy}% 时降到一次 1 个" ;;
  esac
  case "$typing" in
    off) echo "  typing=off  你在用电脑时不另外收紧" ;;
    *) echo "  typing=$typing   你在用电脑时，负载超过核数的 ${typing}% 就降到一次 1 个" ;;
  esac
  case "$first" in
    none) echo "  first=none  各仓库平等轮流" ;;
    *) echo "  first=$first  这些仓库有检查在等时先放行（排前的更先；不打断正在跑的）" ;;
  esac
}
set_limits() {
  local kv k v file
  for kv in "$@"; do
    k=${kv%%=*} v=${kv#*=}
    case "$k" in
      builds) file=builds; case "$v" in [1-4]) ;; *) die "builds 要 1 到 4，例如 builds=2" ;; esac ;;
      slots) file=slots; case "$v" in [1-9]) ;; *) die "slots 要 1 到 9，例如 slots=3" ;; esac ;;
      cores) file=cores; case "$v" in half | all) ;; '' | *[!0-9]*) die "cores 要 half、all 或一个数字" ;; esac ;;
      busy) file=busy; case "$v" in off) ;; '' | *[!0-9]*) die "busy 要一个百分比（例如 67）或 off" ;; esac ;;
      typing) file=busy-typing; case "$v" in off) ;; '' | *[!0-9]*) die "typing 要一个百分比（例如 33）或 off" ;; esac ;;
      first) file=first; case "$v" in '' | *[!A-Za-z0-9._,-]*) die "first 要仓库名（不带所有者），逗号分隔，例如 first=lantern 或 first=lantern,XL_Translator；none 为平等轮流" ;; esac ;;
      *) die "不认识的上限「$kv」。可用：builds=N slots=N cores=half|all|N busy=百分比|off typing=百分比|off first=仓库,仓库|none" ;;
    esac
    sudo mkdir -p "$LIBEXEC"
    echo "$v" | sudo tee "$LIBEXEC/$file.new" >/dev/null
    sudo chmod 644 "$LIBEXEC/$file.new"
    sudo mv -f "$LIBEXEC/$file.new" "$LIBEXEC/$file"
  done
  show_limits
}

cmd=${1:-}
shift || true
case "$cmd" in
  install) install_runners "$@" ;;
  start) start_runners "$@" ;;
  stop) stop_runners "$@" ;;
  status) status_runners ;;
  slots) set_limits "slots=${1:-}" ;;
  limits) set_limits "$@" ;;
  uninstall) uninstall_runners "$@" ;;
  *) sed -n '2,14p' "$HERE/$(basename "$0")"; exit 1 ;;
esac
