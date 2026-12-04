# Android emulator smoke run (package 9)

`android-smoke.yml` builds a debug x86_64 APK and runs `scripts/android-smoke.sh` on an API 35
emulator (GitHub ubuntu runner, L2). One APK, one boot, four steps in order:

| Step | Script | What it proves |
|---|---|---|
| install | `android-launch-check.sh` | Installs, cold-starts past the first-run guide, safe area, back key on the shelf, the search button brings up the keyboard |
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

Bugs it found on its first runs, fixed in the same PR: foliate's paginator laid out a section
whose iframe document had no body yet (an uncaught TypeError on a resize during load), and a
quick swipe turned two pages (the fling velocity was added on top of a drag that had already
carried the view most of a page; a swipe is now held to one page either way).
