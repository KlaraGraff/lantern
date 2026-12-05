> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# 阅读器装饰改成增量：实现计划（性能包 5）

状态：规划线程 12-02 审过通过，审阅意见已并入下面「§7 审阅后的修改」，与正文冲突时以 §7 为准。依据：`docs/reviews/performance-architecture-review-2026-12-02.md` 第四节、第五节第 5 步；执行包「包 5」；包 1 结果（PR #201，main `d7357c2`）。没有界面变化，不需要设计提示词。

## 0. 现在慢在哪（包 1 之后，云端 Chromium，同一台机器）

改前数字（main `d7357c2` + 测量分支探针，每个探针 3 遍）见 §6。剖析（`marks-profile.cjs`，查一次词 = 触发一次 `lookup-record-changed`）：

| 场景 | 一次查词 | 主要开销（自身时间） | 计数 |
| --- | --- | --- | --- |
| 普通长章节（《荒凉山庄》最长一章，300 条规则，530 个生词） | 182–235 ms | 重包单词标记 `splitText`/`normalize`/`insertBefore` 约 100 ms；`getBoundingClientRect` 35–52 ms（行间释义量位置，前面刚改过 DOM，每次都强制重排）；CFI 解析 `epubcfi.js parser`/`getChildNodes` 约 30 ms | `resolveCFI` 1,609 次、`getCFI` 19 次、TreeWalker 157 个 |
| 超大章节只有生词（80 个本章、1,500 个别处） | 179–276 ms | `getBoundingClientRect` 63–116 ms；CFI 解析约 60 ms | `resolveCFI` 4,820 次（每个生词每次刷新解析 3 遍：覆盖层、行间释义、章末提示）、TreeWalker 480 个 |
| 切回窗口 | 0 ms | — | 包 1 已解决重画，但仍取四个列表 |

结论：慢的三样（重包整章标记、重复解析几千个 CFI、改完 DOM 再量位置导致的强制重排）都来自「每次整份重做」，没有哪一样单独去掉就能到 50 ms，所以按方案做完整版。

一次查词现在做的事：
1. `lookup-record-changed` → `refreshAnnotations()`：重取 `list_highlights` / `list_vocab_words` / `list_lookup_occurrence_marks` / `list_notes` 四份整本书的列表。
2. `applyAnnotations`：对**每个**生词 `resolveCFI` → `anchor`（新建 Range）→ `textRangeWithinRange`（再建 Range）→ `getCFI`，再和已画的比对。
3. `applyFoliateMarkerStyles`：整章拆掉单词标记、整章重新分词、重新包。
4. `applyPassiveVocabAnnotations`：每个已加载章节先整份拆掉行间释义 / 句译 / 织入，再全部重装；章末提示把每个生词的 CFI 再解析一遍（每个一个 Range）。
5. 打开了「查过的词自动标记」时，`ensure_word_mark_rule` 之后还有一次 `word-mark-changed` → 重取规则和例外 → 再做一遍 3 和 2。

而这一次查词实际改动的，最多是**一个词**：这个词的生词行（观察区或熟练度）、这个词的一条规则或一个查词位置。

## 1. 总体做法

两块新东西，对应方案第四节的「数据仓」和「装饰引擎」：

```
标记仓 MarkStore（每本书一个，纯 TS）
  打开时取一次：划线、生词、查词位置、笔记锚点、规则、例外
  之后只按「带内容的通知」改：某个词变了 → 只取这个词的几行
  每次改动产出一份「变了什么」：changedWords、highlightsChanged、notesChanged
        │
        ▼
装饰引擎 DecorationEngine（每个已加载章节一份状态，挂在 Document 上）
  覆盖层（foliate overlay：生词、查词位置、划线、笔记）  按 CFI 比对，只增删变了的
  单词标记层（<lantern-mark>）                            本章词表 + 按词增删
  行间释义 / 句译 / 织入 / 章末提示 / 读完提示           输入签名没变就不动；变了只重装这一章
```

整章重画（今天的路径）保留为兜底，由引擎在三种情况自己选：章节刚加载、样式整体变化（标记样式、字体、匹配范围、显示开关）、增量要动的词超过阈值（暂定本章词表的 1/4，比整章重画还贵时）。另有一个开关强制全走兜底（§5）。

