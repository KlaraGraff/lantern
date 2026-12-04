#!/bin/bash
# Self-hosted macOS runners on maple's Mac, one per repository, all inside one
# separate standard account.
#
# Run as maple (an admin), never with sudo. REPO is owner/name; with none given
# the command acts on every repository already installed (install: lantern).
#   bash setup.sh install [REPO...]   # asks for your Mac password once
#   bash setup.sh start   [REPO...]   # that repo's Mac jobs come to this Mac
#   bash setup.sh stop    [REPO...]   # that repo's Mac jobs go back to GitHub's Macs
#   bash setup.sh status
#   bash setup.sh uninstall [REPO...] # unregister; with no REPO, can delete the account
#
# What it sets up (lantern's docs/guide/mac-runner.md has the why):
# - a separate standard account `macci` (not an admin) that owns the
#   runners, so jobs cannot read maple's files; maple's home is closed;
# - for each repository, a runner registered to that repository only, labels
#   `maple-mac` and `<name>-mac`;
# - for each repository, a root-owned guard (guard.sh) that fails any job that
#   is not that repository's own (fork pull requests above all) before its
#   first step, and lets only one job run on the whole Mac at a time;
# - for each public repository, the setting that holds fork pull requests'
#   workflows until maple approves them;
# - the repository variable MAC_RUNNER (`self` / `hosted`), which the
#   workflows read to pick this Mac or GitHub's;
# - the runners start inside Terminal in macci's own login session, so
#   test windows open there and never on maple's screen.
set -euo pipefail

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
slug() { echo "$1" | tr '/' '_'; }                       # KlaraGraff/lantern -> KlaraGraff_lantern
dir_of() { echo "$RUNNERS/$(slug "$1")"; }
label_of() { echo "${1#*/}" | tr '[:upper:]' '[:lower:]' | tr '_' '-'; } # XL_Translator -> xl-translator
installed_repos() { sudo find "$RUNNERS" -mindepth 2 -maxdepth 2 -name .repo -exec cat {} \; 2>/dev/null || true; }
# pgrep does not see processes in another user's login session; ps does.
listener_pids() { ps -axo user=,pid=,command= | awk -v u="$CI_USER" '$1 == u && /Runner\.Listener/ { print $2 }'; }
any_listener() { [ -n "$(listener_pids)" ]; }
runsh_pids() { ps -axo user=,pid=,command= | awk -v u="$CI_USER" '$1 == u && /\.\/run\.sh/ { print $2 }'; }
# The listener ignores SIGINT when it has no terminal, so: stop run.sh (which
# would restart it), ask the listener to quit, and kill it if it lingers.
stop_listeners() {
  local p i
  p=$(runsh_pids); [ -z "$p" ] || sudo kill -TERM $p 2>/dev/null || true
  p=$(listener_pids); [ -z "$p" ] || sudo kill -TERM $p 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do any_listener || return 0; sleep 2; done
  p=$(listener_pids); [ -z "$p" ] || sudo kill -KILL $p 2>/dev/null || true
  sleep 2
}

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

