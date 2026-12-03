#!/bin/bash
# Self-hosted macOS runner for KlaraGraff/lantern on maple's Mac.
#
# Run it as maple (an admin), from the repository checkout, never with sudo:
#   bash scripts/mac-runner/setup.sh install    # one time; asks for your Mac password
#   bash scripts/mac-runner/setup.sh stop       # Mac jobs go back to GitHub's Macs
#   bash scripts/mac-runner/setup.sh start      # Mac jobs come to this Mac again
#   bash scripts/mac-runner/setup.sh status
#   bash scripts/mac-runner/setup.sh uninstall  # unregister, optionally delete the account
#
# What it sets up (docs/guide/mac-runner.md has the why):
# - a separate standard account `lantern-ci` (not an admin) that owns the runner,
#   so jobs cannot read maple's files; maple's home is closed to other accounts;
# - the runner registered to this one repository only, label `lantern-mac`,
#   one job at a time, at lower CPU priority;
# - a root-owned guard that fails any job that is not this repository's own
#   (fork pull requests above all) before its first step;
# - the repository setting that holds fork pull requests' workflows until
#   maple approves them;
# - the runner starts inside Terminal in lantern-ci's own login session, so
#   test windows open there and never on maple's screen.
set -euo pipefail

REPO=KlaraGraff/lantern
CI_USER=lantern-ci
CI_HOME=/Users/$CI_USER
RUNNER_DIR=$CI_HOME/actions-runner
LABEL=lantern-mac
GUARD=/usr/local/libexec/lantern-runner-guard.sh
LAUNCHER=$CI_HOME/lantern-runner.command
AGENT=$CI_HOME/Library/LaunchAgents/dev.lantern.runner.plist
HERE=$(cd "$(dirname "$0")" && pwd)

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

need_maple() {
  [ "$(id -u)" != 0 ] || die "请用你自己的账户运行，不要加 sudo。"
  command -v gh >/dev/null || die "找不到 gh。"
  gh auth status >/dev/null 2>&1 || die "gh 没有登录。"
}

ci_uid() { id -u "$CI_USER" 2>/dev/null; }

runner_running() { pgrep -u "$CI_USER" -f Runner.Listener >/dev/null 2>&1; }

set_route() { # self | hosted
  gh variable set MAC_RUNNER --repo "$REPO" --body "$1" >/dev/null
  echo "Mac 检查现在走：$([ "$1" = self ] && echo '这台 Mac' || echo 'GitHub 的 Mac')"
}