## 2. 第一次合并：标记仓和带内容的通知（行为不变）

### 2.1 标记仓 `src/pages/reader/mark-store.ts`

- 状态：`highlights`、`vocab`、`lookupOccurrences`、`noteAnchors`、`rules`（启用的规则）、`exceptions`，外加 `revision`（见 2.3）。
- `loadAll()`：今天 `refreshAnnotations` 和 `useFoliateView` 打开时那 6 个列表调用，搬进来，一次取齐。
- `applyWordChange(word)`：调新命令 `reader_marks_for_word`（2.2），用返回的几行替换仓里这个词的条目（生词按 `word` 不分大小写，规则、例外、查词位置按 `normalized_word`）。
- `reloadHighlights()` / `reloadNotes()`：划线、笔记不按词组织，变了只重取这一份。
- 每个改动返回 `MarkDelta = { words: Set<string>, highlights: boolean, notes: boolean, full: boolean }`，交给装饰引擎。
- 规则展开词形（`expandWordForms`）留在仓里做，仓对外给的是「要标的词」集合。

### 2.2 后端：两条只读命令，不改表结构

| 命令 | 返回 | 用在 |
| --- | --- | --- |
| `reader_marks_for_word(book_id, word)` | 这个词在这本书的生词行、规则、例外、查词位置（各 0–几行） | 带词的通知 |
| `reader_marks_revision(book_id)` | 一个字符串：六张表按这本书的 `count`、`sum(updated_at)` 拼起来 | 切回窗口 |

两条都是读连接上的一次查询，加 `#[tauri::command(async)]`，写单元测试（写入一条后两条命令的返回要变、无关的书不变）。

执行包写的是「需要后端在通知里带上内容时，只加事件载荷」。这里选了「通知带词、仓按词取几行」，没有选「写命令把改后的行直接塞进通知」，理由：写这些数据的命令有十几处（查词、收词、复习、改熟练度、MCP、同步回放），逐个改返回值面太宽；按词取一次只读几行，同样做到「查完一个词，四个列表 0 次」。**请规划线程确认这个替换可以。**

### 2.3 通知

- 现有事件名不变（`lookup-record-changed`、`vocab-changed`、`word-mark-changed`、`lookup-mark-changed`、`highlight-changed`、`note-changed`），`detail` 里加一个可选的 `word`。
- 带 `word` 的 → `applyWordChange(word)`；不带的 → `loadAll()`（今天的行为，之后由引擎按差异画，见第 3 节）。所以漏改的发出点只会慢，不会错。
- 加 `word` 的发出点（查词这条路上的全部）：`LearningCardController` 的 `save_lookup_record` 之后；`Reader.tsx` `handleLookupSuccess` 里 `ensure_word_mark_rule`（带回后端返回的规则词，词形匹配时可能是原形）和 `ensure_lookup_occurrence_mark`；`notifyReaders` 的几处 `vocab-changed`（`useDictionary`、`DictionaryContent`、`ExplainPopover`、`TranslationPopover`）有词的都带上。右键菜单那几处（改例外、开关规则）也带上，它们后面原本跟着的 `await refreshAnnotations()` 留着不动（它们不在查词这条路上）。
- 跨窗口：`notifyReaders` 已经把同样的 `detail` 发给别的阅读窗口，`useReaderNavigation` 收到后现在调 `refreshAnnotations()`，改成转成同名 DOM 事件交给仓（带 `word` 的走按词）。
- **切回窗口**：先调 `reader_marks_revision`，和仓里记的一样就什么都不做（列表 0 次、重画 0 次）；不一样才 `loadAll()`。这条覆盖同步回放、MCP 写入这些不发通知的来源，和今天 focus 重取的作用一样。
  - 差别一处：查词位置的淡出程度由阅读曝光决定，曝光表不进 revision（读书时每页都在写，进了就等于每次都不一样）。今天切回窗口会顺带更新淡出；改后要等下一次任何标记变化或重开书。淡出本来就按章、按次数缓慢变化，我认为可以接受。**请规划线程确认。**
