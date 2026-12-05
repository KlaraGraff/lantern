> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# 电脑版动效升级：实现交接（给 Opus 5.5 线程）

状态：**maple 已于 2026-12-01 确认，四项全部按推荐**，可以开工。

四项决定：
1. 整体力度用「灵动」：从某处长出来的东西带约 4% 的轻微回弹。
2. 侧栏换页：页面原地淡入淡出加轻微上浮，只有选中底色滑动，不做整页滑动。
3. 鼠标按下时，按钮和胶囊控件轻微缩小，松开弹回。列表行、书封面不加。
4. 设置里不加动效开关，只跟随系统的「减少动态效果」。

Windows 与 Mac 用同一套。

## 0. 先读

- 样张（可点的迷你窗口，能切换现在 / 克制 / 灵动，能慢放）：https://claude.ai/artifact/GQbH3b5g5fhvCZ5wVn8ZzM
  源文件 `/mnt/project-files/motion-2026-12-01/动效方案.html`。里面的关键帧和时长就是规格，照抄数值即可。
- 现有动效系统：`src/index.css` 的 Motion 段（约 950–1340 行）、`src/components/motion.ts`、`docs/impls/archive/motion-system.md`。
- 手机版路由推入（#178）：`src/components/route-motion.ts`、`src/App.tsx` 里的 `stageRef` 那段。
- 封面展开：`src/utils/book-transition.ts`、`src/hooks/useOpenBook.ts`、`index.css` 末尾的 `::view-transition-*(book)`。
- 翻页：`src/components/page-turn-transition.ts`、`index.css` 的 `reader-page-*`。
- 仓库规则：`AGENTS.md`、`CLAUDE.md`；项目指令里的验证分流。

## 1. 诊断（为什么生硬）

1. **只有入场，没有离场。** `.motion-pop` / `.motion-dialog` / `.motion-palette` / `.motion-scrim` / `.motion-toast-in` 都只在挂载时播一次，关闭就是直接卸载。
2. **电脑版换页是硬切。** 侧栏换工作区只有 `.motion-workspace`（140ms 上浮 6px，旧页瞬间消失）；`/` 到 `/book/:id`、`/flashcards` 以及从阅读页返回没有任何过渡。`route-motion` 只在触屏生效。
3. **选中状态用跳的。** `NavRail`、`.segmented`、设置左栏、`PanelTabs` 的选中底色都是各自元素上的背景色，换选项时直接换位置。
4. **曲线偏急、各写各的。** 时长 90 / 140 / 220 / 260，曲线是固定贝塞尔；翻页另有一套写死的 110 / 120 / 150 / 170 / 220 / 240 和 `ease-in` / `ease-out`；鼠标按下没有反馈（按压缩放只在 `pointer: coarse`）。
5. **减少动态效果的处理不统一。** 有的 `animation: none`，有的减半时长只留淡入。

## 2. 不能破坏的约束

1. 只用 `transform` / `opacity` / `filter` 做动画（现有规则①）。不引入动画库（`motion-system.md` 的结论仍然有效）。
2. 入场动画继续 `fill: backwards`，不用 `both`（`index.css` 里有原因：`both` 会让弹窗变成 `position: fixed` 后代的包含块，拖拽预览会飞走）。离场动画结束后元素即卸载，可以用 `forwards`。
3. 动画不挡操作：进行中可以点击、输入、再次切换；连续触发时从当前状态接着走，不排队。
4. 最低系统 macOS 12（Safari 15 内核）。`linear()`、View Transitions 不支持时必须自动退回现在的行为，不出现半截动画。`npm run check:reader-compat` 要保持通过。
5. 手机版现有行为不变：推入推出、底部弹层、按压缩放保留，只是改从同一套变量取值。
6. 卡片弹出定位仍走 #163 的共用模块，不动定位逻辑，只在它给出的 `transform-origin` 上加离场。
7. 不新增用户可见文案，不新增设置项。
8. 不在 maple 的 Mac 上弹窗口。

## 3. 共用件（四个，先做这些，场景只是接上去）

### 3.1 变量（`src/index.css` Motion 段）

