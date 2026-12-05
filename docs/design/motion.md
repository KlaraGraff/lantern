# Motion spec

Current. Read this before you add or change an animation, a transition, or the
way something appears or leaves. The values live in the Motion block of
`src/index.css`; the table below is generated from it. `src/components/motion.ts`
reads the same values for JavaScript.

`npm run check:design` fails a PR that writes a duration or a curve by hand
(`duration-300`, `transition: opacity 0.2s ease`, `{ duration: 250 }`); use a
token or one of the classes below.

## Temperament

灵动, settled with maple on 2026-12-01: things that grow out of something arrive
on a spring that goes about 4% past the end and back; long moves settle without
overshoot; exits are short and plain. Hover and press answer at once.

- **Arrive with a little life, leave quietly.** An exit is shorter than its
  entrance, never overshoots, and only has to not be a cut: the reader has
  already moved on.
- **Decisive where the hand is.** Dragging and docking land the frame the
  pointer lets go, with nothing left to settle.
- **One reward bounce.** A small confirmation (a copy that worked, a word saved)
  may use the strong spring once (`.motion-check-pop`). Nowhere else.
- **No motion switch in settings.** The app follows the system's «reduce
  motion»: every class below falls back to a short fade or nothing.
- The same set on macOS, Windows, iPhone and Android.

## Durations

Five lengths. Pick by what is moving, not by how it feels on one screen.

| Token | For |
| --- | --- |
| `--motion-instant` | Hover and press feedback; a crossfade between a placeholder and what replaces it. |
| `--motion-exit` | Anything leaving. |
| `--motion-fast` | Anything anchored to a click: menus, cards, segmented controls, switches. |
| `--motion-base` | Things that move a distance: dialogs, toasts, panels. |
| `--motion-travel` | Crossing screens: a page change, a cover growing into the reader, a card docking into a panel. |

In JavaScript: `motionDuration("fast")` and `motionEasing("spring-bouncy")` from
`motion.ts`, which read the CSS values. Check `prefersReducedMotion()` before
running an `Element.animate`.

## Curves

| Token | For |
| --- | --- |
| `--spring-bouncy` | Things that grow out of something: menus, cards, dialogs, a selection sliding, a switch. |
| `--spring-smooth` | Long moves: a page change, a panel, a page turn. No overshoot. |
| `--ease-out-soft` | Entrances on a plain curve. |
| `--ease-in-out-soft` | Anything that runs both ways and must look the same each way (a collapse, a crossfade). |
| `--ease-exit` | Exits. |
| `linear` | Opacity alone (a scrim, a fade). |

The springs are `linear()` curves, with the nearest `cubic-bezier` as the value
for engines without `linear()` (macOS 12). Both are below.

<!-- generated: tokens-motion -->
| Token | Value (springs: the fallback for engines without `linear()`) |
| --- | --- |
| `--motion-instant` | `100ms` |
| `--motion-exit` | `150ms` |
| `--motion-fast` | `280ms` |
| `--motion-base` | `360ms` |
| `--motion-travel` | `440ms` |
| `--ease-out-soft` | `cubic-bezier(0.16, 1, 0.3, 1)` |
| `--ease-in-out-soft` | `cubic-bezier(0.4, 0, 0.2, 1)` |
| `--ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` |
| `--spring-smooth` | `cubic-bezier(0.16, 1, 0.3, 1)` |
| `--spring-bouncy` | `cubic-bezier(0.32, 1.3, 0.6, 1)` |
| `--ease-spring` | `var(--spring-bouncy)` |
| `--ease-spring-strong` | `cubic-bezier(0.34, 1.56, 0.64, 1)` |
<!-- /generated -->

## Same kind, same motion