- `useFoliateView` 打开书时取规则、例外的那段搬进仓（只是挪位置，打开流程的顺序不动；包 7 的范围不碰）。

### 2.4 第一次合并的验收

- 画法完全不变：仓改完后仍调今天的整章重画三件套。
- 硬门槛测试（`tests/` 新增，用假 `invoke` 计数）：一次带词的查词通知之后，`list_highlights`、`list_vocab_words`、`list_lookup_occurrence_marks`、`list_notes` 调用 0 次；切回窗口 revision 没变时 0 次、变了时各 1 次。
- 现有测试全过；`smoke:ci` 全过（harness 补两条新命令的夹具，从同一份夹具数据里筛）。

## 3. 第二次合并：增量绘制

### 3.1 覆盖层（生词、查词位置、划线、笔记锚点）

`applyAnnotations` 已经按 CFI 比对、只增删变了的，慢在**每次都把所有生词的位置重新解析一遍**（每个生词 2 个 Range + 一次 `getCFI`）。改成：

- 每个章节文档一张解析缓存：`(生词 CFI, 词) → 可见 CFI | 不可解析`。文档换了（章节重新加载）缓存跟着丢。单词标记和释义的包裹元素都是 CFI 透明的，所以可见 CFI 在同一份文档里不会变。
- 解析只对缓存里没有的做。`resolveCFI` 只解析出章节号的结果也缓存，别的章节的生词不再碰文档。

### 3.2 单词标记层

- **本章词表**：章节第一次画单词标记时，走一遍文本节点、分一次词，建 `词 → 含这个词的段落（块级元素）` 的索引。记段落、不记文本节点和偏移：包标记会拆文本节点，但不会换段落，所以索引在本章整个生命周期里都有效。
- 每个 `<lantern-mark>` 加 `data-word`（规范化后的词）。
- 状态（`WeakMap<Document, …>`）：已标的词集合、待处理的段落、已标数量（保留 20,000 上限）。
- **加一个词**：查词表拿到那几个段落，只在这些段落里分词、包。**删一个词**：`querySelectorAll` 按 `data-word` 找到这些标记，拆掉，受影响的父节点各 `normalize()` 一次。**例外变了**：先删后加这一个词。
- 仓给出的「要标的词」和状态里的「已标的词」直接求差，所以按词的通知、整份重取、词形范围切换走的是同一段代码，不按来源分叉。差太多时（§1 的阈值）退回整章重画。
- **章节加载分片**：先画当前页所在的段落（用 foliate 现有的可见范围判断，`range.intersectsNode`，不新建 Range），其余段落按文档顺序分片，每片 ≤ 8 ms，用 `setTimeout(0)` 接续，不用 `requestIdleCallback`。分片中途来了增删：加的词在已处理段落里立刻包、未处理段落轮到时按当时的词集合包；删的词直接拆。所以不需要等分片结束。
- 标记样式、字体只改 `<style>` 的内容，不重新包（今天每次都整章重包）。

### 3.3 行间释义、句译、织入、章末提示、读完提示

这几层的排版本身是整章的（每屏条数上限、页边栏排位、整章统一行高），做成「按词增删」会把它们的布局规则拆散，收益也小（一章里释义最多每屏几条）。做法：

- 每个章节文档算一个**输入签名**：落在本章的生词（id、词、释义、熟练度、CFI）、预注释 / 句译 / 织入条目、相关设置、窄窗口、主题。签名和上次装的一样就整层跳过；不一样只重装这一章（不再把所有已加载章节都拆了重装）。
- 判断「哪些生词落在本章」用 3.1 的解析缓存，不再每次 `anchor`。
- 章末提示不再为每个生词留一个 Range（今天 `chapterWordRanges`）：存 CFI，点击词时才解析那一个。
- 一次查词如果没改到本章的释义输入（多数情况），这一层 0 工作；改到了（本章新收了一个生词且被动释义开着），重装本章，代价和本章释义条数成正比。

### 3.4 「活着的 Range 不随使用增长」做成通用规则

逐个过 `results/1.md` 列出的地方：

