# 格式规整管线 — 交接测试文档

> **状态（2026-12-05 核对）：** 代码 2026-07-16 就合进了主线，运行时验收**只做了一部分，Mac 上还欠三条**。
>
> - 2026-07-16 第一次验收（[报告](../reviews/archive/format-normalization-acceptance-report-2026-07-16.md)）：Calibre 9.11 把真实的 AZW3（KF8）和 MOBI6 都转成了有效 EPUB，但所有 foliate 格式都打不开（`READER_INIT_TIMEOUT`）。次日 `043d0a05` 查明是 CSP 里的 `frame-ancestors`，修好；那次提交说明写了真机上 EPUB、PDF 和转换后的 MOBI / AZW3 都能打开。T4–T8、T10 之后一直没跑。
> - 2026-12-05 在 Linux 上用真应用补跑了能跑的，结果见第 0 节：T1–T5、T8、T9 通过，T6 作废，T10 没过，12-06 修好后在 Linux 真应用上复验通过。
> - 还欠的：第 0 节「Mac 上要验的」三条，进 4.0.0 最终整批。都跑完后用 `node scripts/archive-doc.mjs` 归档本文和[验收说明](format-normalization-acceptance-brief.md)，没过的项转 issue。
>
> 计划与设计背景见 [`docs/impls/archive/format-normalization-pipeline.md`](../impls/archive/format-normalization-pipeline.md)。
>
> **第一次接手的人先读 [验收说明与咨询提示词](format-normalization-acceptance-brief.md)** —— 那份解释了在验什么、为什么代码测试不够、要准备什么，并附了一段可以直接发给验收人的话。本文是逐条打勾用的清单。

## 0. 2026-12-05 核对结果

Linux 上跑的是真应用：`main` 的 `a6e1afb5` 加上同一天的 CSP 改动，打成调试正式包（`npx tauri build --debug --no-bundle`，用正式 CSP），Xvfb + tauri-driver 操作，Calibre 是 Ubuntu 源里的 7.6。书按第 2 节从公开的 `pride.epub` 现转，用 MCP 的 `import_books` 导入（文件对话框和拖放没法自动化），数据目录是一次性的临时目录。截图在项目文件 `audit-2026-12-05/impl-D/17-linux-acceptance/`。

| 用例 | 自动测试 | Linux 真应用（12-05） | Mac |
|---|---|---|---|
| T1 AZW3（KF8） | — | 通过：启动后转好，产物在 `prepared/`，没有残留临时件；打开能读，划词出查词卡，生词标记和划线都存进了数据库，阅读位置也存了 | 要验（下面第 1 条） |
| T2 MOBI6 | `calibre_a_mobi_book_is_indexed_from_its_conversion_only_with_the_switch_on`（CI 的 Backend 作业装真 Calibre，转换后建索引） | 通过，同 T1 | 和 T1 一起验 |
| T3 没有 Calibre | — | 通过：入库是原生 `mobi`，不转圈；原生 foliate 能读能选字（没有查词菜单，设计如此）；装回 Calibre 后不追溯转换 | 要验（第 2 条） |
| T4 失败后重试 | `unsupported_converter_reports_format` | 通过：转换时找不到 Calibre 记 `CALIBRE_MISSING`，封面写「没能准备好，轻点重试。」；装回 Calibre 后点一下，不用重启，约 2 秒变好。损坏文件那一步没跑 | 不用 |
| T5 转换中被杀 | `pending_scan_recovers_interrupted_only_with_flag`、`publish_flips_ready_and_guards_stale_source` | 通过：《战争与和平》AZW3 转到第 4 秒 `kill -9`，重启后自动重转，约 9 秒好，没有残留 `.tmp.epub` | 不用 |
| T6 阅读页重试 | — | 作废：正常入口到不了这一页（书架上点失败的书就是重试，见 T4）；直接进失败书的阅读页时，不出错误页，按原格式读源文件 | 不用 |
| T7 两台设备 | 同步推导只有文本书的测试（`text_book_snapshot_upsert_preserves_active_preparation_for_same_source`） | 没跑 | 第 3 条，要两台装了 Calibre 的 Mac |
| T8 产物丢了 | `resolve_paths_repends_ready_converted_book_with_missing_artifact` | 通过：删掉产物再启动，自动重转，产物回来 | 不用 |
| T9 回归 | `delete_book_removes_the_converted_epub_artifact`；EPUB 打开由整批的 `e2e-pages` 覆盖 | 通过：EPUB、TXT 能开；删转换书连产物一起删。PDF、FB2 / FBZ / CBZ 没跑 | 不用 |
| T10 坏的阅读位置 | `tests/restorable-location.test.ts`、`tests/paginator-stale-anchor.test.ts` | 12-05 没过：存的位置指到最后一章之后，打开一直是空白页；章节对但章内路径坏，报「Range.setStart must be an instance of Node」，点重试还是同一个错。12-06 修好后复验通过：指到书外的从正文开头打开，章内路径坏的从那一章开头打开并记诊断日志，坏位置都被新位置覆盖；正常的位置照常恢复 | 不用（和平台无关） |

