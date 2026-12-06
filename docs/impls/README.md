# Implementation Plans

Detailed implementation plans for features and bug fixes. Numbers match the corresponding [feature spec](../features/) where one exists; standalone fixes use the next available number. A `q` prefix marks a number inherited from Quill, the upstream project this was renamed from — see [the note in `features/README.md`](../features/README.md).

**Shipped plans move to [`archive/`](archive/).** A plan stays in the active list below only while it still owes work — code, acceptance, or a decision. Every file in this directory belongs to exactly one of the two lists; a plan that is in neither is how this index drifted before.

## Active — still owes work

- [Built-in AI model catalog and automatic routing](built-in-ai-model-catalog-and-routing.md) —
  Phases 1–3 shipped, and the DeepSeek connect path passed a manual run on 2026-08-03.
  Seven acceptance items are still open because that run could not reach them (clean
  install, exhausted quota, revoked key, English UI, logs and exports) — see §11.
  Phase 4 (an online catalog) is deliberately deferred, not owed.
- [Mockup gap audit, 2026-08-06](mockup-gap-audit-2026-08-06.md) —
  open decision list G-A, G-C, G-D, G-E, G-H, G-I, G-J: credential sync on iOS, OPDS for
  book sources, the auto-analysis console mismatch, and the authoring-page gaps. G-00 and
  G-B (network/cellular gating) are done. Its two unapproved mockups stay beside it:
  [mobile-authoring-pages-mockup.html](mobile-authoring-pages-mockup.html) and
  [auto-analysis-console-mockup.html](auto-analysis-console-mockup.html).
- [Contextual retrieval](contextual-retrieval.md) — phase 1 shipped; phase 2 (the manual
  "regenerate identity sentences" entry and the 3-segment progress display) is not built.
- [Discussion answers that survive a cut](chat-answer-resume.md) — F1 (the backend owns the
  answer: kept as it arrives, picked up after the panel reopens, 接着写) in progress; F2
  (continue by itself once the network is back) waits for the error classes (E1).
- [Index MOBI / AZW3 books from their converted EPUB](converted-book-index.md) — shipped
  behind a switch that is off by default; owes the decision to turn it on, after the
  checks in its last section.
- [AI failure messages](ai-failure-messages.md) — the `AI_ROUTE_FAILED` contract and the
  one-sentence, one-button line each kind of failure becomes (E1, 2026-12-06). Still owes
  E2 on top of it: the switch notice, the all-failed card and per-service status in Settings.
- [Model checks](model-check.md) — each service's model list read after a passing test and
  once a day, the announced-retirement table for the preset services, and the one-line
  notice on a service's card (E4, 2026-12-06). Still owes two decisions it left open: the
  read-aloud custom service's `gpt-4o-mini-tts` placeholder and the OAuth login's default
  model, both retiring in 2027.

Reference, not a plan: [lantern-feature-flow-map.html](lantern-feature-flow-map.html) —
six diagrams of how the shipped features hand off to each other, the companion picture to
[`roadmap/feature-linkage-analysis-2026-08.md`](../roadmap/archive/feature-linkage-analysis-2026-08.md).

## Archive

- [q257 — Explain 结果持久化](archive/q257-persist-explanations.md) — 三期全部上线（2026-08-07，
  Phase 2/3 为 7f2bd06）；样张 [q257-explanations-mockup.html](archive/q257-explanations-mockup.html)
  经三轮修订获批后随文归档。
- Shipped line, archived 2026-11-01 (audit confirmed in code, mockups moved alongside):
  [q243 — Update Experience: Pill, App-Menu Check, Formal About](archive/q243-update-experience.md) ·
  [auto-update signing setup](archive/auto-update-setup.md) ·
  [on-demand book download](archive/on-demand-book-download.md) ·
  [the iCloud metadata watcher](archive/icloud-metadata-watcher.md) ·
  [responsive foundation](archive/responsive-foundation.md) ·
  [user profile](archive/user-profile.md) ·
  [EPUB quote anchoring](archive/epub-quote-anchoring.md) ·
  [person aliases](archive/person-aliases.md) ·
  [handoff: coverage and aliases](archive/handoff-coverage-and-aliases.md) ·
  [settings IA reorg](archive/settings-reorg.md) ·
  [Home IA consolidation](archive/home-ia-consolidation.md) ·
  [reader chrome restructure](archive/reader-chrome-restructure.md) ·
  [dictionary glance mastery](archive/dictionary-glance-mastery.md)