| 位置 | 现在 | 改成 |
| --- | --- | --- |
| `epubcfi.js` `toRange`（经 `epub.js anchor`） | 每次解析一个 | 函数本身不动（返回 Range 是它的约定）；调用方用 3.1 的缓存，不再每次刷新都解析 |
| `paginator.js` `getVisibleRange` 的 `acceptNode` | 每个文本节点一个，每翻一页约 140 个 | 整个函数复用一个 |
| `paginator.js` `bisectNode` / `makeRange` | 每步 2 个 | 每个文档两个可复用的，函数内复用 |
| `reader-interaction.ts` `rangeForFlatSegment`（经 `textRangeWithinRange`） | 每个生词一个 | 只在 3.1 缓存没命中时建，结果算完 CFI 即丢；接口加一个可传入的复用 Range |
| `pregloss.ts` `preglossRange`、`sentence-gloss.ts` `sentenceRangeAfter` | 每条一个 | 只在重装时调用（3.3 之后不再每次刷新），量测和安装共用同一个 |
| 章末提示 `chapterWordRanges` | 每个生词一个，一直留着 | 存 CFI，点击时解析 |

`public/foliate-js/` 原地改，按 `LANTERN.md`；改完跑 `npm run build`（会转译并跑 `check-reader-compat`）。

### 3.5 兜底开关

`src/pages/reader/decoration-engine.ts` 里一个开关：`localStorage["lantern.decorations.fullRepaint"] === "1"` 时所有变化都走整章重画（等于第一次合并之后的状态）。不加界面；出问题时在开发者工具里一行切回。读写都包 try/catch。

### 3.6 第二次合并的验收

- 硬门槛测试（给 `document.createRange` 计数）：查一次词（带词通知，加一条规则 + 一个查词位置）新建的 Range ≤ 2；翻一页新建的 Range ≤ 2；切回窗口没变时重画 0 次、列表 0 次。
- **两条路径比对 DOM**：同一章，先增量加 / 删 / 改例外若干词，再对同一份数据走整章重画，两边 `body.innerHTML` 相同（单元测试 + 一个 Playwright 探针）。切换标记样式走整章重画。
- 包 1 的测试（重画 10 遍节点数不变、跨元素的词、例外）全部保留并对增量路径各跑一遍。
- `node scripts/check-reader-compat.mjs`、`npm run test:unit`、`npm run lint`、`npm run smoke:ci` 全绿。

## 4. 不做的事

- 不用 CSS 高亮接口、`requestIdleCallback`。不改标记的样子和交互。不动 `Reader.tsx` 的打开流程（只改那几处发通知的地方）。
- 行间释义不做按词增量（理由见 3.3）。
- `passive-vocab.ts` 不在执行包的「只准改」名单里。3.3 的做法不需要改它（签名和跳过都在调用方）；如果实测发现非改不可，先回来问。

## 5. 风险和回退

- 最大的风险是增量画出来和整章重画不一致（重叠、例外、词形）。用 3.6 的 DOM 比对兜住，另有 3.5 的开关。
- 每次合并单独可回退，不动数据。两条新命令只读。
- 停手规则照执行包：第一次合并若让任何行为变了，先修到不变；增量绘制连续两版到不了 100 ms 以内，停下带剖析结果回来。

## 6. 怎么量，目标

同一台机器（云端 Linux 4 核，headless Chromium），改前 = main `d7357c2`，测量分支探针，每个 3 遍。探针 `marks.cjs` 的「查一次词」事件改成带 `bookId`、`cfi`、`word`（真实查词发出的样子；旧代码不读 `word`，所以改前数字不受影响），另加 Range 计数一列；改动给 0A 合进去。

| 场景（改前，ms，3 遍 × 每遍的第 1/2/3 次） | 改前 | 目标 |
| --- | --- | --- |
| 普通长章节查一次词 | 第 1 次 219–247，第 2 次 120–144，第 3 次 180–194 | ≤ 50 |
| 只有生词（80 个）的超大章节查一次词 | 171–243 | ≤ 50 |
| 超大章节 300 条规则查一次词 | 第 1 次 360–441，第 3 次 538–763（1.5–2.1 倍） | ≤ 50，第 3 次 ≤ 第 1 次 1.3 倍 |
| 超大章节 1,000 条规则查一次词 | 213–353 | 只记录 |
| 超大章节换章：300 条 / 1,000 条规则 | 375–419 / 453–537 | 首屏 ≤ 300 |
| 切回窗口，标记没变 | 0 ms，但四个列表各取 1 次 | 0 ms，列表 0 次 |
| 翻页 | 0（1,000 条时偶有 65） | 不变；新建 Range ≤ 2 |