### Mac 上要验的（4.0.0 最终整批）

在 Mac CI 账户里跑（它有自己的书库），不碰日常用的书库。要开窗口，按 [`verification.md`](verification.md) 放晚上。用打包产物，不用 `tauri dev`（原因见第 2 节）。

1. **转换后的书在 Mac 上能读**（T1 + T2）：装好 Calibre，导入第 2 节的 `pride.azw3` 和 `pride.mobi`。通过：两本都先转圈后变好；打开后显示正文，划一个词出查词卡，划一句能加划线；翻几页，退出再进，回到原处。
2. **没有 Calibre 时 MOBI 原生能读**（T3）：按 T3 第 1 步让本机暂时找不到 Calibre，重启应用，导入 `pride-native.mobi`。通过：不转圈，打开能看到正文。做完把 Calibre 改回来。
3. **两台设备**（T7）：有第二台装了 Calibre 的 Mac 才跑；没有就记「没条件验」，归档时转 issue。

## 1. 被测行为一句话总结

导入 MOBI / AZW / AZW3 时，若本机检测到 Calibre 的 `ebook-convert`，书籍会以 `render_format=epub` 入库并在后台转换为 EPUB（本地产物，不进 iCloud）；转换完成后阅读器直接读本地 EPUB，从而获得选中/查词/标注等完整能力。检测不到 Calibre 则维持原有的 foliate 原生只读路径，行为无任何变化。

## 2. 前置条件

- macOS 真机，用打包产物：正式包，或 `npx tauri build --debug --no-bundle` 打的调试包（`src-tauri/target/debug/lantern`）。**不要用 `npm run tauri dev`**：开发模式下页面不带 CSP，7 月那次所有 foliate 格式都打不开的问题在开发模式下看不到。
- **Calibre**（含命令行工具 `ebook-convert`）。标准安装到 `/Applications/calibre.app` 即可，探测顺序：`PATH` → `/opt/homebrew/bin` → `/usr/local/bin` → `/Applications/calibre.app/Contents/MacOS` → `~/Applications/calibre.app/Contents/MacOS`。Windows 上找 `ebook-convert.exe`：`PATH` → `%ProgramFiles%\Calibre2` → `%ProgramW6432%\Calibre2` → `%ProgramFiles(x86)%\Calibre2`（2026-12-06 起；之前 Windows 上探测不到，MOBI 一律走原生只读）。位置列表在 `src-tauri/src/platform/calibre.rs`，Windows 上的真 Calibre 检查是 `calibre-windows.yml`。
- 测试文件只用公开书：Release `test-assets-v1` 里的 `jane-austen_pride-and-prejudice.epub`（下文叫 `pride.epub`），用 Calibre 现转：

  ```bash
  ebook-convert pride.epub pride.azw3                                # KF8
  ebook-convert pride.epub pride.mobi                                # MOBI6（Calibre 默认）
  ebook-convert pride.epub pride-native.mobi --title "Pride Native"  # T3 用；内容不同，才不会被当成重复导入
  head -c 100000 pride.azw3 > broken.azw3                            # T4 第 4 步的损坏文件
  ```

  回归用 `pride.epub` 和 `tests/fixtures/e2e/real-mixed.txt`；PDF 可以 `ebook-convert pride.epub pride.pdf` 现做。