| 变量 | 现在 | 改成 | 用在 |
| --- | --- | --- | --- |
| `--motion-instant` | 90ms | 100ms | 悬停、按下 |
| `--motion-exit` | 无 | 150ms | 一切离场（面板除外） |
| `--motion-fast` | 140ms | 280ms | 菜单、卡片、切换控件、开关 |
| `--motion-base` | 220ms | 360ms | 弹窗、提示条、面板、翻页 |
| `--motion-travel` | 260ms | 440ms | 换页、封面展开 |
| `--spring-smooth` | 无 | 见下 | 移动距离长的：换页、面板、翻页 |
| `--spring-bouncy` | 无 | 见下 | 从某处长出来的：菜单、卡片、弹窗、选中底色、开关 |
| `--ease-exit` | 无 | `cubic-bezier(0.4, 0, 1, 1)` | 离场 |

弹簧用 CSS `linear()`，旧内核回落到现有贝塞尔：

```css
:root {
  --spring-smooth: cubic-bezier(0.16, 1, 0.3, 1);      /* 回落 */
  --spring-bouncy: cubic-bezier(0.32, 1.3, 0.6, 1);    /* 回落 */
}
@supports (transition-timing-function: linear(0, 1)) {
  :root {
    /* 临界阻尼，不过冲 */
    --spring-smooth: linear(0, 0.057, 0.18, 0.321, 0.455, 0.573, 0.671, 0.75, 0.812, 0.86, 0.896, 0.924, 0.944, 0.96, 0.971, 0.979, 0.985, 0.989, 0.992, 0.994, 0.996, 0.997, 0.998, 0.999, 1);
    /* 阻尼比 0.72，过冲 3.8% */
    --spring-bouncy: linear(0, 0.05, 0.167, 0.315, 0.468, 0.61, 0.733, 0.832, 0.908, 0.963, 1, 1.023, 1.034, 1.038, 1.037, 1.033, 1.028, 1.022, 1.016, 1.011, 1.007, 1.004, 1.002, 1, 0.999, 0.999, 0.999, 0.999, 1);
  }
}
```

弹簧前 40% 的时间走完约九成路程，所以时长数字变大但体感不变慢。`--ease-out-soft`、`--ease-in-out-soft` 保留；`--ease-spring` 改为指向 `--spring-bouncy`，`--ease-spring-strong` 保留给 `.motion-check-pop`。

`src/components/motion.ts`：`MotionDuration` 加 `exit` / `travel`，`MotionEasing` 加两条弹簧和 `exit`，回落值同步；`dock-morph.ts`、`BottomSheet.tsx`、`useDockTransition.ts`、`route-motion.ts` 里写死的毫秒数改从这里读。

### 3.2 「在场」开关：`usePresence`（新，`src/components/presence.ts`）

现在约 60 处是 `open && <X/>` 或 `if (!open) return null`，所以没法播离场。做一个钩子统一处理：

```ts
const { mounted, state, ref } = usePresence(open); // state: "open" | "closing"
if (!mounted) return null;
return <div ref={ref} data-state={state} className="motion-pop surface-menu">…</div>;
```

- `open` 变假后保持挂载，标 `data-state="closing"`，等该元素自己的 `animationend`（再加一个 `--motion-exit` + 50ms 的超时兜底）后卸载。
- 减少动态效果、或元素没有离场动画时立即卸载。
- 关闭中再次打开：取消离场，直接回到 `open`。
- 关闭中的元素 `pointer-events: none`、`inert`，焦点在开始关闭时就交还，不等动画。

CSS 里每个入场类配一条离场规则，离场是入场的反向、更短、不过冲：

| 类 | 入场（灵动） | 离场 |
| --- | --- | --- |
| `.motion-pop` | `opacity 0→1`、`scale(.9)→1`、`blur(6px)→0`，`--motion-fast` `--spring-bouncy` | `opacity→0`、`scale(.94)`，140ms `--ease-exit` |
| `.motion-palette` | `opacity`、`translateY(-10px) scale(.96)→none`、`blur(6px)→0`，300ms `--spring-bouncy` | `translateY(-6px) scale(.98)`、`opacity→0`，`--motion-exit` |
| `.motion-dialog` | `opacity`、`scale(.94) translateY(12px)→none`，`--motion-base` `--spring-bouncy` | `scale(.97) translateY(6px)`、`opacity→0`，180ms |
| `.motion-scrim` | `opacity`，200ms linear | `opacity→0`，180ms |
| `.motion-toast-in` / `.motion-drop-in` | `translateY(±16px) scale(.96)→none`，`--motion-base` `--spring-bouncy` | 原路退回 12px、`opacity→0`，200ms |

`blur` 只加在半透明外壳（`.surface-menu`、`.surface-palette`）上；不透明的内容卡片（查词卡、讲解卡、翻译卡）只做缩放和淡入。

要接入的文件（全部走同一个钩子，不留手写的开合）：