add_repo() { # repo tarball
  local repo=$1 tgz=$2 dir label name token vis guard
  dir=$(dir_of "$repo")
  label=$(label_of "$repo")-mac
  name="$(scutil --get LocalHostName)-$(label_of "$repo")"
  say "${repo}：只注册到这一个仓库（标签 maple-mac、${label}）"
  vis=$(gh api "repos/$repo" --jq .visibility) || die "读不到 ${repo}。"

  if sudo test -e "$dir/.runner"; then
    echo "  已注册，跳过注册。"
  else
    sudo -u "$CI_USER" mkdir -p "$dir"
    sudo -u "$CI_USER" tar xzf "$tgz" -C "$dir"
    token=$(gh api -X POST "repos/$repo/actions/runners/registration-token" --jq .token)
    sudo -u "$CI_USER" -H bash -c "cd '$dir' && ./config.sh --unattended --replace \
      --url 'https://github.com/$repo' --token '$token' --name '$name' \
      --labels 'maple-mac,$label' --work _work" | grep -v -i token || true
    sudo test -e "$dir/.runner" || die "$repo 注册失败。"
  fi
  echo "$repo" | sudo -u "$CI_USER" tee "$dir/.repo" >/dev/null
  write_path_file "$dir"

  guard="$LIBEXEC/guard-$(slug "$repo").sh"
  sudo mkdir -p "$LIBEXEC"
  sed "s|__REPO__|$repo|" "$HERE/guard.sh" | sudo tee "$guard" >/dev/null
  sudo install -m 755 -o root -g wheel "$HERE/release.sh" "$LIBEXEC/release.sh"
  sudo chown root:wheel "$guard"
  sudo chmod 755 "$guard"
  sudo -u "$CI_USER" touch "$dir/.env"
  sudo -u "$CI_USER" sed -i '' '/^ACTIONS_RUNNER_HOOK_JOB_/d' "$dir/.env"
  printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\nACTIONS_RUNNER_HOOK_JOB_COMPLETED=%s\n' "$guard" "$LIBEXEC/release.sh" |
    sudo -u "$CI_USER" tee -a "$dir/.env" >/dev/null
  echo "  守门脚本：$guard"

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
# Closing this Terminal window (or quitting Terminal) must not stop the runners:
# ignore the hang-up it sends. The runners stay Terminal's children, so the
# screen-recording grant still covers them.
trap '' HUP
if ps -axo user=,command= | awk -v u="$(id -un)" '$1 == u && /Runner\.Listener/' | grep -q .; then
  echo "运行器已经在跑了，这个窗口可以关掉。"
  exit 0
fi
rm -rf /tmp/maple-mac-ci.lock # nothing runs yet, so any lock is left from before
for dir in "$HOME"/runners/*/; do
  [ -f "$dir/.runner" ] || continue
  echo "启动 $(cat "$dir/.repo" 2>/dev/null || basename "$dir")"
  (cd "$dir" && exec nohup nice -n 5 ./run.sh >>"$dir/_diag/terminal.log" 2>&1) &
done
echo "已在后台启动。这个窗口可以关掉，运行器会继续跑。"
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
  token=$(gh api -X POST repos/KlaraGraff/lantern/actions/runners/remove-token --jq .token)
  sudo -u "$CI_USER" -H bash -c "cd '$old' && ./config.sh remove --token '$token'" | grep -v -i token || true
  sudo rm -rf "$old"
  sudo rm -f /usr/local/libexec/lantern-runner-guard.sh
}

install_runners() {
  need_maple
  # macOS ships bash 3.2: plain word lists, no arrays (repo names have no spaces)
  local repos=${*:-KlaraGraff/lantern} tgz r
  echo "会问一次你的 Mac 开机密码（sudo）。"
  sudo -v
  make_account

  if [ -f "$HOME/.lantern-e2e-key" ] || [ -f "$HOME/.lantern-webdav-test" ]; then
    say "Lantern 的两份测试专用钥匙复制给 ${CI_USER}（只有它自己能读）"
    for r in .lantern-e2e-key .lantern-webdav-test; do
      [ -f "$HOME/$r" ] && sudo install -m 600 -o "$CI_USER" -g staff "$HOME/$r" "$CI_HOME/$r" && echo "  $r"
    done
  fi

  say "下载 GitHub 官方运行器"
  tgz=$(fetch_runner)
  remove_legacy
  for r in $repos; do add_repo "$r" "$tgz"; done
  rm -rf "$(dirname "$tgz")"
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

start_runners() {
  need_maple
  local uid repos=${*:-$(installed_repos)} r
  uid=$(ci_uid) || die "还没安装，先运行 install。"
  sudo -v
  write_launcher
  for r in $(installed_repos); do write_path_file "$(dir_of "$r")"; done
  if any_listener; then # restart so the runners pick up the launcher and .path
    stop_listeners
  fi
  if ! any_listener; then
    sudo launchctl asuser "$uid" sudo -u "$CI_USER" /usr/bin/open -a Terminal "$LAUNCHER" 2>/dev/null ||
      die "Mac CI 账户现在没登录：从菜单栏切换登录一次再回来。"
    sleep 10
  fi
  any_listener || die "运行器没起来：切到 Mac CI 看终端窗口里的报错。"
  for r in $repos; do set_route "$r" self; done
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
  local r
  echo "本机：$(any_listener && echo "在跑（$(listener_pids | wc -l | tr -d ' ') 个）" || echo 没在跑)"
  while read -r r; do
    [ -n "$r" ] || continue
    echo "${r}：GitHub 看到 $(gh api "repos/$r/actions/runners" --jq '[.runners[] | "\(.status) busy=\(.busy)"] | join(", ")' 2>/dev/null || echo '查不到')；Mac 检查走 $(gh variable get MAC_RUNNER --repo "$r" 2>/dev/null || echo '未设')"
  done < <(installed_repos)
}

uninstall_runners() {
  need_maple
  local repos=${*:-$(installed_repos)} r dir token all=
  [ $# -gt 0 ] || all=1
  for r in $repos; do
    set_route "$r" hosted
    dir=$(dir_of "$r")
    if sudo test -x "$dir/config.sh"; then
      token=$(gh api -X POST "repos/$r/actions/runners/remove-token" --jq .token)
      sudo -u "$CI_USER" -H bash -c "cd '$dir' && ./config.sh remove --token '$token'" | grep -v -i token || true
      sudo rm -rf "$dir"
    fi
    sudo rm -f "$LIBEXEC/guard-$(slug "$r").sh"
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

cmd=${1:-}
shift || true
case "$cmd" in
  install) install_runners "$@" ;;
  start) start_runners "$@" ;;
  stop) stop_runners "$@" ;;
  status) status_runners ;;
  uninstall) uninstall_runners "$@" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
