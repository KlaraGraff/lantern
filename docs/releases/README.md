# Release notes

Each version's notes are written once, here, as `v<version>.md`, before its tag is pushed. Everything
that shows them is generated from that file by `scripts/release-notes.mjs`:

| Where | How |
|---|---|
| GitHub release page | `release.yml` renders it at build time and again after every build, adding the download section from what was actually built and signed (the APK only once it is attached) |
| In-app update prompt (desktop and Android) | `latest.json`'s `notes` = the release body minus the download section (`scripts/update-notes.mjs`); the app shows the reader's language and only the "all platforms" part plus its own platform (`src/services/updateNotes.ts`). Android reads the same file and links to the release's `Lantern_<v>_arm64.apk` |
| TestFlight "What to Test" | the standing description plus the Chinese "all platforms" and `[iPhone]` items, as plain text (`release-notes.mjs testflight`) |

Start from [TEMPLATE.md](TEMPLATE.md). `node scripts/release-notes.mjs check` validates every file here;
CI runs it.

## Format

- Two blocks, Simplified Chinese then English, each opened by its anchor line (`<a id="chinese"></a>`,
  `<a id="english"></a>`) and a `##` title. They say the same thing; the check compares item counts.
- `###` sections inside each block: 新功能 / 改进 / 问题修复 and What's New / Improvements / Bug Fixes. Leave
  out an empty one.
- Text between the `##` title and the first `###` is a notice every platform shows (for example "update every
  device to 4.0.0 before they can sync with each other").
- An item that only one platform gets starts with a tag: `[macOS]`, `[Windows]`, `[iPhone]`, `[Android]`.
  Tags combine (`[macOS][Windows]` for desktop only). Nested items travel with their parent.
- Do **not** write a download section or platform headings. The release page groups items itself: untagged
  items under 全部平台 / All platforms, then one subsection per platform that has tagged items; with no tags at
  all the sections stay flat. The download section is written from the build results, including whether the
  macOS installer was notarized.
- Do not state a monetary cost, and never print the `xattr` Gatekeeper workaround (see the `release` skill).

## Rendered shape

```
[简体中文](#chinese) · [English](#english)

<a id="chinese"></a>
## 简体中文

<notice>

### 全部平台
#### 新功能
- …
### macOS
#### 改进
- …

### 下载
- **macOS**（macOS 12 或更高版本，Apple Silicon）：`Lantern_<v>_aarch64.dmg`。<signing>
- **Windows**（Windows 11 或更高版本）：`Lantern_<v>_x64-setup.exe`。安装包没有签名，第一次打开时 Windows 会提示「Windows 已保护你的电脑」：点「更多信息」，再点「仍要运行」。
- **Android**（Android 7.0 或更高版本）：`Lantern_<v>_arm64.apk`。在手机上下载后点开安装；…
- 下载区其余文件供应用内自动更新使用，无需下载。

<a id="english"></a>
## English
…
```
