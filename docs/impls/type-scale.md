# 全应用字号规划：实现交接（给 Opus 5.5 线程）

状态：**maple 已于 2026-12-01 确认，三项全部按推荐**，可以开工（排在动效升级之后，见第 5 节）。

三项决定：
1. 用方案一「补小字」：正文保持 13，只把偏小的一头提上来。
2. 侧栏图标下的字、快捷键这类小标记用 11（现在 10）。
3. 手机版一起按同样规则，只提小字。

## 0. 先读

- 样张（现在 / 方案一 / 方案二逐页截图）：https://claude.ai/artifact/NRvUhx2UuPYMeNeY1Qamby
- 截图原图：`/mnt/project-files/type-scale-2026-12-01/截图/{now,A,B}/`
- 脚本：`/mnt/project-files/type-scale-2026-12-01/脚本/`
  - `measure.cjs`：量每页可见文字的字号分布（要先 `npm run smoke -- --port 1440`）。
  - `gen-css.cjs`、`preview-A.css`、`preview-B.css`：只为截图做的覆盖样式，**不要搬进仓库**。
  - `shot.cjs`：截图。

## 1. 量出来的现状

- `src/**/*.tsx` 里有约 1,900 处 `text-[Npx]`，35 种取值（7 到 28），没有层级变量。数量最多的是 12（464）、11（413）、13（273）、14（157）、10（144）、11.5（90）、12.5（66）、10.5（62）。
- 演示环境十个页面，可见文字按字数算：34% 小于 12px。书籍详情 74%、阅读记录 54%、阅读页排版面板 54%、笔记 52%、设置 39%、首页 26%、生词本 20%、复习 18%、问 AI 12%。
- 小字里有大量整句：书籍详情「这本书对你」的说明 11.5、图表标注 9.5–10；阅读记录的口径说明 10、「14 次会话」9；设置里各处提示句 10–11。
- 标题和正文（13–14）本身没问题。

## 2. 层级表（唯一来源：`src/index.css` 的 `@theme`）

Tailwind 4 的 `--text-*` 主题变量会生成同名工具类，配对的行高用 `--text-*--line-height`。

| 类 | 字号 / 行高 | 用在 | 现在散落的值并到这里 |
| --- | --- | --- | --- |
| `text-micro` | 11 / 14 | 不成句的小标记：快捷键、数字徽标、图表刻度、侧栏图标下的字 | 7 – 10.8 |
| `text-caption` | 12 / 17 | 说明、时间、来源、提示句 | 11 – 12.4 |
| `text-body` | 13 / 19 | 列表、按钮、菜单、卡片里的字 | 12.5 – 13.5 |
| `text-callout` | 14 / 21 | 设置项名称、输入框、AI 回答 | 14 – 14.5 |
| `text-subhead` | 16 / 23 | 分组标题、卡片里的小标题 | 15 – 17 |
| `text-title` | 18 / 25 | 卡片标题、弹窗标题 | 18 – 19 |
| `text-headline` | 22 / 28 | 书名、大数字 | 20 – 23 |
| `text-display` | 26 / 32 | 页标题 | 24 – 28 |

三条规则：
1. 成句的文字最小 `text-caption`（12）。原来写 7–10.8 的地方要逐个看：是一句话就用 `caption`，是小标记才用 `micro`。不能机械地全部映到 11。
2. `text-micro` 只给不成句、位置又紧的东西。没有比它更小的。
3. 组件里不再写 `text-[Npx]`。

变量要放进 `@theme static`（或确认每一档都有工具类引用），否则 Tailwind 会丢掉没被扫描到的变量；`index.css` 里对此有现成说明。

## 3. 不能破坏的约束