- 菜单类：`BookContextMenu`（两处）、`ui/OptionMenu`、`ShelfChips`、`HighlightToolbar`、`ReaderContextMenu`、`AiPanel` 里两处菜单、`settings/MarkerStyleSettings`、`DictionaryContent` 导出菜单、`ui/Select` 的下拉。
- 命令面板：`command-palette/CommandPalette`、`ReaderChapterPalette`。
- 弹窗：`SettingsModal`、`McpApprovalDialog`、`DeleteBookDialog`、`ClearVocabProfileDialog`、`EditMetadataModal`、`IndexManagerModal`、`ReaderExportDialog`、`ReaderDiagnosticsPanel`、`settings/{Confirm,RestoreBackup,ResetData,DensityHelp}Dialog`、`onboarding/OnboardingCard`、`DictionaryContent` 的确认框、`ReadingStats` 隐私框、`BookOpenCard`。后面这一组现在连入场类都没挂，一并补上。
- 卡片：`use-popover-position.ts`（`ExplainPopover`、`TranslationPopover`、`FootnotePopover` 都经过它，在这一处加离场即可）、`learning-card/LearningCardController`、`DictionaryCard`。
- 提示条：`ui/Toast`、`toast-stack.tsx`。多条堆叠时其余的用 `translate` 过渡平滑让位。

### 3.3 选中底色：`SlidingIndicator`（新，`src/components/ui/SlidingIndicator.tsx`）

一个绝对定位的底色块，量出当前选中项的 `offsetLeft/Top/Width/Height`，用 `transform`（横向再加 `width`）移过去，`--motion-fast` × 1.15（约 320ms）`--spring-bouncy`。首次渲染、窗口尺寸变化、减少动态效果时直接到位不播动画。用 `ResizeObserver` 跟随标签文字变化（语言切换、`FitLabel` 缩字）。

接入：`NavRail`（竖向）、`ui/Segmented` 即 `.segmented`（横向）、`SettingsModal` 左栏（竖向）、`ui/PanelTabs` 和 `ReaderRightSide` 的标签下划线（横向）、手机版 `TabBar`（横向，可选，随手接上）。各处把选中项自身的背景色去掉，交给这一块。

### 3.4 换页入口：扩展 `route-motion.ts`

把 #178 的逻辑从「只有触屏」扩成全平台，一处决定、页面不用知道：

```ts
type RouteMotion = "peer" | "push" | "pop" | "book-open" | "book-close" | null;
routeMotion(navigationType, fromPath, toPath): RouteMotion
```

- `peer`：侧栏五个工作区之间。注意工作区切换是 `Home.tsx` 里的 `activeFilter` 状态，不是路由，要走同一个入口（见下）。
- `push` / `pop`：`/` ↔ `/book/:id`、`/` ↔ `/flashcards`，按 `useNavigationType()` 判前进后退。
- `book-open` / `book-close`：进出 `/reader/*`。

执行方式：有 `document.startViewTransition` 时用它（旧页的画面留着做离场，新页同时入场），把 `book-transition.ts` 里「等路由提交再 resolve」的做法提成通用的 `runRouteTransition(kind, update)`，在根元素上标 `data-route-motion="peer|push|pop|book-open|book-close"`，样式全在 `index.css`：

| 关系 | 旧页 | 新页 |
| --- | --- | --- |
| `peer` | `opacity→0`，110ms linear | `opacity 0→1`、`translateY(8px)→none`，260ms `--spring-smooth` |
| `push` | `translateX(-8%)`、`opacity→0`，300ms `--spring-smooth` | `translateX(14%)→none`、`opacity 0→1`，`--motion-travel` `--spring-smooth` |
| `pop` | 上一行左右对调 | 同上对调 |
| `book-open` | 现有的封面展开，时长改 460ms、曲线 `--spring-smooth` | |
| `book-close` | 阅读页缩回封面（把返回时的目标封面用 `nameBookCover` 标上），380ms `--spring-smooth`；找不到封面时退成 `pop` | |

- 侧栏 `NavRail` 和窗口顶行不参与过渡：给它们各自的 `view-transition-name`，只让内容区换。
- 没有 View Transitions 的内核：保留现在的做法（只给新页播入场，`element.animate`），也就是今天手机版的行为，电脑版同样生效。
- 手机版（`pointer: coarse`）继续用现在的 28% 推入参数，从同一个 `routeMotion()` 取方向。
- 独立阅读窗口（`reader-*`）没有书架可回，不做 `book-close`。
- 过渡期间再次导航：`skipTransition()` 后直接开始新的。

