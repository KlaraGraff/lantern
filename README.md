<div align="center">

<img src="assets/icon.png" width="112" alt="Lantern">

# Lantern

**带 AI 的英语原著阅读器**

[![Platform](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows%20%7C%20iOS%20%7C%20Android-555?style=flat-square)](#下载)
[![Release](https://img.shields.io/github/v/release/OA-Creation/lantern?style=flat-square&color=1f6feb&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/OA-Creation/lantern/releases/latest)
[![License](https://img.shields.io/badge/License-MIT-555?style=flat-square)](LICENSE)

[下载](#下载) · [AI 设计](#ai-怎样融入阅读) · [功能](#功能) · [截图](#截图) · [快速开始](#快速开始) · [English](README.en.md)

</div>

Lantern 是一款给中文读者用的英语原著阅读器。它按你的水平提前标出可能不认识的词和难句；选中任何词句，讲解出现在句旁，按你的英语等级来写，引用能点回原文；你的每次查词和反馈，都会让之后的标注和讲解更贴合你。支持 EPUB、PDF、TXT，用你自己的 AI 服务（OpenAI 兼容接口、Anthropic、Ollama）。

![阅读页：句旁讲解卡和书内对话](assets/screenshots/hero.png)

## AI 怎样融入阅读

<table>
<tr>
<td width="46%" valign="top">
<b>不等你卡住：预标注</b><br><br>
打开一章，Lantern 按你的词汇水平估计哪些词你可能不认识，提前在词上方标好中文；常见词的生僻义项和习语也一并标出。明显超出水平的少数难句，上方加一行译文，原句保留。点一下「我认识」，这个词在所有书里都不再标注。
</td>
<td><img src="assets/screenshots/pregloss.png" alt="难词预注和难句译文"></td>
</tr>
<tr>
<td valign="top">
<b>按你的水平讲解</b><br><br>
选中词句，讲解卡出现在句旁。它带着书名、章节和前后文，按你的英语等级、讲解语言和画像来写：用词控制在你的水平内，非用难词不可时当场加注。默认只依据你已读的部分，每条引用都能点回原文那一句。
</td>
<td><img src="assets/screenshots/level-a2.png" alt="A2 等级的讲解卡" width="49%"> <img src="assets/screenshots/level-c1.png" alt="C1 等级的讲解卡" width="49%"></td>
</tr>
<tr>
<td valign="top">
<b>一次反馈，处处生效</b><br><br>
你的每次查词、每个「我认识」、每次追问都会回流：预标注重新筛选，生词掌握度升降，正文标记随之淡出，讲解侧重跟着调整，复习按「在哪本书查过」「以为会了又查了」分组并回到原句，书的难度也重新计算。
</td>
<td><img src="assets/screenshots/review-board.png" alt="复习页：按来由分组"></td>
</tr>
<tr>
<td valign="top">
<b>读中文书，也在学英文</b><br><br>
打开中文书，约 3% 的词换成英文。生词本里的词优先出现且不带提示，用来回忆；新词只在全书第一次出现时附一次中文。
</td>
<td><img src="assets/screenshots/weave.png" alt="中文书里换成英文的词"></td>
</tr>
<tr>
<td valign="top">
<b>按你的习惯定制</b><br><br>
划词菜单的操作、讲解卡的每个模块都可开关、排序。预设不够，就自己写提示词，新增划词操作和讲解模块；任何操作都能绑定快捷键、双击或三击。
</td>
<td><img src="assets/screenshots/modules.png" alt="自定义讲解模块"></td>
</tr>
<tr>
<td valign="top">
<b>越用越懂你</b><br><br>
「用户画像」是 AI 每次回答前先读的一页：上半部分你自己写，下半部分由 AI 从你的追问中按七个维度总结，越近的记录权重越高。每条结论可查依据、改写或删除，也可整个关闭。
</td>
<td><img src="assets/screenshots/profile.png" alt="用户画像"></td>
</tr>
</table>

## 功能

| 功能 | 说明 |
| --- | --- |
| **AI 查词和讲解** | 单词、短语、整段都能讲，也能整段翻译、在书里连续追问。讲解语言可选中文、中英对照或全英文 |
| **按英语水平讲解** | 设置 CEFR 等级，或用雅思、托福、四六级成绩换算；用词和长短跟着调整 |
| **预标注** | 英文书难词预注、难句译文；中文书换英文词。按章处理，结果存在本机，重读不再花额度 |
| **引用回到原文** | 回答带角标，点一下翻到书里那一句，可跨书跳转。全书建索引检索，用中文人名提问也能找到英文原文 |
| **防剧透** | 默认只根据已读部分回答，需要时可改为结合全书 |
| **生词本和复习** | 查过的词自动收进生词本，掌握程度随阅读自动更新；复习用原句挖空，按 FSRS 安排间隔 |
| **开书卡** | 第一次打开一本书时，显示你认识的词汇比例、最吃力的章节和预计阅读时长，在本机计算 |
| **整本书回顾** | 把这本书查过的词和笔记整理成一页，隔段时间重读时先看 |
| **高亮、笔记、书签** | 查过的词在正文留下标记；笔记和问答按书归档、可搜索 |
| **朗读** | 词典真人发音、系统语音、Edge 神经语音、自定义 TTS；连续朗读、逐句高亮 |
| **离线词典** | 可下载 ECDICT，或导入 mdx 词典 |
| **排版** | 纸色和深色主题、中英文字体分开设置、字号行距页边距、滚动或翻页 |
| **自定义** | 划词菜单和讲解卡内容可开关、排序；自己写提示词新增操作和模块；快捷键、双击、三击可绑定任意操作 |
| **用户画像** | 你写的偏好加 AI 从追问中总结的偏好，AI 每次回答前先读；可查看依据、改写、关闭 |
| **同步和备份** | iCloud 同步 Mac 和 iPhone；备份恢复；导出 Markdown、CSV、Anki |
| **扫描版 PDF** | 本机文字识别，识别时可以先读 |
| **阅读统计** | 阅读时间、阅读日历、学习记录 |
| **MCP** | 内置 MCP 服务器，Claude Code、Codex 等可读取书库和生词 |

**支持的格式：** EPUB、PDF、TXT、Markdown、HTML；MOBI、AZW3、FB2、CBZ 可阅读（不支持划词讲解）。不支持 DRM。

## 截图

https://github.com/user-attachments/assets/b9c2a311-f394-4341-a3f7-2e71f5605f38

<table>
<tr>
<td width="50%"><img src="assets/screenshots/citations.png" alt="引用回到原文"><p align="center">引用回到原文</p></td>
<td width="50%"><img src="assets/screenshots/book-open.png" alt="开书卡"><p align="center">开书卡</p></td>
</tr>
<tr>
<td><img src="assets/screenshots/flashcard.png" alt="原句挖空复习"><p align="center">原句挖空复习</p></td>
<td><img src="assets/screenshots/coverage.png" alt="这本书对你的难度"><p align="center">这本书对你的难度</p></td>
</tr>
<tr>
<td><img src="assets/screenshots/mastery.png" alt="生词本"><p align="center">生词本：掌握度和它的来历</p></td>
<td align="center"><img src="assets/screenshots/phone.png" alt="iPhone" width="260"><p align="center">iPhone</p></td>
</tr>
</table>

## 下载

| 平台 | 下载 | 系统要求 |
| --- | --- | --- |
| macOS | [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest) | macOS 12+，Apple 芯片 |
| Windows | [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest) | Windows 11 x64 |
| iPhone | [TestFlight 公开测试](https://testflight.apple.com/join/pKFwZ8Zh) | iOS 15+ |
| Android | [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest) 里的 APK，在手机上下载后点开安装 | Android 7.0+，64 位手机 |

Windows 安装包没有签名，从网页下载后第一次运行时，Windows 会弹出「Windows 已保护你的电脑」：点「更多信息」，再点「仍要运行」。以后从网页下载的新版本也会这样。

Android 版暂不上应用商店。第一次安装时，系统会请你允许浏览器「安装未知应用」；有新版本时，应用里会提示并给出下载链接。

## 快速开始

1. 第一次打开时，引导会带你选好英语程度、放进第一本书、连上一个 AI 服务（填它的接口和密钥）
2. 把书拖进书库
3. 打开书，双击任意一个词

AI 服务连同密钥可以在你自己的设备之间同步，全程端到端加密：苹果设备经 iCloud 钥匙串，其他设备经你的网盘，网盘看不到密钥。AI 只收到当前问题需要的上下文。

## 从源码构建

```bash
git clone https://github.com/OA-Creation/lantern.git
cd lantern
npm ci
npm run tauri dev
```

需要 Node.js 22 和 Rust。技术栈：Tauri 2、Rust、SQLite、React、foliate-js。协作约定见 [AGENTS.md](AGENTS.md)。

## 致谢与许可

基于 yicheng47 开发的 [Quill](https://github.com/yicheng47/quill)，是独立维护的版本，并非原项目的官方发行版。保留原始 [MIT License](LICENSE) 及其版权声明。
