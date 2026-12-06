# Android emulator smoke run (package 9)

`android-smoke.yml` builds a debug x86_64 APK and runs `scripts/android-smoke.sh` on an API 35
emulator (GitHub ubuntu runner, L2). One APK, one boot, five steps in order:

| Step | Script | What it proves |
|---|---|---|
| install | `android-launch-check.sh` | Installs, cold-starts past the first-run guide, safe area, back key on the shelf, the search button brings up the keyboard |
| zone | `android-smoke-zone.sh` | The time zone the app logged at start is the emulator's, Asia/Shanghai, not UTC (`src/time.rs`). The emulator is switched before install (AlarmManager through the shell; a snapshot keeps the zone it was saved in) and put back afterwards, so the later steps run in the zone they always had |
| import | `android-import-check.sh` | Public-domain EPUBs arrive through the system picker and through "Open with" |
| reading | `android-smoke-check.mjs` | Swipe forward/back and a right-edge tap turn pages, a swipe exactly one page; a tapped word opens its card with the dictionary entry; the card's pronounce button starts speech; a settings stepper, the reading position and the library survive `am force-stop` and a relaunch |
| speech | `android-speech-check.sh` | Read aloud through the system TTS engine: voices, speak to the end, pause/resume, cancel |

Touches are real (`adb shell input`), converted from CSS pixels through the WebView's on-screen
bounds and `devicePixelRatio`; the page is read back over the debug WebView's DevTools socket. The
release APK keeps its own launch-and-import run in `android-build.yml`.

When it runs: pull requests and pushes to `main` that touch the Android shell, the speech bridge
or these scripts; nightly on `main` for everything else (the reader changes far more often than
these paths, and a 15-minute emulator run per frontend PR is not worth it); by hand.

Reading the result: the job summary has a table per step and per reading check; every screenshot
is in the log between `ANDROID-SCREENSHOT-BEGIN <name>` / `END` markers (base64 JPEG) and in the
`android-smoke` artifact.

Bugs it found on its first runs, fixed in the same PR (#268):

1. foliate's paginator laid out a section whose iframe document had no body yet: an uncaught
   TypeError on a resize during load.
2. A quick swipe turned two pages: the fling velocity was added on top of a drag that had already
   carried the view most of a page. A swipe is now held to one page either way.
3. Phone: the pinned compact title showed the home greeting over 生词本 / 笔记 / 问 AI / 阅读记录.
   Every visited workspace stays mounted behind `<Activity mode="hidden">`, and `LargeTitleBar`
   took the hidden home heading (0×0, read as "scrolled off").
4. Phone reader: back with 目录 (or any of the reader's own sheets) open left the book. The
   reader's Esc handler bailed on any modal dialog, including its own sheets, which wait on it.
5. Android back: Tauri's `AppPlugin` adds a back callback after `MainActivity`'s, so Android asks
   it first, and with no JS listener it runs WebView history back (a word card open → the shelf).
   The page now listens for its `back-button` event too (`android-shell.ts`).

Found later (2026-12-05, one run in four, on the 4.0.0 batch): the same no-body document reached
the paginator's `#afterScroll`, whose visible-range walk threw `createTreeWalker … parameter 1 is
not of type 'Node'` as an unhandled rejection. `#afterScroll` now returns while the section has no
body. The check records the first stack frames of an unhandled rejection since then.

Also in the run, not the app: every step runs under a time limit, a lost emulator skips the rest,
the job gates on a status file, and each gallery back press is traced (`keys`, history calls,
focus) into `smoke.json`.
