#!/usr/bin/env bash
# 下载 README「读中文书」那张图用的中文书，整理后放到 harness/books/xi-you-ji.epub。
#
# 书：Project Gutenberg #23962《西遊記》（公有领域）。云端连不上 gutenberg.org，
# 所以原文件存在本仓库的预发布 Release test-assets-v1（zh-novel.epub）。
# Gutenberg 的文本每行硬折在 35 个字左右（段内换行和 <br/>），中文里这会
# 渲染成断句，所以把汉字之间的折行去掉；诗句（行首有空格）保留。
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/harness/books/xi-you-ji.epub"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

gh api -H "Accept: application/octet-stream" repos/OA-Creation/lantern/releases/assets/829933655 > "$work/zh-novel.epub"
sum=$(if command -v sha256sum >/dev/null; then sha256sum < "$work/zh-novel.epub"; else shasum -a 256 < "$work/zh-novel.epub"; fi)
[ "${sum%% *}" = "54ff24258166194a8d7300d514a4d51fa9b40dc3cb918570f1c13bb8341fdd27" ] || { echo "zh-novel.epub hash mismatch: $sum"; exit 1; }

mkdir "$work/book" && (cd "$work/book" && unzip -q ../zh-novel.epub)
for f in "$work"/book/OEBPS/*.txt.html; do
  perl -CSD -0pi -e 's/(?<=[^\x00-\x7f])\n(?=[^\x00-\x7f<])//g; s/<br\s*\/>\n(?=[^\s<])//g' "$f"
done
rm -f "$out"
(cd "$work/book" && zip -qX0 "$out" mimetype && zip -qrX9 "$out" META-INF OEBPS)
echo "→ $out"
