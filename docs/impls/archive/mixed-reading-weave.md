> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# 中英参杂阅读 · 第二块：中文书里换英文词

产品方案由用户定稿（2026-11-30，见第二轮调研「用户定稿」的第 4 条收紧版），本文只写实现计划。英文书难词预注（第一块，`mixed-reading-pregloss.md`）已合并，这一块复用它的缓存、反馈、内部估计和云端实测。

## 定稿要点

| 项 | 规则 |
| --- | --- |
| 形式 | 直接把中文词换成英文（不是在中文上方标英文） |
| 生词本里的词 | 换成英文后一律不带中文小字，靠上下文回想，点一下看中文 |
| 没见过的新词 | 只在全书第一次出现时上方带一次中文小字，之后都不带 |
| 量 | 起步约 2%–4% 的词；每句最多 2 个，每个分句最多 1 个 |
| 选词 | 生词本里的词优先；再是水平边缘、好猜的词；同一个中文词全书对应同一个英文词；尽量让同一批英文词反复出现 |
| 不换 | 成语、俗语、古文、专名、量词、虚词、句子里承载关键信息的词 |
| 卡片 | 英文词、原来的中文；按钮「这个我会」「不认识，加入生词本」；打开卡片算一次「不会」 |
| 朗读、复制 | 都给原文（中文原词留在页面里，只是不占位、不显示） |
| 入口 | 独立开关，默认关，登记到「自动分析」 |

## 数据流

1. 打开一章：前端先取 `weave_visible`（只读本机缓存，不调 AI），再调 `weave_section` 补齐缺的分块，然后再取一次；同时预取下一章。
2. 后端 `weave_section`：取章节分块（和预注同一个分块函数），只处理以汉字为主的章节；每块调用一次用户自己的模型，结果按（书、章、分块哈希、提示词版本）存 `weave_cache`，不同步。
3. 大模型返回超集：每条是「中文原文里的确切片段 + 要放进去的英文 + 英文词元 + 这个义项的 CEFR 水平 + 好猜程度 1–3」。片段对不上原文、不含汉字、英文不是纯英文的条目丢掉。
4. 后端 `weave_visible`：本地筛选，不调 AI。
   - 同一个中文片段全书只用一个英文（取最早一章里模型给的那个）。
   - 优先级：生词本里的词 0；点过「不会」的词 1；前面章节已经用过的英文词 2；水平边缘（p 在 0.2–0.95）且好猜的词 3；点过「这个我会」的词 4（照换，不带注释）。太难（p < 0.2）或难猜（3）的词，不在生词本就不换。
   - 中文小字：生词本里的词永远不带；其余的词只在「首现锚点」处带。锚点存 `weave_anchor`（书、英文词元 → 章、第几次出现），本机，不同步。
5. 前端按章节文本定位（片段在章节纯文本里的第几次出现，和预注同一种定位法），按每句、每分句上限和本章总量挑出要换的位置；首现锚点的那一处一定换。没有锚点的词，本章第一个被换的位置带中文，并调 `weave_claim_anchors` 记下来。
6. 渲染：外层包一个透明包裹元素（不影响 CFI），英文用伪元素画出来；里面再包一层把中文原词缩成 0 宽 0 字号，文字节点原样留在页面里。所以书签、高亮、朗读、复制都还是原文。首现那一处用和生词辅助同一种「上方小字」画中文。
7. 卡片：点英文词打开；打开就记一次「不会」（`pregloss_feedback`，词元为英文词元，义项为普通词），「这个我会」记「会」，「加入生词本」把英文词和中文原词存进生词本。

## PR 拆分

| # | 内容 |
| --- | --- |
| 1 | 后端：`weave_cache`、`weave_anchor` 迁移；`commands::weave`（分块、提示词、解析校验、缓存、汉字闸门、登记自动分析）；`commands::weave_select`（本地筛选、锚点）；单元测试 |
| 2 | 前端：`weave.ts`（定位、按句上限、本章总量、锚点）；EPUB 注入；纯文本阅读器渲染；卡片；设置开关和中英文案 |
| 3 | 云端 Windows / Mac 实测：中文 EPUB 和中文 TXT 各一本，模拟 AI 回答，截图 |
| 4 | 设置里加换词比例上限：默认 3%，1%–10% 可调。它是上限不是指标，合适的词不够就少换 |

## 先不做

