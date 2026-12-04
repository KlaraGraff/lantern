# Android shell: safe area, keyboard, back, bar icons (package 7)

The Android build reuses the iPhone layout unchanged. What Android does differently is handled in
two files that talk through one `addJavascriptInterface` object, `LanternAndroid`:

- `src-tauri/gen/android/app/src/main/java/com/klaragraff/lantern/MainActivity.kt` (native half)
- `src/services/android-shell.ts` (web half, installed from `App.tsx`; inert without the bridge)

| Concern | Native | Web |
|---|---|---|
| Safe area | Reads `systemBars ∪ displayCutout` insets, converts to CSS px, consumes them | Writes `--native-safe-*` on the root; `index.css` puts them in front of `env()` inside `--spacing-safe-*` |
| Gesture handle vs three buttons | `tappableElement` bottom inset > 0 → `buttons: true` | `--native-bottom-overlap: 0px`, so the floating tab bar sits above the buttons instead of riding in the band |
| Keyboard | Pads `android.R.id.content` by the IME inset (edge to edge disables `adjustResize`); bottom inset reported as 0 while it is up | `keyboard-viewport.ts`, as on the iPhone |
| Back | Own `OnBackPressedCallback` (`handleBackNavigation = false`); calls `__lanternSystemBack()`, or leaves when the page is not listening | Replays Esc (every layer already closes on Esc); "answered" = `preventDefault` or a layer removed/toggled within two frames. Then: blur a focused field and retry; on `/`, non-shelf workspace → shelf, shelf → `leaveApp()` (moveTaskToBack); other routes → history back or `/`. The reader's bare page leaves on the first back (`isSystemBack()`), not the keyboard's second Esc |
| Bar icons | `enableEdgeToEdge(SystemBarStyle.dark/light(TRANSPARENT))` per bar | Samples the first fairly opaque background under the top and bottom edge (`elementsFromPoint`), throttled on DOM changes |
| Glass tier | `isLowRamDevice` or < 3.5 GiB total → `solidGlass()` | `data-glass="solid"` on the root → opaque paper, no backdrop filter (planning decision 12-03: two tiers, no setting) |

Window background is the page colour (light/night `colors.xml`), so a cold start and the strip behind
a rising keyboard are paper, not white.

Verification: L1 Playwright with a fake bridge (Pixel 6 viewport, `?platform=android`); L2
`android-build.yml` emulator launch check.