- 观察后台状态的两个位置：
  - 库页书封覆盖层（转圈 = pending/preparing，感叹号 = failed，点击失败书 = 重试）。
  - 产物目录：`<数据目录>/prepared/{book_id}.converted.v1.epub`。macOS 上数据目录是 `~/Library/Application Support/com.klaragraff.lantern/`，调试包是同级的 `com.klaragraff.lantern-dev/`。

## 3. 基线（改动后回归时重跑）

```bash
cd src-tauri && cargo test --lib && cargo clippy --all-targets -- -D warnings
LANTERN_TEST_EPUB=/path/to/pride.epub cargo test --lib calibre_ -- --ignored  # 要装 Calibre；CI 的 Backend 作业每次都跑
cd .. && npx tsc --noEmit && npm run lint
```

## 4. 验收用例

### T1 · 有 Calibre：AZW3 导入并转换（核心路径）
1. 确认 Calibre 已安装，导入 `pride.azw3`。
2. **预期：** 书立即出现在库中，封面覆盖"准备中"转圈；`prepared/` 下先出现 `.{id}.converted.v1.epub.tmp.epub` 临时件，完成后变成 `{id}.converted.v1.epub`，覆盖层消失。
3. 打开书。**预期：** 以 EPUB 渲染；能**划词选中**，AI 查词/翻译/解释可用；能创建手动标注与生词标记；进度/CFI 正常保存。
4. 检查 DB（可选）：`render_format='epub'`、`source_format='azw3'`、`preparation_state='ready'`、`file_path` 仍指向 `books/...azw3`（同步列不变，重定向发生在读取层）。

### T2 · 有 Calibre：MOBI6 导入并转换
同 T1，用 `pride.mobi`。KF8 与 MOBI6 两代格式都要过。

### T3 · 无 Calibre：优雅降级（不回归）
1. 临时让探测失败：`sudo mv /Applications/calibre.app /Applications/calibre.app.bak`（Homebrew 装的再 `brew unlink calibre`，并确认 PATH 里无 `ebook-convert`），重启 app。
2. 导入任一 mobi/azw3。**预期：** 无覆盖层，行为与改动前完全一致——原生 foliate 只读阅读，`render_format` 保持 `mobi`/`azw3`，不出现 pending 状态、不转圈。
3. 恢复 Calibre。注意：**已按原生导入的书不会追溯转换**（设计如此，重新导入才走管线）。

### T4 · 转换失败 → 重试闭环
1. 构造失败：装有 Calibre 时导入一本 azw3（入库为 pending），**在转换完成前**退出 app，把 Calibre 改名（模拟卸载），再启动 app。
2. **预期：** 启动恢复（resume）自动重跑转换 → 失败，覆盖层变感叹号"准备失败"；DB `preparation_error='CALIBRE_MISSING'`。
3. 恢复 Calibre，**点击失败的书**。**预期：** 触发 `retry_book_conversion`，重新探测到 Calibre，转换成功变 ready（探测是每次任务重新做的，无需重启）。
4. 另一条失败路径（可选）：导入第 2 节的 `broken.azw3`。**预期：** 导入时被拒，或转换失败（`preparation_error` 为 `CONVERSION_TOOL_FAILED:<ebook-convert stderr 末行>`）并显示可重试；两种都算过，只要**不 crash、不无限转圈**。

### T5 · 转换中杀进程：崩溃恢复
1. 导入大文件 azw3，在覆盖层还在转圈时强杀 app（`kill -9`）。
2. 重启。**预期：** 启动时 `resume_interrupted_book_conversions` 把 `preparing` 复位为 `pending` 并自动重跑，最终 ready；`prepared/` 不残留 `.tmp.epub` 半成品被当成品用（临时件先写、原子 rename 后才发布）。

### T6 · Reader 端重试分派
1. 用 T4 方法制造一本 failed 的转换书，直接通过 URL/历史打开它的阅读器窗口（或在它 failed 时点开——正常入口被覆盖层挡住，可跳过此用例若无法直达）。
2. **预期：** 阅读器错误页的"重试"按钮触发的是 `retry_book_conversion`（转换书）而非 `retry_text_book_preparation`；text 书的重试行为不回归。