| What | Class | How it moves |
| --- | --- | --- |
| Menu, dropdown, word card growing from its anchor | `.motion-pop` | Scales from 0.9 at the anchor on the bouncy spring; a translucent menu also comes out of a blur. The owner sets `transform-origin` (`anchorTransformOrigin` in `motion.ts`). |
| Dialog | `.motion-dialog` on the panel, `.motion-scrim` on the backdrop | Panel rises on the bouncy spring; the scrim fades faster so it never delays the dialog. |
| Command palette | `.motion-palette` | Opens downward from where the eye already is. |
| Toast | `.motion-toast-in` | Rises from the bottom edge. |
| Something dropping in from the top | `.motion-drop-in` | |
| Reader side panel (stays mounted) | `.motion-panel` with `data-open` | Slides in on the smooth spring, out on a plain curve a little quicker. |
| Reader popover (mounts) | `.motion-float` | |
| A row or section opening | `.motion-collapse` with `data-open` | Height from 0 to its content (grid rows), both ways alike. |
| Placeholder to content | `.motion-crossfade` with `-out` / `-in` children | Ink crossfades; the placeholder keeps the height. |
| Cards arriving one after another | `.motion-stagger-in` with `--motion-stagger-index` | First cold start only. |
| Switching workspace without a view transition | `.motion-workspace` | |
| A small confirmation tick | `.motion-check-pop` | The one strong bounce. |
| A progress bar with no known end | `.motion-progress-sweep` (worn by `ProgressBar`) | A segment sweeps to the far end and back on `--ease-in-out-soft`; still, at half strength, under reduced motion. |
| A spinner | `Spinner` (`animate-spin`, linear) | Stops turning under reduced motion. |
| Streaming AI text | `.ai-ink` | Each word or character comes out of a short blur; no movement. |
| A new block of a streaming answer | `.ai-block-in` (from `rehypeBlockReveal`) | Each paragraph, heading or list item fades up the last 4px as it starts, once; a finished answer or one from history does not move. |
| The page behind a work sheet | `.motion-recede` on the screen, driven by `BottomSheet` with `detents` (`sheet-recede.ts`) | Scales to 0.94 and rounds its corners by how far the sheet has risen, on the sheet's own travel and spring; follows the finger while the grabber is held. Not under reduced motion or Android's solid glass. The sheet must render outside the receding box (`SheetHostContext`). |
| Selection moving between options | `SlidingIndicator` | Used by `Segmented`, `PanelTabs`, the rail. |
| Page turns in the reader | the reader's page-turn classes and `--page-turn*` | Chosen by the reader in settings. |

<!-- map: src/index.css (classes:motion-) -->
| Class | What it is |
| --- | --- |
| `.motion-check-pop` | A tick snapping into place (the strong spring). |
| `.motion-collapse` | Height from 0 to the content and back. |
| `.motion-crossfade` | The container of a placeholder-to-content crossfade. |
| `.motion-crossfade-in` | The arriving layer of a crossfade. |
| `.motion-crossfade-out` | The leaving layer of a crossfade. |
| `.motion-dialog` | A dialog's panel arriving and leaving. |
| `.motion-drop-in` | Something dropping in from the top. |
| `.motion-float` | A reader popover that mounts and unmounts. |
| `.motion-palette` | The command palette. |
| `.motion-progress-sweep` | An indeterminate progress bar's segment sweeping back and forth. |
| `.motion-panel` | A reader side panel sliding on `data-open`. |
| `.motion-pop` | A popover growing out of its anchor. |
| `.motion-scrim` | A dialog's backdrop fading. |
| `.motion-stagger-in` | Cards arriving one after another. |
| `.motion-toast-in` | A toast rising from the edge. |
| `.motion-workspace` | A workspace page arriving without a view transition. |
<!-- /map -->

## Rules

1. **Move `transform`, `opacity` and `filter` only.** Not width, height, top or
   left: those relayout every frame. The one exception is `.motion-collapse`,
   which animates grid rows because `height: auto` cannot be animated.
2. **Entrances fill `backwards`, never `both`.** A filled transform leaves the
   element composited, which traps `position: fixed` children (a drag preview
   once flew off inside the settings dialog). Exits fill `forwards`.
3. **Leaving goes through presence.** A layer that unmounts is wrapped in
   `<Presence>` / `usePresence` or portaled with `presencePortal`
   (`presence.tsx`), which keeps it mounted under `data-presence="closing"`
   until its exit ends. Do not hand-roll a `setTimeout` before unmount.
4. **Never block input.** A click during an animation acts on what is there; an
   exit does not hold the next screen back.
5. **Reduced motion.** Every new class gets its fallback in the
   `prefers-reduced-motion` block: a short fade or nothing.
6. **No literal times or curves.** A new kind of motion gets a class here (and a
   row in the table) or reuses one. A new duration or curve is a design
   decision: ask maple with a before/after recording first (see «A style the
   spec does not cover» in [ui.md](ui.md)).
7. **Do not fight a transform.** An element already positioned with `transform`
   (for example centred with `-translate-x-1/2`) wears the animation on a
   wrapper.

Some classes above still carry their own millisecond values (260, 300, 380 …)
from before the tokens; they are on the baseline list and move onto tokens as
they are touched.