## 4. 分几个 PR（按顺序，前一个合了再开下一个）

### PR 1 — 变量、弹簧、「在场」开关
- 3.1 全部；3.2 的钩子和离场样式；接入 3.2 列出的全部文件。
- 统一减少动态效果（第 5 节）。
- 单测：`tests/presence.test.ts`（打开、关闭等动画、关闭中再开、超时兜底、减少动态效果立即卸载）。
- 验收：`rg "motion-(pop|dialog|palette|scrim|toast-in|drop-in)" src` 的每一处都经过 `usePresence`；`rg "surface-(menu|dialog|palette)" src -l` 的每个文件都挂了对应的 `motion-*` 类；弹窗里的拖拽预览（设置里的排序列表）位置正常。

### PR 2 — 选中底色、开关、按下反馈
- 3.3 的组件并接入五处。
- `ui/Toggle`：圆点 `transition-transform` 改 `--motion-fast` `--spring-bouncy`。
- 按下反馈：把 `index.css` 里触屏的按压规则扩到鼠标，范围收窄到按钮和胶囊（`button`、`[role="button"]` 中带 `rounded-full` 的那类用一个 `data-pressable` 或在 `Button` / `.toolbar-group > button` / `.segmented` 外的胶囊上统一加类，不要全局套所有 `button`）。按下 `scale: .97`、`--motion-instant`；松开 260ms `--spring-bouncy`。仍然用 `scale` 属性，不占 `transform`。`data-press="none"` 继续可退出。
- 验收：侧栏、切换控件、设置左栏在连续快速点击时底色不抖、不停在半路；窗口缩放 80% / 125% 下底色与选中项对齐；键盘 Tab 切换同样滑动。

### PR 3 — 换页
- 3.4 全部。`Home.tsx` 的 `.motion-workspace` 换成 `peer`；删掉 `App.tsx` 里只管触屏的那段，改成通用入口。
- 单测：扩 `tests/route-motion.test.ts`，覆盖五种关系和独立窗口。
- 验收：L2 在 macOS 和 Windows 运行器各录一次真窗口（复用 `e2e-pages.yml`），侧栏和顶行在换页时不闪；从阅读页返回落回对应封面；旧内核路径用 Playwright WebKit 关掉 `startViewTransition` 验一次。

### PR 4 — 阅读页
- 翻页：`reader-page-*` 的时长曲线全部改从变量取。平滑滑动 340ms `--spring-smooth`，新旧两页同时移动；渐隐改成 200ms 交叉淡入淡出；覆盖 340ms `--spring-smooth`，新页边缘加一道阴影、旧页同时左移 8% 并略暗。三种方式和「无动画」的设置项不变，默认值不变。
- 浮动面板（`ReaderLeftSide`、`ReaderRightSide`、`ReaderSettings`）：进入 380ms `--spring-smooth`，离开 240ms `--ease-in-out-soft`。
- 顶栏自动隐藏、书签角、进度条：只换变量。
- 设置切换分区（放这里或 PR 2 都行）：右侧内容旧的 90ms 淡出，新的 240ms `--spring-smooth` 淡入并按上下方向位移 10px；不做高度动画。
- 验收：连续快速翻页不卡、不叠两层；PDF 和 EPUB 都验；`npm run check:reader-compat` 通过。

## 5. 减少动态效果（一条规则）

`prefers-reduced-motion: reduce` 时：所有位移、缩放、模糊、弹簧取消，只留不超过 100ms 的线性淡入淡出；选中底色直接到位；翻页直接换页；换页只做 100ms 交叉淡入。把 `index.css` 里现有的两段处理（一段 `animation: none`、一段减半时长）合成这一条。Windows 上关闭系统的「动画效果」走的是同一个媒体查询，不用另写。

## 6. 每个 PR 都要做的

- L1：`npm run lint`、`npx tsc --noEmit`、`npm run test:unit`、`npm run smoke:ci`。动画用 Playwright 录屏或在入场 / 中途 / 结束三个时间点截图，贴进 PR。
- L2：PR 3 必做（见上）；其余 PR 只要 L1。
- 全绿后直接合并并告诉 maple。

## 7. 不做的

- AI 回答逐字显现、书架首次加载依次出现、答案卡「停靠」到右侧、手机版底部弹层：已经做对了，只换变量。
- 列表增删的收拢动画、数字滚动：本次不做。
- 设置里的动效开关：maple 定了不加。
