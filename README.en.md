<div align="center">

<img src="assets/icon.png" width="112" alt="Lantern">

# Lantern

**An ebook reader for English books, with AI built in**

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20iOS%20%7C%20Android-555?style=flat-square)](#download)
[![Release](https://img.shields.io/github/v/release/OA-Creation/lantern?style=flat-square&color=1f6feb&label=release)](https://github.com/OA-Creation/lantern/releases/latest)
[![License](https://img.shields.io/badge/License-MIT-555?style=flat-square)](LICENSE)

[Download](#download) · [AI design](#how-ai-fits-into-reading) · [Features](#features) · [Screenshots](#screenshots) · [Quick start](#quick-start) · [简体中文](README.md)

</div>

Lantern is a reader for people reading English books in a second language. It marks the words and sentences you probably don't know before you reach them; select anything and an explanation appears beside the sentence, written for your English level, with citations that jump back to the text. Every lookup and every bit of feedback makes later marks and explanations fit you better. Reads EPUB, PDF and TXT, and runs on your own AI service (OpenAI-compatible APIs, Anthropic, Ollama).

The interface and explanations are currently tuned for Chinese-speaking readers; explanations can also be all in English.

![Reader: explanation card beside the sentence, and a chat about the book](assets/screenshots/hero.png)

## How AI fits into reading

<table>
<tr>
<td width="46%" valign="top">
<b>Before you get stuck: pre-annotation</b><br><br>
When you open a chapter, Lantern estimates which words are beyond your vocabulary and writes their meaning above them in advance, including rare senses of common words and idioms. The few sentences clearly above your level get a translation line, with the original kept. Tap "I know this" once and the word is never marked again, in any book.
</td>
<td><img src="assets/screenshots/pregloss.png" alt="Pre-annotated words and a sentence translation"></td>
</tr>
<tr>
<td valign="top">
<b>Explained at your level</b><br><br>
Select a word or sentence and the card opens beside it. It knows the book, the chapter and the surrounding text, and writes for your CEFR level, explanation language and profile: vocabulary stays within your level, and a harder word that cannot be avoided is glossed on the spot. By default it only draws on what you have already read, and every citation jumps back to its sentence.
</td>
<td><img src="assets/screenshots/level-a2.png" alt="Card at A2" width="49%"> <img src="assets/screenshots/level-c1.png" alt="Card at C1" width="49%"></td>
</tr>
<tr>
<td valign="top">
<b>One piece of feedback, felt everywhere</b><br><br>
Every lookup, every "I know this" and every follow-up question flows back: pre-annotation is re-filtered, word mastery moves up or down, marks in the text fade, explanations shift emphasis, review groups words by where and why you met them and brings back the original sentence, and each book's difficulty is recomputed.
</td>
<td><img src="assets/screenshots/review-board.png" alt="Review piles, each with its reason"></td>
</tr>
<tr>
<td valign="top">
<b>Learning English while reading Chinese</b><br><br>
Open a Chinese book and about 3% of its words are swapped for English. Words from your vocabulary list come first and carry no hint, so you recall them; a new word gets a Chinese hint only the first time it appears in the book.
</td>
<td><img src="assets/screenshots/weave.png" alt="English words woven into a Chinese book"></td>
</tr>
<tr>
<td valign="top">
<b>Shaped to the way you read</b><br><br>
Every action in the selection menu and every module on the explanation card can be switched on or off and reordered. When the presets are not enough, write your own prompt to add new actions and modules, and bind any action to a shortcut, double-click or triple-click.
</td>
<td><img src="assets/screenshots/modules.png" alt="Custom explanation modules"></td>
</tr>
<tr>
<td valign="top">
<b>Knows you better over time</b><br><br>
The profile is a page the AI reads before every answer: you write the top half, and the AI summarises the bottom half from your follow-up questions across seven dimensions, weighting recent ones more. Each conclusion shows its evidence and can be rewritten or deleted, and the whole profile can be turned off.
</td>
<td><img src="assets/screenshots/profile.png" alt="Profile"></td>
</tr>
</table>

## Features

| Feature | Description |
| --- | --- |
| **AI lookup and explanation** | Words, phrases and whole passages; translation and follow-up chat inside the book. Explanations in Chinese, bilingual or all English |
| **Explained at your level** | Set a CEFR level, or convert from IELTS, TOEFL or CET scores; wording and length follow it |
| **Pre-annotation** | Hard words and hard sentences in English books; English words woven into Chinese books. Done per chapter and cached on the device, so rereading costs nothing |
| **Citations back to the text** | Answers carry footnote markers that jump to the sentence, across books too. Full-book index; asking with a Chinese name still finds the English text |
| **No spoilers** | Answers use only what you have read, unless you ask for the whole book |
| **Vocabulary and review** | Looked-up words are saved; mastery updates as you read; review blanks the word in its original sentence, scheduled with FSRS |
| **Book-open card** | The first time you open a book: how many of its words you know, the hardest chapters, and an estimated reading time, computed on the device |
| **Book recap** | A page of the words and notes from a book, to read before you return to it |
| **Highlights, notes, bookmarks** | Looked-up words stay marked in the text; notes and Q&A are filed by book and searchable |
| **Read aloud** | Dictionary recordings, system voices, Edge neural voices, custom TTS; continuous reading with sentence highlighting |
| **Offline dictionary** | Download ECDICT or import mdx dictionaries |
| **Typography** | Paper and dark themes, separate Chinese and Latin fonts, size, spacing and margins, scrolled or paginated |
| **Customisation** | Reorder or hide menu actions and card modules; add your own with prompts; bind shortcuts, double-click and triple-click |
| **Profile** | Your own notes plus preferences the AI summarises from your questions, read before every answer; inspectable, editable, can be turned off |
| **Sync and backup** | iCloud sync between Mac and iPhone; backup and restore; export to Markdown, CSV and Anki |
| **Scanned PDFs** | On-device OCR; start reading while it runs |
| **Reading stats** | Reading time, calendar and learning history |
| **MCP** | Built-in MCP server so Claude Code, Codex and others can read your library and vocabulary |

**Formats:** EPUB, PDF, TXT, Markdown, HTML; MOBI, AZW3, FB2 and CBZ can be read but not annotated. No DRM.

## Screenshots

https://github.com/user-attachments/assets/b9c2a311-f394-4341-a3f7-2e71f5605f38

<table>
<tr>
<td width="50%"><img src="assets/screenshots/citations.png" alt="Citations back to the text"><p align="center">Citations back to the text</p></td>
<td width="50%"><img src="assets/screenshots/book-open.png" alt="Book-open card"><p align="center">Book-open card</p></td>
</tr>
<tr>
<td><img src="assets/screenshots/flashcard.png" alt="Review in the original sentence"><p align="center">Review in the original sentence</p></td>
<td><img src="assets/screenshots/coverage.png" alt="How hard this book is for you"><p align="center">How hard this book is for you</p></td>
</tr>
<tr>
<td><img src="assets/screenshots/mastery.png" alt="Vocabulary"><p align="center">Vocabulary: mastery and its history</p></td>
<td align="center"><img src="assets/screenshots/phone.png" alt="iPhone" width="260"><p align="center">iPhone</p></td>
</tr>
</table>

## Download

| Platform | Download | Requires |
| --- | --- | --- |
| macOS | [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest) | macOS 12+, Apple silicon |
| Windows | [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest) | Windows 11 x64 |
| iPhone | [TestFlight public beta](https://testflight.apple.com/join/pKFwZ8Zh) | iOS 15+ |
| Android | The APK in [GitHub Releases](https://github.com/OA-Creation/lantern/releases/latest); download it on the phone and tap it to install | Android 7.0+, 64-bit phones |

The Windows installer is not signed, so the first time you run one downloaded from the web, Windows shows “Windows protected your PC”: click “More info”, then “Run anyway”. New versions downloaded from the web do the same.

The Android version is not in an app store yet. The first time, Android asks you to allow your browser to install unknown apps; when a new version is out, the app tells you and links to the download.

## Quick start

1. The first time you open Lantern, a short guide sets your English level, brings in your first book and connects an AI service (its endpoint and key)
2. Drag a book into the library
3. Open it and double-click any word

AI services, keys included, can sync between your own devices, end-to-end encrypted: through iCloud Keychain on Apple devices and through your own drive elsewhere, which cannot read the keys. The AI only receives the context the current question needs.

## Build from source

```bash
git clone https://github.com/OA-Creation/lantern.git
cd lantern
npm ci
npm run tauri dev
```

Requires Node.js 22 and Rust. Stack: Tauri 2, Rust, SQLite, React, foliate-js. Conventions are in [AGENTS.md](AGENTS.md).

## Credits and license

Based on [Quill](https://github.com/yicheng47/quill) by yicheng47; an independently maintained version, not an official release of the original project. The original [MIT License](LICENSE) and its copyright notice are kept.
