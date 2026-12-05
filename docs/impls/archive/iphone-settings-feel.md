> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# iPhone 升级 · 包 C：设置、手感、震动、图标

Part C of the iPhone redesign (`/mnt/project-files/design/iphone-upgrade-2026-11-30/分工与提示词.md`).
Packages A (navigation/home), B (reader) and D (study pages) run in parallel; this one
touches only settings, `ui/` primitives, the motion block of `index.css`, haptics and the
iOS icon.

## What changes

| # | Change | Where | Mac visible? |
| --- | --- | --- | --- |
| 1 | Narrow settings root: each row gets a tinted icon tile and shows its current value (language, sync, model) | `settings-sections.ts` (tile colour per row), `SettingsModal.tsx` | No (narrow only) |
| 2 | Shared row classes `SETTINGS_ROW` / `SETTINGS_ROW_TEXT` replace the ~45 hand-copied row class strings. Below `md` the row wraps: a wide control (select, text field, button) drops under its label at full width instead of squeezing the label into three lines; switches and steppers stay on the right | `settings/types.ts`, every settings pane (mechanical swap) | No |
| 3 | `ui/Stepper`: − value + with the value still typeable. Replaces every number box in Settings (reading layout ×5, learner profile limit, cloud concurrency) | `ui/Stepper.tsx` | **Yes, approved** |
| 4 | Touch feel: press-shrink on buttons, one spring curve (`--ease-spring`) for pop-overs, dialogs and the palette | `index.css` motion block | Curve only (approved: shared tokens) |
| 5 | Haptics: `tauri-plugin-haptics` on mobile targets only; `services/haptics.ts` listens for clicks on `[data-haptic="light|medium|select"]`; 触感反馈 switch in 通用 (default on, local-only key `haptic_feedback`) | `Cargo.toml`, `lib.rs`, `capabilities/mobile.json`, `platform.ts` (`hasHaptics`), `main.tsx` | No |
| 6 | iOS dark + tinted app icon, same artwork | `gen/apple/Assets.xcassets/AppIcon.appiconset` | No |

## Decisions

- **Rows: classes, not a component.** A `<SettingsRow title hint>` component would mean
  rewriting the children of every row; the rows already share one markup shape and differ
  only in the class string, so a constant is the smallest change that makes the row one
  place. Flex-wrap with a text basis of 12rem is what decides "fits beside / goes under",
  so nothing measures anything.
- **Steppers everywhere, no sliders.** Line spacing has an "auto" state and every value
  has a hard min/max a slider would hide; one control for all number rows is less to
  maintain. A slider stays an option for 页边距 if maple wants it.
- **Haptics through `invoke`, not the npm guest package.** Two plugin commands
  (`impact_feedback`, `selection_feedback`); the guest package would add a dependency for
  two one-line calls. Desktop never calls them (`platform.hasHaptics` is false), and the
  Rust crate is not compiled for desktop at all.
- **Click, not pointerdown.** A touch that turns into a scroll must not buzz.
- **Press shrink uses the `scale` property in `@layer base`**, so it never fights a
  `transform`/`translate` used for positioning, and any element's own `scale-*`
  utility wins.
- **Icon:** one 1024 "single size" entry with any/dark/tinted appearances (Xcode 16+);
  actool renders every size. Dark = the same picture dimmed; tinted = its luminance.

## Not done here (left for later / other packages)

- Page push/pop transitions and large titles collapsing on scroll: both need the page
  shells owned by packages A/B. Written up in the PR.
- `data-haptic` on non-settings elements: packages A, B, D.
- macOS 26 layered icon format: not worth it until the Mac icon itself is redrawn.