原始日志：`/mnt/project-files/perf-review-2026-12-01/results/5-raw/before/`。

合并后给本机验证线程一张交接单：Mac headless WebKit 重跑四个 `marks` 探针。

## 7. 审阅后的修改（规划线程 12-02，以此为准）

全文：`/mnt/project-files/perf-review-2026-12-01/results/5-plan-review.md`。

1. **通知带词 + `reader_marks_for_word`：通过**，替换「只加事件载荷」。条件：
   - Rust 契约测试：查词路上每个写命令（`save_lookup_record`、`ensure_word_mark_rule`、`ensure_lookup_occurrence_mark`、收词、改熟练度）之后，通知里那个词经 `reader_marks_for_word` 取回的行，必须盖住六个列表前后对比的全部变化。用例含变形词（查 ran、规则记成 run）、大小写、撇号、连字符。
   - 仓的按词取数和整份重取排成一条队，不并发。
   - `reader_marks_revision` 的取数范围和六个列表的 WHERE 逐一相同（共用 SQL 条件）；测试矩阵覆盖六张表的增、删、每种会改变画面的改。发现哪条写路径不更新 `updated_at`，先报规划线程，不在 revision 里打补丁。
   - 两条命令放新文件 `src-tauri/src/commands/reader_marks.rs`。
2. **淡出不退步**：revision 里加「所有带标记的词的 `min(unaided, 4)` 之和」，只在可能换档时变。**换章时也查一次 revision**，变了才 `loadAll`，再按差异画。
3. **释义层**：不按词增量，但探针分两种报数：A 查一个不改变生词的词；B 查一个落在当前屏的新词（被动释义开）。普通章节 A、B ≤ 50 ms；超大章节 A ≤ 50 ms、B ≤ 100 ms。签名没变整层跳过作快路径；B 达不到时改成「算出该装的，和已装的比，只动差异；候选所在屏缓存，先量后改」，`passive-vocab.ts` 为此可以改。
4. **兜底开关改用设置表的键**（不用 localStorage）：`reader_incremental_decorations`，不加界面，默认增量，设成 `false` 全部整章重画。
5. 必须补：
   - `getVisibleRange` 只复用内部临时 Range，返回值必须是新对象（外面留着 `lastLocation.range`）；`bisectNode` 同理。
   - 分片：每次 `relocate` 时还有没画的段落，先同步画完可见页；验收页数和当前页首字在分片期间不变，会改字宽的样式不分片；量超大章节分片期间最长帧，若每片都引发整章重排就减少片数或只先画前后几页。
   - 探针按真实流程发两个通知（`lookup-record-changed` 之后 `word-mark-changed`），改前改后都这样量。
   - 同一个词间隔很近的通知合并成一次取数、一次绘制。
   - DOM 比对测试加固定种子的随机序列（《荒凉山庄》那一章，≥ 200 步加词、删词、改例外，隔若干步和整章重画比）；手写用例含相邻两词先后加、删了再加回、大小写变体、撇号、连字符。

## 8. Mac 基线之后补（规划线程 12-02，以此为准）

依据 `/mnt/project-files/perf-review-2026-12-01/results/Mac基线-结论与预算修订.md`：Mac 的 WebKit 在分栏排版下，章节 DOM 每改一次就整章重排（超大章节一次 84 ms，同机 Chromium 0.9 ms）。脚本时间是小头，排版次数是大头。

