# Copy spec

Current. Read this before you add or change words a reader sees, in either
language. `npm run check:design` holds the four rules a machine can check
(where text lives, spacing, retired names, settings paths);
`tests/i18n-keys.test.ts` holds that both languages have the same keys.

## Voice

- **Familiar names.** Call a thing what readers already call it (书签, 划线,
  生词本), not a name invented for the feature. The glossary below is the list.
- **Quiet and literate.** This is a reading app: short sentences, no exclamation
  marks, no marketing words, no jokes in error messages. Say what happened and
  what to do next.
- **Same word, same thing.** One concept has one name in each language across
  the app, in buttons, menus, settings and help.

### Five rules (maple, 2026-12-05)

The app should sound like a book, not a dashboard or a help desk. These come
first; the lines above follow from them.

1. **No officialese or help-desk voice.** Not 暂无, 请先, 此, 获取,
   以使用此功能 (en: no "Please configure…", "This action cannot be undone"
   boilerplate). Say 还没有…, 先…, 这个…, plainly.
2. **The book's own words.** 划线, 批注, 书签, 章, 读到, 添一本书 — not
   书籍, 导入书籍, 备注, 加载中.
3. **Leave "AI" out where you can.** It is someone reading with you, not a
   feature name. Keep it where it names the service the reader connects
   (设置 › AI, 接入 AI 服务) or where a privacy statement must say what is sent.
4. **One sentence of explanation.** Don't persuade, don't list formats. An
   empty page says what this is in one line and how to begin in one line.
5. **Typography.** Ellipsis is 「…」 (one character, also in English), a space
   between Chinese and Latin letters or digits, one way of writing numbers and
   units.

Errors and technical settings keep their exact meaning; only the tone changes.
English follows the same voice: short, quiet, plain verbs (Discuss, Add a book,
No spoilers).

## Where text lives

Every word on screen is an i18n key in `src/i18n/en.json` and
`src/i18n/zh.json`, read with `t()`. That covers text in JSX and the `title`,
`aria-label`, `aria-description`, `placeholder` and `alt` attributes. Strings
that are not shown (log lines, ids, CSS) stay in code.

A key reads like the place it is used (`settings.reading.pageTurnHint`), not
like its English text. Add both languages in the same change.

## Spacing

In Chinese, put a space between a Chinese character and Latin letters or
digits: «2 列», «3 分钟前», «iCloud 同步». A number placeholder counts
as digits («{{count}} 分钟前»); a name placeholder does not («前往{{name}}»).
No space next to full-width punctuation («（AI）», «AI：»).

## Glossary

The names below are the app's words. To rename something, change its entry in
`docs/design/terms.json`: move the old name to `retired`, and the check then
rejects it anywhere in `en.json` or `zh.json`. The table is generated from that
file.

<!-- generated: terms -->
| 中文 | English | What it names | Retired names (the check rejects them) |
| --- | --- | --- | --- |
| 生词本 | Vocabulary | the saved-words workspace and its page title; actions say 加入生词本 / 已在生词本 | 生词表、单词本 |
| 划线 | Highlight | marking a passage in the book (the menu action and the list) | — |
| 书签 | Bookmark | a saved place in the book | 记住这里、记住这个位置 |
| 讨论 | Discuss | talking the book over with the assistant: the nav item and page (en: Discussions), the reader button, the word menu's 讨论这句 / Discuss this, the panel's 新的讨论 / New discussion | 问 AI、问AI、问答、AI 助手、AI助手、Ask AI、Q&A、AI Assistant |
| 解释 | Explain | the one-tap explanation of a word or sentence, separate from 讨论 | — |
| 不提前透露后文 | No spoilers | answering only from what the reader has already read (per book, and in the composer's + menu) | 阅读思考保护、Reading thought protection |
| 离线词典 | Offline dictionary | the downloadable ECDICT dictionary; a reader's own .mdx is 导入的词典 | — |
| 阅读记录 | Reading history | the reading stats workspace; one sitting is 一次阅读 / 阅读次数 | 历程、有效会话、Journey |
<!-- /generated -->

## Settings hints

Rule S2 in `CLAUDE.md`: a hint is one line in every language (on the desktop
about 36 Chinese or 75 Latin characters), sits under the title and control, and
has no full stop. Skip it when the title already says it. `npm run smoke:ci`
fails a hint that wraps.

## Settings paths

Text that sends the reader into Settings names the place the way the window
shows it, step by step with 「›」: 「设置 › AI › 对话模型」, "Settings › AI ›
Chat models". Never spell the path by hand: nest the generated one,
`「$t(settingsPath.services.models)」` (en: no quotes,
`under $t(settingsPath.services.models)`). There is one key per pane,
`settingsPath.<section>` or `settingsPath.<section>.<view>` as
`SETTINGS_HOMES` lists them, plus `settingsPath.advanced`; they are spelled from
the sidebar and tab labels as each locale loads
(`src/components/settings/settings-paths.ts`), so a path follows the pane when
it moves or is renamed. Text built in code uses `settingsPath(t, section, view)`.

Where a button fits, a button that opens the pane beats a path. `npm run
check:design` (`copy-settings-path`) rejects 设置 or Settings followed by →, ›,
· or >, and two settings labels joined that way («阅读 › 排版»).