- [1 — Grounded Book Chat: Overview](archive/1-grounded-book-chat-overview.md)
  - [Phase 1 — Indexing + Retrieval](archive/1-grounded-book-chat-phase1-indexing-retrieval.md)
  - [Phase 2 — Summaries + Citations](archive/1-grounded-book-chat-phase2-summaries-citations.md)
  - [Phase 3 — Enhancements](archive/1-grounded-book-chat-phase3-enhancements.md)
- [q30 — MCP Server](archive/q30-mcp-server.md)
- [MCP Surface Refresh](archive/mcp-surface-refresh.md)
- [MCP scope: context equity](archive/mcp-scope-goal.md) — the goal the 29-tool
  rework was built against, with the discarded 67-tool round beside it
- [q123 — Standalone Chat View](archive/q123-standalone-chat-view.md)
- [q263 — Tools Settings + Ephemeral Translate](archive/q263-reading-tools-consolidation.md)
- [q286 — Explicit Lookup Language](archive/q286-explicit-lookup-language.md)
- [Reader layout upgrades, settings UI fixes, and credential P1](archive/reader-layout-upgrades-and-settings-ui-fixes.md)
- [11 — Vocabulary-aware lookup](archive/11-vocab-aware-lookup.md) — the in-app half of
  the context-equity goal the MCP rework was built against
- [macOS 12 Reader WebKit compatibility](archive/macos-12-reader-webkit-compatibility.md)
- [Pronunciation — play button, UK/US toggle, pluggable speech sources](archive/pronunciation.md)
- [Read Aloud — adaptive playback for any selection](archive/read-aloud.md)
- [Reasoning effort, speech rate, TTS model list, free book sources](archive/reasoning-effort-speech-rate-book-sources.md)
- [Syncable custom fonts](archive/syncable-custom-fonts.md)
- [Deletable, restorable preset lists](archive/deletable-preset-items.md) — its status line
  said "not implemented" for a day after the code landed; the appendix records the audit that
  settled it and the 12 checks that still need eyes on a screen
- Reader P2/P3 line, shipped and accepted (archived 2026-08-06, mockups and QA records
  alongside):
  [P2.1 structured export](archive/reader-p2-structured-export.md) ·
  [P2.2 contextual review](archive/vocab-contextual-review.md) ·
  [P2.3 typography](archive/reader-p2-typography.md) ·
  [P2.4 settings scope](archive/reader-p2-settings-scope.md) ·
  [P2.5 continuous read-aloud](archive/reader-p2-continuous-read-aloud.md) ·
  [P3.1 reading stats](archive/reader-p3-reading-stats.md) ·
  [P3.2 notes rail](archive/reader-p3-notes-rail.md) ·
  [P3.3 passive vocab](archive/reader-p3-passive-vocab.md) ·
  [P3.4 X-Ray](archive/reader-p3-xray.md) ·
  [P1 acceptance](archive/reader-p1-acceptance-report.md) ·
  [QA report](archive/reader-p2-p3-qa-report.md) ·
  [headless QA](archive/reader-p2-p3-headless-qa.md) ·
  [independent review](archive/reader-p2-p3-independent-review-2026-08-04.md) ·
  [integration ledger](archive/reader-p2-p3-integration-ledger.md)
- The mastery/reading-flow line, shipped 2026-08-06:
  [reading-driven mastery and review](archive/reading-driven-mastery-and-review.md) (design) ·
  [wiring mastery into reading](archive/wiring-mastery-into-reading.md) ·
  [reading-flow decisions](archive/reading-flow-decisions-2026-08-06.md) ·
  [book difficulty](archive/book-difficulty.md) ·
  [word-frequency data sources](archive/word-frequency-data-sources.md) (decision recorded in-file)