- 按「点开看中文的比例」自动调密度（调研 6.2 的第二条）：先用读者自己设的上限（默认 3%），跑一阵再看。
- 短语和短句（调研说等词级跑顺再说）。
- 竖排中文 EPUB。

## 真实模型实测（本机 Mac）

云端实测（`e2e-weave.yml`、`e2e-pregloss.yml`）用的是模拟 AI（`scripts/e2e-fake-ai.mjs`），不花钱、答案固定。要看真实模型的效果，在 Mac 上用同一套脚本跑「真实模型模式」：设了环境变量 `LANTERN_E2E_ANTHROPIC_API_KEY`，脚本就不启动模拟 AI，改启动 `scripts/e2e-real-ai-relay.mjs`（同一个端口），把 App 的请求转给 Anthropic 的模型（模型名只写在这个文件的 `MODEL` 一处）。不设这个变量，一切和原来一样。

钥匙怎么保住（`scripts/e2e-ai-mode.sh`）：

- App 仍然用无钥匙的本地 LM Studio 配置指向 127.0.0.1，钥匙只在转发进程的环境变量里，不进 App、数据库、钥匙串，也不出现在任何命令行上。
- 脚本一开始就把这个环境变量清掉，之后启动的造库测试和 App 都继承不到。
- 转发进程的日志只记路径、大小、状态码、token 数和耗时，不记请求头、提示词和回答。
- 截图只截 App 窗口，不截整个屏幕。
- 结束时（成功或失败都一样）删掉临时 HOME 和工作目录，再在输出目录里查一遍钥匙；查到就失败，只报文件名，不打印钥匙。

只查结构，不查模型挑了哪些词：

| 脚本 | 书 | 通过条件 |
| --- | --- | --- |
| `e2e-weave-macos.sh` | `weave-lamp.epub` / `.txt`（中文） | 每本至少换了 1 个词且在屏幕上；每章换词数不超过默认 3% 的量加首现小字数（另留 2 个取整余量，并且不超过估算词数的 10%）；至少一处首现中文小字；同一个词不带两次小字；生词本里的词不带小字；复制得到的是中文原文；点一下打开的卡片有英文、中文和两个按钮 |
| `e2e-pregloss-macos.sh` | `real-mixed.epub` / `.txt`（英文：大部分是简单句，夹着两句爱伦·坡的长难句） | 每本至少一个难词注释，同一章里同一个词不注两次，卡片能打开；难句译文至少一行，每行都含中文，行数不超过页面上句子数的一半；「这句我懂」能把那行去掉；换成英文界面后卡片按钮在一行 |

量很小：中文两章、英文一章，每个脚本十来次请求；转发进程最多转 40 次。

命令（在仓库根目录；两个脚本用的是两次不同的构建，先跑完一个再构建另一个）：

```bash
npm ci
# 钥匙不回显、不进 shell 历史
read -rs LANTERN_E2E_ANTHROPIC_API_KEY && export LANTERN_E2E_ANTHROPIC_API_KEY

echo '{"build":{"beforeBuildCommand":"npm run build && node scripts/e2e-weave-inject.mjs"}}' > /tmp/e2e-weave.conf.json
npx tauri build --debug --no-bundle --config /tmp/e2e-weave.conf.json
scripts/e2e-weave-macos.sh src-tauri/target/debug/lantern tests/fixtures/e2e/weave-lamp.epub tests/fixtures/e2e/weave-lamp.txt ~/lantern-e2e-real/weave

echo '{"build":{"beforeBuildCommand":"npm run build && node scripts/e2e-pregloss-inject.mjs"}}' > /tmp/e2e-pregloss.conf.json
npx tauri build --debug --no-bundle --config /tmp/e2e-pregloss.conf.json
scripts/e2e-pregloss-macos.sh src-tauri/target/debug/lantern tests/fixtures/e2e/real-mixed.epub tests/fixtures/e2e/real-mixed.txt ~/lantern-e2e-real/pregloss

unset LANTERN_E2E_ANTHROPIC_API_KEY
```

看结果：终端最后一行是 `e2e: PASS`，前面有 `e2e: key check passed`；输出目录里 `macos-report.json` 是完整报告（`checks.real` 为 `true` 表示走的是真实模型），`relay-requests.log` 是每次请求的状态和 token 数，`macos-*.png` 是各步截图。跑之前要给终端「屏幕录制」和「辅助功能」权限（截窗口和把 App 调到前台要用）。