install_runner() {
  need_maple
  echo "会问一次你的 Mac 开机密码（sudo）。"
  sudo -v

  say "1/8 建普通账户 $CI_USER（不是管理员）"
  if ci_uid >/dev/null; then
    echo "已存在，跳过。"
  else
    while :; do
      read -r -s -p "给 $CI_USER 设一个登录密码（之后切换账户要用）：" pw1; echo
      read -r -s -p "再输一次：" pw2; echo
      [ -n "$pw1" ] && [ "$pw1" = "$pw2" ] && break
      echo "两次不一致或为空，重来。"
    done
    sudo sysadminctl -addUser "$CI_USER" -fullName "Lantern CI" -home "$CI_HOME" -password "$pw1" 2>&1 | grep -v '^$' || true
    unset pw1 pw2
    sudo createhomedir -c -u "$CI_USER" >/dev/null
    ci_uid >/dev/null || die "账户没建成。"
  fi
  if dseditgroup -o checkmember -m "$CI_USER" admin >/dev/null 2>&1; then
    die "$CI_USER 在管理员组里，停止。"
  fi

  say "2/8 你的主目录改成只有你能进"
  chmod go-rwx "$HOME"
  ls -ld "$HOME"

  say "3/8 两份测试专用钥匙复制给 $CI_USER（只有它自己能读）"
  for f in .lantern-e2e-key .lantern-webdav-test; do
    if [ -f "$HOME/$f" ]; then
      sudo install -m 600 -o "$CI_USER" -g staff "$HOME/$f" "$CI_HOME/$f"
      echo "  $f"
    fi
  done

  say "4/8 补工作流要用的工具"
  command -v xcodegen >/dev/null || brew install xcodegen

  say "5/8 下载 GitHub 官方运行器"
  local ver url tmp sha want
  ver=$(gh api repos/actions/runner/releases/latest --jq .tag_name | sed 's/^v//')
  url="https://github.com/actions/runner/releases/download/v$ver/actions-runner-osx-arm64-$ver.tar.gz"
  tmp=$(mktemp -d /tmp/lantern-runner.XXXXXX) # not $TMPDIR: lantern-ci cannot enter maple's private temp folder
  chmod 755 "$tmp"
  curl -fsSL "$url" -o "$tmp/runner.tgz"
  chmod 644 "$tmp/runner.tgz"
  want=$(gh api repos/actions/runner/releases/latest --jq .body |
    sed -n 's/.*BEGIN SHA osx-arm64 -->\([0-9a-f]\{64\}\)<!-- END SHA osx-arm64.*/\1/p' | head -1)
  sha=$(shasum -a 256 "$tmp/runner.tgz" | cut -d' ' -f1)
  if [ -n "$want" ]; then
    [ "$sha" = "$want" ] || die "下载的运行器校验不对（$sha ≠ $want），停止。"
    echo "  v$ver，校验通过"
  else
    echo "  v$ver（发布说明里没找到校验值，已从 github.com 官方地址下载）"
  fi
  sudo -u "$CI_USER" mkdir -p "$RUNNER_DIR"
  sudo -u "$CI_USER" tar xzf "$tmp/runner.tgz" -C "$RUNNER_DIR"
  rm -rf "$tmp"

  say "6/8 只注册到 $REPO 这一个仓库"
  local token name
  token=$(gh api -X POST "repos/$REPO/actions/runners/registration-token" --jq .token)
  name=$(scutil --get LocalHostName)
  sudo -u "$CI_USER" -H bash -c "cd '$RUNNER_DIR' && ./config.sh --unattended --replace \
    --url 'https://github.com/$REPO' --token '$token' --name '$name' --labels '$LABEL' --work _work" |
    grep -v -i token || true

  say "7/8 装守门脚本，打开「外部贡献者的工作流需批准」"
  sudo mkdir -p "$(dirname "$GUARD")"
  sudo install -m 755 -o root -g wheel "$HERE/guard.sh" "$GUARD"
  sudo -u "$CI_USER" touch "$RUNNER_DIR/.env"
  if ! sudo grep -q ACTIONS_RUNNER_HOOK_JOB_STARTED "$RUNNER_DIR/.env"; then
    echo "ACTIONS_RUNNER_HOOK_JOB_STARTED=$GUARD" | sudo -u "$CI_USER" tee -a "$RUNNER_DIR/.env" >/dev/null
  fi
  gh api -X PUT "repos/$REPO/actions/permissions/fork-pr-contributor-approval" \
    -f approval_policy=all_external_contributors >/dev/null &&
    echo "  已设为：所有外部贡献者都要你批准" ||
    echo "  !! 没设成，请到仓库 Settings → Actions → General 选「Require approval for all external contributors」"

  say "8/8 登录 $CI_USER 时自动在它自己的终端里启动运行器"
  sudo -u "$CI_USER" tee "$LAUNCHER" >/dev/null <<'CMD'
#!/bin/bash
# Lantern runner. Runs in Terminal so that macOS's screen-recording and
# accessibility grants to Terminal cover the window tests' screenshots.
cd "$HOME/actions-runner" || exit 1
if [ ! -f "$HOME/.lantern-runner-granted" ]; then
  echo "第一次启动：如果弹出「屏幕录制」「辅助功能」「自动化」授权，全部点允许。"
  screencapture -x /tmp/lantern-runner-probe.png || true
  osascript -e 'tell application "System Events" to get name of first process' >/dev/null || true
  touch "$HOME/.lantern-runner-granted"
fi
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec nice -n 10 ./run.sh
CMD
  sudo chmod 755 "$LAUNCHER"
  sudo -u "$CI_USER" mkdir -p "$(dirname "$AGENT")"
  sudo -u "$CI_USER" tee "$AGENT" >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.lantern.runner</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/open</string><string>-a</string><string>Terminal</string><string>$LAUNCHER</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST

  cat <<EOF

装好了。最后一步要你手动做一次（约 2 分钟）：
  1. 点屏幕右上角菜单栏的用户名/快速切换图标 → 选「Lantern CI」，输入刚设的密码。
     第一次登录会有欢迎向导，一路「以后」「跳过」即可（不用登录 Apple 账户）。
  2. 终端会自动打开并启动运行器；弹出的「屏幕录制」「辅助功能」「自动化」授权全部点允许。
     如果提示要重开终端才生效：关掉终端，在 Lantern CI 的主目录里双击 lantern-runner.command。
  3. 再从菜单栏切回你自己的账户。Lantern CI 留在后台登录着，测试窗口都开在它那边，不会出现在你屏幕上。
  （电脑重启后要再这样切换登录一次；没登录时运行器离线，我会把 Mac 检查改回 GitHub 的 Mac。）

切回来后运行：bash scripts/mac-runner/setup.sh start
EOF
}

start_runner() {
  need_maple
  local uid
  uid=$(ci_uid) || die "还没安装，先运行 install。"
  if ! runner_running; then
    sudo launchctl asuser "$uid" sudo -u "$CI_USER" /usr/bin/open -a Terminal "$LAUNCHER" 2>/dev/null ||
      die "Lantern CI 账户现在没登录：从菜单栏切换登录一次再回来。"
    sleep 8
  fi
  runner_running || die "运行器没起来：切到 Lantern CI 看终端窗口里的报错。"
  set_route self
}

stop_runner() {
  need_maple
  set_route hosted
  if ci_uid >/dev/null && runner_running; then
    sudo pkill -INT -u "$CI_USER" -f Runner.Listener || true
    echo "运行器已停。"
  fi
}

status_runner() {
  need_maple
  echo "本机进程：$(runner_running && echo 在跑 || echo 没在跑)"
  echo "GitHub 看到的：$(gh api "repos/$REPO/actions/runners" --jq '.runners[] | "\(.name) \(.status) busy=\(.busy)"' 2>/dev/null || echo '查不到')"
  echo "Mac 检查走：$(gh variable get MAC_RUNNER --repo "$REPO" 2>/dev/null || echo '未设（GitHub 的 Mac）')"
}

uninstall_runner() {
  need_maple
  stop_runner
  if [ -x "$RUNNER_DIR/config.sh" ]; then
    local token
    token=$(gh api -X POST "repos/$REPO/actions/runners/remove-token" --jq .token)
    sudo -u "$CI_USER" -H bash -c "cd '$RUNNER_DIR' && ./config.sh remove --token '$token'" | grep -v -i token || true
  fi
  sudo rm -f "$AGENT" "$GUARD"
  read -r -p "连同 $CI_USER 账户和它的全部文件一起删掉？[y/N] " yn
  if [ "$yn" = y ] || [ "$yn" = Y ]; then
    sudo sysadminctl -deleteUser "$CI_USER"
  fi
  echo "已卸载。"
}

case "${1:-}" in
  install) install_runner ;;
  start) start_runner ;;
  stop) stop_runner ;;
  status) status_runner ;;
  uninstall) uninstall_runner ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac
