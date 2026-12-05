> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# iPhone 学习与记录页修整（包 D）

iPhone 版界面升级的一部分（方案：分工文档「包 D」）。页面结构不变，只修「桌面界面塞进手机」留下的毛刺。一套代码，窄屏用 `max-md:` / `md:`，触屏用 `touch:`，不加手机专用组件。

## 改动

| 页面 | 问题 | 修法 |
| --- | --- | --- |
| 翻卡复习 | 触屏显示 Space / H / Esc 键帽、评分按钮带 1–4 | 键帽行和数字 `touch:hidden` |
| 翻卡复习 | 「显示答案」和首个评分按钮一圈黑框（Mac 也有） | 是页面主动 `focus()` 后浏览器默认焦点环。换成应用自己的琥珀柔环（只在 `:focus-visible`）；触屏不预先聚焦（没有键盘） |
| 翻卡复习 | 主按钮停在屏幕中部，手指够不着 | 触屏下卡片撑满，「显示答案」和评分按钮落到底部；按钮 48pt；加 `data-haptic` |
| 词汇 | 「回顾」卡两列，手机上半宽、标题一词一行 | `grid-cols-1 sm:grid-cols-2` |
| 词汇 | 「翻卡复习」独占一行，四个图标散在下一行 | 合成一行：按钮靠左，四个图标靠右并排 |
| 词汇 | 勾选框 20pt、删除按钮 22pt 且无读屏名 | `tap-44` 扩点按区，补 `aria-label` |
| 笔记 | 「写点什么」按钮挤占正文，日期折成两行 | 窄屏把「还没写字。」那行变成「+ 写点什么」按钮（44pt 高），右侧只剩两个图标；书籍筛选整宽 |
| 书详情 | 返回按钮 20pt 宽 | `min-w-11` |

## 分界

`DictionaryContent`、`QaContent`、`AnnotationsContent`、`ReadingStatsContent` 的标题栏、`menuButton`、滚动容器底部留白归包 A，本包不动。

## 不修（记在 PR）

- 发音按钮（`speech/PronounceButton`）在复习页 28pt、「切换英式发音」19pt：共享组件，阅读页也用，留给后续统一处理。
- 问答页摘录左边线是写死的紫色 `#c084fc`：属于「助手紫改琥珀」，会改变 Mac 外观，本包只允许复习页黑框一项 Mac 变化。