- Mobile P2, shipped: [the Home sidebar becomes a drawer](archive/mobile-home-drawer.md) ·
  [settings take the phone's shape](archive/mobile-settings.md)
- [AI router cc-switch review](archive/ai-router-cc-switch-review.md) — review implemented
  in full, §6 is the record
- [Apple notarization record](archive/apple-notarization-record.md) — archived 2026-08-06
  with both §6 chores closed by decision: no password rotation, no manual key backup
  (GitHub secret + local Keychain are the two copies; both risks accepted by the user).
- [macOS distribution: the Gatekeeper "damaged" problem](archive/macos-distribution-gatekeeper-fix.md) —
  resolved and archived 2026-08-06: Developer ID signing works, 2.9.0 was notarized and
  Accepted, users no longer hit Gatekeeper. The current pipeline is documented in
  [`guide/macos-distribution.md`](../guide/macos-distribution.md).

## Current references — shipped, and still the doc for that code

Not plans any more: each explains code that is live, so a change to that code updates it (several are paired with their code in `scripts/doc-drift.json`).

- [Android: importing books (content:// picker, Open with, Share)](android-book-intake.md) — how a book gets in on Android
- [Android: cloud-drive sync (package 10)](android-cloud-sync.md) — cloud-drive sync on Android
- [Android shell: safe area, keyboard, back, bar icons (package 7)](android-shell.md) — safe area, keyboard, back, bar icons
- [Android emulator smoke run (package 9)](android-smoke.md) — the emulator smoke run
- [Colour-scheme scopes](color-scheme-scope.md) — CLAUDE.md's colour rule points here
- [AI service and key sync across devices](credential-sync.md) — CLAUDE.md's credential rule points here
- [Settings redesign (2026-12-03)](settings-redesign.md) — CLAUDE.md's settings rules S1–S5 point here
- [Keys saved on paste, forms that ask before closing](key-autosave.md) — how a pasted key is cleaned and saved, the ask-before-leaving guard for settings forms, and who sees "no key on this device" (E3, 2026-12-06)
- [Sync channel switches: iCloud and cloud drive on Apple devices](sync-channel-switches.md) — which channel syncs on which device
- [全应用字号规划：实现交接（给 Opus 5.5 线程）](type-scale.md) — CLAUDE.md's font-size rule points here
- [网盘同步的设置和登录（安卓包 2）](webdav-settings.md) — the cloud-drive settings and sign-in
- [WebDAV transport for sync (package 1)](webdav-transport.md) — the WebDAV transport

## Archived in the 2026-12-05 docs review

[电脑版动效升级：实现交接](archive/motion-upgrade.md) — its rules now live in [`docs/design/motion.md`](../design/motion.md).

Shipped plans, measurement records and mockups, moved here by `scripts/archive-doc.mjs` (the audits, reviews and test plans went to `docs/reviews/archive/`, `docs/audits/archive/` and `docs/testing/archive/`; the evaluation folder to [`archive/automation-review/`](archive/automation-review/00-inventory.md)).

[AI 缓存优化补测（2026-10-01）](archive/ai-cache-batch-followup-2026-10-01.md) ·
[OpenAI / DeepSeek 对话缓存优化与实测（2026-10-01）](archive/ai-cache-openai-deepseek-optimization-2026-10-01.md) ·
[Lantern · 模型分工与人物关系样张](archive/ai-model-roles-and-clues-mockup.html) ·
[AI 输出排版层（ai-output-typography）](archive/ai-output-typography.md) ·
[Lantern · AI 输出排版层样张](archive/ai-output-typography.mockup.html) ·
[别名建表 · 失败态样张](archive/alias-build-error-states-mockup.html) ·
[人物别名表 · 界面样张](archive/alias-management-mockup.html) ·
[书籍元数据读取与 AI 清洗 · 详情页样张](archive/book-metadata-ai-mockup.html) ·
[Lantern 开书卡 · 样张](archive/book-open-card-mockup.html) ·
[收藏时的卡片 · 展示样张](archive/card-snapshot-display-mockup.html) ·
[章末微复盘 · 样张](archive/chapter-end-recap-mockup.html) ·
[上下文行对关键词检索的实测](archive/contextual-retrieval-ab-jane-eyre.md) ·
[上下文行对关键词检索的实测](archive/contextual-retrieval-ab-moby-dick.md) ·
[上下文行对关键词检索的实测](archive/contextual-retrieval-ab-pnp.md) ·
[段落上下文标注 · 设置面板样张](archive/contextual-retrieval-mockup.html) ·
[每日复习入口 · 样张](archive/daily-review-entry-mockup.html) ·
[Lantern — 错误边界样张 / Error boundary sample](archive/error-boundary-mockup.html) ·
[详解 / 简答 — 两种解释风格并排样张](archive/explanation-readability-samples.html) ·
[检索接地：验证记录](archive/grounding-retrieval-validation.md) ·
[索引入口与命名 · 样张](archive/index-entry-points-mockup.html) ·
[iPhone 学习与记录页修整（包 D）](archive/iphone-learn-pages-polish.md) ·
[iPhone reader: floating capsules + bottom sheets (package B)](archive/iphone-reader-sheets.md) ·
[iPhone 升级 · 包 C：设置、手感、震动、图标](archive/iphone-settings-feel.md) ·
[水平对照 · 题材词筛除（topical-word screening）](archive/level-observation-topical-words.md) ·
[书库备份与重置样张 — Lantern](archive/library-backup-and-reset-mockup.html) ·
[样张 · 查过的词高亮随熟悉度褪到消失](archive/lookup-highlight-fade-mockup.html) ·
[中英参杂阅读 · 第一块：英文书难词预注](archive/mixed-reading-pregloss.md) ·
[中英参杂阅读 · 第三块：英文书难句译文](archive/mixed-reading-sentence-gloss.md) ·
[中英参杂阅读 · 第二块：中文书里换英文词](archive/mixed-reading-weave.md) ·
[Offline dictionary (ECDICT download + MDict import)](archive/offline-dictionary.md) ·
[样张 · 引导第一步加入「讲解语言」](archive/onboarding-explanation-language-mockup.html) ·
[Phone navigation and home (iPhone redesign, package A)](archive/phone-nav-home.md) ·
[词卷生成中屏 · 按篇流水线进度 · 样张](archive/quiz-pipeline-progress-mockup.html) ·
[Lantern 检索调参 · 站在巨人肩膀上](archive/rag-tuning-research.html) ·
[连续朗读条 — 浮层样张](archive/read-aloud-overlay-mockup.html) ·
[阅读器装饰改成增量：实现计划（性能包 5）](archive/reader-incremental-decorations.md) ·
[Lantern · 按读者已知词算覆盖率 — 静态样张](archive/reader-relative-coverage-mockup.html) ·
[Lantern · 搜索命中样章（五种方案）](archive/reader-search-highlight-five-options.html) ·
[工具栏 9→6 与 Aa 面板分流 — 样张](archive/reader-toolbar-aa-mockup.html) ·
[阅读统计 × 学习数据 — 样张](archive/reading-stats-learning-mockup.html) ·
[侧边栏信息架构 — 两个方案对比样张](archive/sidebar-ia-options-mockup.html) ·
[UI redesign v2, step 2: home and learn](archive/ui-redesign-home.md) ·
[UI redesign: 「纸灯」 (paper lantern)](archive/ui-redesign-paper-lantern.md) ·
[UI redesign v3: the reader 「浮笺」](archive/ui-redesign-reader.md) ·
[UI redesign v2, step 1: the shell](archive/ui-redesign-shell.md) ·
[UI redesign v2: the reader opens in the library window](archive/ui-redesign-single-window.md)