1. 书的正文、以及查词卡 / 讲解卡里跟随正文字号的部分不动（由用户在排版里调）。阅读器 iframe 里注入的样式不动。
2. 整个界面的缩放（`--app-zoom`，⌘ 加减号）照旧。
3. `FitLabel` 的 `maxPx`（`NavRail`、`TabBar` 现在是 10）改 11，`FIT_LABEL_MIN_PX` 相应检查；侧栏「阅读记录」四个字在 11 下要放得下，放不下靠 `FitLabel` 自动缩，不加宽侧栏。
4. 手机版（`touch:` 前缀的字号，共约 40 处，11–21）整体不动，只把低于 12 的成句文字提到 12；`touch:text-[Npx]` 同样改用层级类。
5. 不新增文案。
6. 字号变大后不能出现截断或溢出：固定高度的行（`h-7/8/9`、`min-h-*`、`leading-[Npx]`）和固定宽度的列要逐页看。已知要留意：设置左栏说明（方案二下会截断）、`.segmented`（现在 12.5，改 13）、顶行 `.toolbar-group`、书籍详情的图表标注、阅读记录的表格列宽、快捷键标记。

## 4. 怎么做成通用的（不逐处打补丁）

1. `@theme` 里加八档变量。
2. 全仓替换：按第 2 节的并档表把 `text-[Npx]`、`md:text-[Npx]`、`touch:text-[Npx]` 以及零星的 `text-xs` / `text-sm` / `text-base` / `text-lg` 换成层级类。7–10.8 这一段不能批量替换，按规则 1 逐个判断（约 230 处，集中在 `ReadingStats`、`PersonAliasesSection`、`ReaderSettings`、`book-details/CoverageSection`、`BookDetails`、`DictionaryContent`、`settings/*`）。
3. 原来靠字号差 0.5px 区分的层次（例如 11 和 11.5、12 和 12.5）并档后会变成同一档，层次改由颜色（`text-text-muted` / `secondary`）和字重表达，不要为了保留差别再造中间档。
4. 加一条自动检查拦住回潮：ESLint 规则或 `scripts/` 下的检查脚本，禁止 `src/` 里出现 `text-[<数字>px]`，接进 `npm run lint` 和 CI。确有理由的例外（跟随正文字号的卡片、图表里按数据算的字号）用行内注释放行并写明原因。
5. `CLAUDE.md` 的 Conventions 加一条：字号只用八档层级类。

## 5. 分几个 PR

- PR 1：变量 + 检查规则（先设成警告）+ `ui/` 基础控件（`Button`、`Input`、`Select`、`Segmented`、`Toggle` 标签、`Toast`、`OptionMenu`）和外壳（`NavRail`、`PageHeader`、`SettingsModal` 框架、命令面板）。
- PR 2：五个列表页和首页（`HomeDashboard`、`DictionaryContent`、`AnnotationsContent`、`qa/*`、`ReadingStats`、`ProfileContent`）。
- PR 3：书籍详情、复习、设置各分区（`settings/*`）。
- PR 4：阅读页的界面部分（顶栏、面板、`ReaderSettings`、笔记 / X-Ray / 人物面板、卡片的界面文字）。最后把检查规则从警告改成报错。

和动效升级（`/mnt/project-files/motion-2026-12-01/实现交接.md`）会碰同一批文件。两件事由同一个线程顺序做，或者先做完一件再开另一件，不要并行。

## 6. 验收

- `node measure.cjs`：合计里小于 11px 为 0；小于 12px 的只剩 `text-micro`，占比约 12% 以下；逐页输出里（`EX=1`）11px 的样例没有整句。
- 检查规则通过：`rg "text-\[[0-9.]+px\]" src` 只剩带注释的例外。
- 每个 PR 贴改前改后截图（浅色 + 深色，中文 + 英文各一遍，英文更容易溢出），逐页确认没有截断。
- 手机宽度（393px）截图：除了被提上来的小字，其余与改前一致。
- L1 即可（`npm run lint`、`npx tsc --noEmit`、`npm run test:unit`、`npm run smoke:ci`）；不涉及平台差异，不需要 L2。
- 全绿后直接合并并告诉 maple。