> 2026-12-05：本条作废。正常入口到不了这一页；直接进失败书的阅读页时，阅读器按原格式读源文件，不出错误页。转换书的重试由 T4 覆盖。

### T7 · 双设备 iCloud 同步（最重要的架构验收）
1. 设备 A（有 Calibre）导入 azw3，等 ready，确认可读。
2. 等 iCloud 同步到设备 B。**预期（B 有 Calibre）：** 书到达时状态为 **pending**（不是 ready——`preparation_state` 是本地推导列），B 自行转换后可读；A、B 的产物各自独立生成。
3. **预期（B 无 Calibre）：** B 上该书 pending → 转换失败 `CALIBRE_MISSING` → 显示失败+可重试；**不 crash**。装上 Calibre 后点击重试即可读。
4. **产物不进 iCloud：** 检查 iCloud 目录（`~/Library/Mobile Documents/.../<同步文件夹>/books|covers`）**不存在**任何 `*.converted*.epub`；只有源 `.azw3` 同步。

### T8 · ready 但产物丢失：自愈
1. 一本 ready 的转换书，退出 app，手动删除 `prepared/{id}.converted.v1.epub`。
2. 启动 app 进入库页。**预期：** 该书自动回到"准备中"覆盖层（`resolve_book_paths` 守卫式把 ready 翻回 pending 并当场重新调度），转换完成后恢复可读。绝不出现"点开后 foliate 把 azw3 当 EPUB 解析报错"。

### T9 · 回归清单
- EPUB / PDF / TXT / Markdown / HTML 导入与阅读完全不变。
- TXT 管线（text_prepare）的 pending→ready、失败重试不变。
- FB2 / FBZ / CBZ 仍走原生路径（不进转换管线）。
- 改动前已入库的原生 mobi/azw3 书照常可读，不被误标 pending。
- 书籍删除：删除一本转换书会连 `prepared/` 里的产物一起删。

### T10 · Phase 0 遗留验收（顺带）
Layer A/B（阅读器 init 超时自愈）当时也没条件真机复现：拿一本带失效 saved CFI 的 EPUB 验证打开不再永久卡死（`useFoliateView` 清位置重试 + paginator 15s iframe 超时 fallback）。

2026-12-06 起，存的位置对不上这本书时也不会卡住：节号超出这本书或那一节没了，开书前就丢掉（`src/pages/reader/restorable-location.ts`）；节还在、节里的路径坏了，`paginator.js` 的 `anchorTarget` 退回这一节开头并发 `stale-anchor`；`init` 带着存的位置失败时，不带位置从正文开头再开一次（`showTextStart: true`）。

## 5. 已知限制（设计内，测试时勿当 bug 报）

1. **MCP 导入不即时调度**：MCP 是独立进程无 AppHandle，经 MCP 导入的转换书（与 text 书一致）要等下次 app 启动或 sync initial tick 才开始转换。
2. **无追溯转换**：装 Calibre 之前导入的原生 mobi/azw3 书不会自动转换，需删除重导。
3. **live sync 事件的调度延迟**：app 运行中经 sync 到达的 pending 转换书，等下次启动/initial tick 才转换（与 text 管线行为一致）。
4. **产物按 `CONVERSION_VERSION` 版本化**：旧版本会在下次转换时清扫；删除书籍时产物一并删掉。
5. **超时上限 600s**：单本转换超过 10 分钟按失败处理（`CONVERSION_TIMEOUT`），可重试。

## 6. 实现位置速查

| 内容 | 位置 |
|---|---|
| 状态机 + Calibre 转换器 | `src-tauri/src/commands/books/convert_prepare.rs` |
| 导入分支（探测 + 降级） | `src-tauri/src/commands/books/import.rs` (`do_import_native`) |
| 读取层重定向 + 自愈 | `src-tauri/src/commands/books/query.rs` (`resolve_book_paths`) |
| sync 状态推导（跨设备 pending） | `src-tauri/src/sync/merge.rs`、`src-tauri/src/sync/snapshot/apply.rs` |
| 启动恢复/调度接线 | `src-tauri/src/lib.rs` |
| 前端共享判断/重试 | `src/hooks/useBooks.ts`、`BookGrid.tsx`、`BookList.tsx`、`Reader.tsx` |
