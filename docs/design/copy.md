# Copy spec

Current. Read this before you add or change words a reader sees, in either
language. `npm run check:design` holds the three rules a machine can check
(where text lives, spacing, retired names); `tests/i18n-keys.test.ts` holds
that both languages have the same keys.

## Voice

- **Familiar names.** Call a thing what readers already call it (书签, 划线,
  生词本), not a name invented for the feature. The glossary below is the list.
- **Quiet and literate.** This is a reading app: short sentences, no exclamation
  marks, no marketing words, no jokes in error messages. Say what happened and
  what to do next.
- **Same word, same thing.** One concept has one name in each language across
  the app, in buttons, menus, settings and help.
- The tone is being refined with maple (更文雅, closer to a book than to a
  dashboard). When those principles are settled they go in this section and
  take precedence over the lines above.

## Where text lives

Every word on screen is an i18n key in `src/i18n/en.json` and
`src/i18n/zh.json`, read with `t()`. That covers text in JSX and the `title`,
`aria-label`, `aria-description`, `placeholder` and `alt` attributes. Strings
that are not shown (log lines, ids, CSS) stay in code.

A key reads like the place it is used (`settings.reading.pageTurnHint`), not
like its English text. Add both languages in the same change.

## Spacing

In Chinese, put a space between a Chinese character and Latin letters or
digits: «2 列», «3 分钟前», «问 AI», «iCloud 同步». A number placeholder counts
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
| 问 AI | Ask AI | talking to the assistant about the book (nav and reader). A rename to 讨论 is being decided; when it is, change it here | 问答、AI 助手、AI助手、Q&A、AI Assistant |
| 解释 | Explain | the one-tap explanation of a word or sentence, separate from 问 AI | — |
| 离线词典 | Offline dictionary | the downloadable ECDICT dictionary; a reader's own .mdx is 导入的词典 | — |
| 阅读记录 | Reading history | the reading stats workspace; one sitting is 一次阅读 / 阅读次数 | 历程、有效会话、Journey |
<!-- /generated -->

## Settings hints

Rule S2 in `CLAUDE.md`: a hint is one line in every language (on the desktop
about 36 Chinese or 75 Latin characters), sits under the title and control, and
has no full stop. Skip it when the title already says it. `npm run smoke:ci`
fails a hint that wraps.