1. 一次操作里先把三层（覆盖层、单词标记、释义层）所有 DOM 写完，再读位置；写和读不交替。一次查词至多触发一次排版。
2. 章节加载分片改成自适应：实测第一片之后的排版耗时，便宜就继续分片，贵就把剩下的一次画完；尽量赶在这一章第一次排版之前画。不按浏览器名字写死。
3. 验收分内核。Chromium 目标不变。Mac：普通长章节查完一个词 ≤ 50 ms；超大章节至多一次排版（≤ 实测单次排版的 1.3 倍，约 110 ms）；超大章节换章 ≤ 550 ms，且带标记不比不带标记多 100 ms 以上。
4. 探针加「强制排版次数」计数（不抖），做成硬门槛：一次查词 ≤ 1 次。
5. 云端用 WebKitGTK（`scripts/e2e-ui-latency.mjs`，Xvfb）看排版次数趋势；最终 Mac 数字由本机验证线程后台复测，不排 GitHub macOS 运行器。

## 9. 实际做法（第二次合并，12-02）

和上文不同的地方以本节为准。

- **单词标记层**：`syncWordMarks`（`reader-interaction.ts`）实现了上面的做法：增量路径，`data-word`，「词 → 段落」索引。整章画的时候顺带建索引，不再单独走一遍。章节加载**没有分片**：交替测量下（同机、同一章，改前后各 3 次）换章耗时 472–582 ms 对 522–537 ms，没有变慢；而 §8.2 说在 WebKit 上分片可能比一次画完更卡。所以只保留一次画完，是否要分片等 Mac 数字再定。碰到 20,000 条上限的章节一律走整章重画，因为上限截掉哪些和所有词都有关。
- **覆盖层**：缓存的是「解析一次的位置」（章节号 + `anchor`），按 CFI 存，`ResolvedLocation`；可见 CFI 每份文档存一份。
- **释义层**：按审阅意见做成「先算出该有的，再和已装的比，只动差异」（`updatePassiveVocabAnnotations`）。条件：只有本章生词变了，排版输入（屏宽、方向、行距、窄窗口、对开、样式、上限）都没变，没开预注释、句译和织入，也不是页边栏样式。不满足任一条件就重装本章。每个生词落在第几屏沿用上次整章安装时的测量；新出现的词只量它自己，而且在任何写入之前量。和整章安装的区别在于：新词是在已有释义的排版下量的，整章安装是在拆掉释义之后量的，两者只可能在屏边界上差一屏。随机比对（见下）没有碰到这种情况。
- **章末提示、读完提示**：输入没变就跳过。点击章末提示里的词时才解析位置。回调都经由 ref 调用，所以跳过重装不会留下旧回调。
- **先写后读**：一次绘制的顺序是：单词标记层，章末和读完提示，释义层（先量新词，再改），最后是覆盖层（它加注释时会量矩形）。行间释义的 `spreadGlosses` 原来每条释义都「插一个测量用的 span → 量 → 删」，每条都强制排一次版。现在改成先读完所有样式，再一次插好全部 span，读一遍，最后一起删。
- **兜底开关**：设置键 `reader_incremental_decorations`，值为 `false` 时三层都走整章路径，解析缓存也不用。没有界面。
- **翻页 Range**：`getVisibleRange` 复用两个临时 Range，返回的那个 Range 是新建的，翻一页 2 个（原来 40–150 个）。见 `public/foliate-js/LANTERN.md`。
- **比对测试**：
  - 单元测试 `tests/word-marks.test.ts`：Usher 一章，固定种子随机 250 步（加词、删词、改例外、大幅变动），每一步都和整章重画比一次。另有手写用例：相邻词、删掉再加回、大小写、撇号、连字符。
  - 测量分支上的 `scripts/perf/marks-equivalence.cjs`：《荒凉山庄》最长一章，开关开和关的两个页面同时执行同一串随机操作，共 220 步（加 / 删生词、改熟练度、加 / 删规则），每 10 步比一次正文和样式，22 次全部一致。
- **没达到的两个自设门槛**：
  - 查一次词新建 8–10 个 Range（目标 ≤ 2），都是用完即丢的临时 Range：新词的位置解析、量位置和包裹各 2 个，覆盖层加注释时 1 个。数量固定，不随章节长度或生词数增长。
  - 排版次数：Chromium 的 `LayoutCount` 连渲染帧里的排版也算在内，所以每次查词计到 3 次，1,000 条规则时计到 5 次（其中有 foliate 自己的 `ResizeObserver` 重新分栏）。「强制排版」次数要在 Mac 上用 WebKit 单独数。

## 10. 跟进（12-02 晚）

- **换章**：两轮交替重测（huge-1000，云端 Chromium，各 6–8 遍），#207 比改前的中位数慢 6–8%（28–38 ms），都在改前自己几遍之间的波动（186–218 ms）以内；Mac WebKit 上没有变慢。按新的合并标准不算确认的倒退。试过「首屏画完以后分时间片建词表」：要多分一遍词、垃圾回收也更多，同一轮里中位数反而比 #207 慢约 45 ms，所以放弃。词表仍在整章画的时候顺带建。
- **先读后写**：查词后的那次绘制，在任何一层写入之前先量好新生词落在第几屏（`measureNewPassiveWords`），释义层在自己写完以后才读。一次查词的强制排版从 2 次降到 1 次（Mac 第 4 项）。
- **释义落屏的已知差别**：增量路径是在已有释义的排版下量新词落在第几屏，整章安装是在拆掉释义之后量。ruby 会改变行高，所以靠近屏边界的词可能差一屏，每屏的上限因此多放或少放一个。WebKit 等价检查 22 次里碰到过 1 次，云端 Chromium 没有碰到。换章、改设置或改窗口大小会整章重装，结果就回到一致。
- **标记版本号**：`reader_marks_revision` 改用 `reader_mark_versions`（迁移 087）。这张表由触发器维护，七张表任何一行增、删、改都会让它变；原来用 `updated_at` 求和，同一毫秒内先加后改时它不变。这张表只在本地，不同步。

## 11. 第二次跟进（12-03）

- **浮层**：词层把文字节点移进包裹元素时，边界落在被移节点里的活 Range 会塌到包裹元素边上，划线画成宽度 0；释义出现或消失又会挪动它下面每一行。`Overlayer#repair` 只重新解析文字已变的 Range（用 `view.js` 交给它的 CFI），然后整层 `redraw`；`redraw` 先量完所有 Range 再画，不再每画一条就触发一次排版。阅读器只在本次绘制有层写过文档时调用，且放在最后一次写之后。严格等价检查（标记、浮层逐条相同；释义每屏不超上限；整章重装后完全一致）两本书各 220 步：屏边界以外 0 处不同，屏边界差别也是 0。这条现在是 `scripts/perf/budgets.mjs` 的门槛。
- **查词后的位置事件**：释义改了行高，分页器会滚回锚点并发出一次 `relocate`，于是多建 2 个 Range、多写一次阅读进度、阅读行为多切一屏。现在同一章同一页、可见文字不变时不再发事件（`paginator.js #afterScroll`）。真的换了页的重排照常发。
- **版本号（迁移 088 代替 087）**：每张表的触发器只做一次 `UPDATE … version + 1`。书的版本行随书建，删书不删，所以同一个书 id 的版本只增不减。建行用 `INSERT … WHERE NOT EXISTS` 而不是 `INSERT OR IGNORE`：触发它的语句如果是 `INSERT OR REPLACE`，SQLite 会把这个冲突策略套到触发器里，`OR IGNORE` 会变成 `OR REPLACE`，把版本清零（测试抓到过）。压缩同步日志用的内存库建好后删掉这些触发器（`Db::run_migrations_on_scratch`）。
- **快照应用的语句缓存**：重放同一份快照比没有触发器慢 15–48%，原因是 `apply.rs` 每一行都用 `tx.execute` 重新编译语句，连带编译触发器程序。改成 `execute_cached` 后，同一份快照重放 600 ms → 43 ms，有无触发器持平（+2–3%，在波动内）。
- **触发器的代价（release，每边 5–8 遍交替，两轮）**：导入 1 万个生词 +29–41 ms（约 +12–15%）；新设备第一次应用 1 万行快照 +20–25 ms（约 +12–15%）；压缩折叠去掉触发器后再快 6–9%。
- **打开一本书只读一次标记**：标记仓是这本书的唯一来源。首章的单词标记（`useFoliateView`）、第一次绘制和侧栏（`useHighlights`、`useDictionary` 通过 `ReaderMarkStoreContext` 跟随）都等同一次读取（`ensureLoaded`）。打开一本书的非诊断调用 22 → 18，每个列表 1 次，写进 `budgets.mjs`。
