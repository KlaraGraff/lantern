# Interface spec

Current. Read this before you change anything a reader sees. Motion has its own
spec ([motion.md](motion.md)), and so do words on screen ([copy.md](copy.md)).

What a machine can hold, it holds: `npm run check:design` runs in `npm run lint`
and in CI, and fails a PR that adds a hand-written value or goes around a shared
piece. The last section lists its rules. The tables of tokens below are
generated from `src/index.css`, so they cannot drift from it: `npm run check:docs`
fails when they do and `npm run check:docs -- --fix` rewrites them.

## Temperament

The look is called 纸灯 (paper lantern): warm paper, ink, and one amber light.

- **Paper, not glass.** Content sits on opaque paper: the page (`bg-bg-page`),
  cards and dialogs (`bg-bg-surface`). Only what floats over content is
  translucent: the top-row toolbar (`.toolbar-group`), menus (`.surface-menu`),
  the command palette (`.surface-palette`).
- **Ink for text, amber for intent.** Text takes the text tokens. The accent is
  for the one thing to do on a view and for progress, never for decoration.
- **Quiet chrome.** Selection is tone, never an outline. A scroller fades at its
  edge (`.scroll-edge`) instead of drawing a header line. Shadows are warm brown
  at low alpha, never grey: a grey shadow on cream paper reads as dirt.
- **Reading first.** Book text and anything quoted from a book is serif
  (`font-serif`); interface is sans. Space is generous; a screen holds one task.
- maple likes the overall look of Anthropic's Claude apps. Where this spec is
  silent, lean that way (calm, few colours, generous space) and design what the
  screen needs rather than copying an old screen or another app's numbers.

## A style the spec does not cover

Ask before you invent. In order:

1. **Look for what exists.** The tokens and shared pieces below,
   `docs/arch/map.md`, and a screen that already does the same kind of thing.
   If one fits, use it, even if it is not exactly what you pictured.
2. **Nothing fits: ask maple with pictures.** Shoot the screen before and after
   (the smoke harness, `npm run smoke`, or a Playwright shot of it), number and
   name every image («图 1 现在», «图 2 方案 A：…»), recommend one, and put them
   to maple in plain Chinese. Do not merge the new look before maple picks.
3. **Land the decision as a rule.** The new token, class or shared component and
   its line in this spec go in the same PR, so the next screen can only reuse
   it.
4. `design-exempt: <why>` on the line (or the line above) is for a value that is
   one of a kind by nature: a measured hit area, a book's own colour, a drawing.
   It is not a way to skip step 2.

## Colour

Colours are the `@theme` tokens: `bg-…`, `text-…`, `border-…` with the names
below. Tailwind's own palette (`bg-gray-100`, `text-white`, `bg-black/40`) and
hand-written colours (`bg-[#…]`, `rgba(…)` in a style) are off the spec. A
mask's `#000` is not a colour (a mask reads only opacity) and is fine.

- Light and dark are scopes. A variable that differs in the dark sheet is set in
  `.dark, .scheme-dark` and, at its light value, in `.scheme-light`
  (`docs/impls/color-scheme-scope.md`). A portal carries its scope with
  `schemeScopeOf()`.
- Text on an accent or danger fill is `text-on-accent` / `text-on-danger`;
  accent-coloured text is `text-accent-text`; content never takes
  `text-text-placeholder`. Text is WCAG AA in both sheets (the `contrast` smoke
  check measures it).
- Colours that are data, not interface (reader themes, highlight and marker
  palettes, the colour picker) live in their own modules and are exempt:
  `src/pages/reader/reader-theme.ts`, `src/components/mark-palette.ts`,
  `src/components/marker-style.ts`, `src/components/reader-settings.ts`,
  `src/components/ui/ColorSwatches.tsx`, `src/components/ui/ColorControl.tsx`.

<!-- generated: tokens-color -->
| Token | In a class | Light | Dark |
| --- | --- | --- | --- |
| `--color-bg-page` | `bg-bg-page` | `#f5f1e8` | `#151311` |
| `--color-bg-surface` | `bg-bg-surface` | `#fdfbf7` | `#1d1a17` |
| `--color-bg-muted` | `bg-bg-muted` | `#f3eee4` | `#100e0c` |
| `--color-bg-input` | `bg-bg-input` | `#ede7db` | `#2a2521` |
| `--color-text-primary` | `text-text-primary` | `#1f1b16` | `#f1ebe0` |
| `--color-text-body` | `text-text-body` | `#26211b` | `#e6dfd2` |
| `--color-text-secondary` | `text-text-secondary` | `#4a433a` | `#cfc6b8` |
| `--color-text-muted` | `text-text-muted` | `#6c6358` | `#a79d8e` |
| `--color-text-placeholder` | `text-text-placeholder` | `#9a9084` | `#857a6c` |
| `--color-border` | `border-border` | `#e2dacb` | `#2e2823` |
| `--color-border-light` | `border-border-light` | `#efe8da` | `#262220` |
| `--color-progress-fill` | `bg-progress-fill` | `#1f1b1640` | `#f1ebe040` |
| `--color-progress-track` | `bg-progress-track` | `#1f1b1624` | `#f1ebe024` |
| `--color-accent` | `bg-accent` / `text-accent` / `border-accent` | `#b4561f` | `#e08a4e` |
| `--color-accent-bg` | `bg-accent-bg` / `text-accent-bg` / `border-accent-bg` | `#f6e5d6` | `#3a2718` |
| `--color-accent-text` | `text-accent-text` | `#a04c19` | `#efa068` |
| `--color-on-accent` | `text-on-accent` | `#ffffff` | `#151311` |
| `--color-deep-purple` | `bg-deep-purple` / `text-deep-purple` / `border-deep-purple` | `#6d4fc2` | `#8b6fd6` |
| `--color-purple` | `bg-purple` / `text-purple` / `border-purple` | `#8b6fd6` | `#a78bfa` |
| `--color-lavender` | `bg-lavender` / `text-lavender` / `border-lavender` | `#b39fe6` | `#c4b5fd` |
| `--color-soft-lilac` | `bg-soft-lilac` / `text-soft-lilac` / `border-soft-lilac` | `#d3c7f2` | `#4a3f68` |
| `--color-mist` | `bg-mist` / `text-mist` / `border-mist` | `#efeafa` | `#302647` |
| `--color-dark` | `bg-dark` / `text-dark` / `border-dark` | `#1f1b16` | `#f5f1e8` |
| `--color-success` | `bg-success` / `text-success` / `border-success` | `#3b7d4f` | `#4fa66a` |
| `--color-success-text` | `text-success-text` | `#2f6b42` | `#7cc892` |
| `--color-danger` | `bg-danger` / `text-danger` / `border-danger` | `#b33a2e` | `#e25b4c` |
| `--color-danger-hover` | `bg-danger-hover` / `text-danger-hover` / `border-danger-hover` | `#962f25` | `#ec6e60` |
| `--color-danger-bg` | `bg-danger-bg` / `text-danger-bg` / `border-danger-bg` | `#fbeeeb` | `#3a1c19` |
| `--color-danger-border` | `border-danger-border` | `#efc3bc` | `#7a2e27` |
| `--color-danger-text` | `text-danger-text` | `#a8362b` | `#f08a7c` |
| `--color-on-danger` | `text-on-danger` | `#ffffff` | `#151311` |
| `--color-warning` | `bg-warning` / `text-warning` / `border-warning` | `#a2731c` | `#e0a75a` |
| `--color-link` | `text-link` | `#1f5fa8` | `#7fb2f0` |
| `--color-link-light` | `text-link-light` | `#3b7bc7` | `#a6c8f5` |
| `--color-overlay` | `bg-overlay` | `rgba(31, 27, 22, 0.45)` | `rgba(15, 12, 10, 0.72)` |
| `--color-reader-original-bg` | `bg-reader-original-bg` | `#ffffff` | same |
| `--color-reader-original-border` | `border-reader-original-border` | `#d4d4d8` | same |
| `--color-reader-paper-bg` | `bg-reader-paper-bg` | `#F2E9D8` | same |
| `--color-reader-quiet-bg` | `bg-reader-quiet-bg` | `#71717b` | same |
| `--color-reader-dark-bg` | `bg-reader-dark-bg` | `#1b1b1f` | same |
| `--color-reader-dark-border` | `border-reader-dark-border` | `#34343d` | same |
| `--color-reader-eye-care-bg` | `bg-reader-eye-care-bg` | `#E7EFE4` | same |
| `--color-band-1` | `bg-band-1` / `text-band-1` / `border-band-1` | `#e7dffa` | `#332c4a` |
| `--color-band-2` | `bg-band-2` / `text-band-2` / `border-band-2` | `#cfc0f3` | `#443a66` |
| `--color-band-3` | `bg-band-3` / `text-band-3` / `border-band-3` | `#b49aec` | `#584a85` |
| `--color-band-4` | `bg-band-4` / `text-band-4` / `border-band-4` | `#9470dd` | `#7259ab` |
| `--color-band-5` | `bg-band-5` / `text-band-5` / `border-band-5` | `#6f43c4` | `#9d84da` |
| `--color-band-unlisted` | `bg-band-unlisted` / `text-band-unlisted` / `border-band-unlisted` | `#d6d6dc` | `#3d3d46` |
| `--color-mastery-new` | `bg-mastery-new` / `text-mastery-new` / `border-mastery-new` | `#c4b5fd` | `#4c3f80` |
| `--color-mastery-learning` | `bg-mastery-learning` / `text-mastery-learning` / `border-mastery-learning` | `#8b5cf6` | `#8461e0` |
| `--color-mastery-familiar` | `bg-mastery-familiar` / `text-mastery-familiar` / `border-mastery-familiar` | `#6021c0` | `#b8a6fd` |
| `--color-mastery-mastered` | `bg-mastery-mastered` / `text-mastery-mastered` / `border-mastery-mastered` | `#2e1065` | `#f0ebff` |
<!-- /generated -->

## Type

Eight steps, nothing in between (`docs/impls/type-scale.md`). A sentence is
never smaller than `text-caption`; `text-micro` is for small marks only.
`scripts/check-type-scale.mjs` holds it.

<!-- generated: tokens-type -->
| Class | Size | Line height |
| --- | --- | --- |
| `text-micro` | 11px | 14px |
| `text-caption` | 12px | 17px |
| `text-body` | 13px | 19px |
| `text-callout` | 14px | 21px |
| `text-subhead` | 16px | 23px |
| `text-title` | 18px | 25px |
| `text-headline` | 22px | 28px |
| `text-display` | 26px | 32px |
<!-- /generated -->

## Radius

One name per kind of thing, so nested corners stay concentric: an 8px item in a
14px menu with 6px padding, a 16px card in a 24px dialog with 8px padding.
Buttons, single-line fields, select triggers, search fields and switches are
capsules (`rounded-full`). The older `rounded-sm` … `rounded-xl` steps remain for
code that has not moved yet; new code names the kind (`rounded-item`,
`rounded-card` …). Tailwind's bare `rounded`, `rounded-2xl` and
`rounded-[13px]` are off the spec.

<!-- generated: tokens-radius -->
| Token | In a class | Value |
| --- | --- | --- |
| `--radius-sm` | `rounded-sm` | `4px` |
| `--radius-md` | `rounded-md` | `8px` |
| `--radius-lg` | `rounded-lg` | `10px` |
| `--radius-xl` | `rounded-xl` | `16px` |
| `--radius-full` | `rounded-full` | `9999px` |
| `--radius-item` | `rounded-item` | `8px` |
| `--radius-field` | `rounded-field` | `10px` |
| `--radius-menu` | `rounded-menu` | `14px` |
| `--radius-card` | `rounded-card` | `16px` |
| `--radius-panel` | `rounded-panel` | `20px` |
| `--radius-dialog` | `rounded-dialog` | `24px` |
<!-- /generated -->

## Shadow

Three levels and nothing else. Floating surfaces (`.surface-menu`,
`.surface-dialog`, `.surface-panel`, `.toolbar-group`) carry their own shadow;
do not add one on top. A control floating alone over content, like the phone's
reading button on a book's page, borrows the toolbar's:
`shadow-[var(--toolbar-shadow)]`.

<!-- generated: tokens-shadow -->
| Token | In a class | Value |
| --- | --- | --- |
| `--shadow-card` | `shadow-card` | `0px 1px 2px rgba(60, 45, 20, 0.08), 0px 8px 20px -10px rgba(60, 45, 20, 0.28)` |
| `--shadow-popover` | `shadow-popover` | `0px 1px 2px rgba(60, 45, 20, 0.08), 0px 14px 30px -12px rgba(60, 45, 20, 0.35)` |
| `--shadow-context` | `shadow-context` | `0px 2px 4px rgba(31, 27, 22, 0.12), 0px 24px 48px -16px rgba(31, 27, 22, 0.4)` |
<!-- /generated -->

## Spacing

Tailwind's 4px grid (`p-2`, `gap-3`, `mt-6` …) plus the named spaces below.
Arbitrary lengths (`p-[13px]`, `gap-[0.7rem]`) are off the spec; if a layout
needs a measured number, it is a named space here or a `design-exempt` line
with the reason.

<!-- generated: tokens-spacing -->
| Token | In a class | Value |
| --- | --- | --- |
| `--spacing-page` | `p-page`, `gap-page`, `h-page` … | `24px` |
| `--spacing-section` | `p-section`, `gap-section`, `h-section` … | `max(24px, 1.5%)` |
| `--spacing-header-h` | `p-header-h`, `gap-header-h`, `h-header-h` … | `56px` |
| `--spacing-titlebar` | `p-titlebar`, `gap-titlebar`, `h-titlebar` … | `calc(44px / var(--app-zoom, 1))` |
| `--spacing-titlebar-slim` | `p-titlebar-slim`, `gap-titlebar-slim`, `h-titlebar-slim` … | `calc(32px / var(--app-zoom, 1))` |
| `--spacing-rail-inset` | `p-rail-inset`, `gap-rail-inset`, `h-rail-inset` … | `calc(8px / var(--app-zoom, 1))` |
| `--spacing-lights-clear` | `p-lights-clear`, `gap-lights-clear`, `h-lights-clear` … | `0px` |
| `--spacing-safe-top` | `p-safe-top`, `gap-safe-top`, `h-safe-top` … | `var(--native-safe-top, env(safe-area-inset-top, 0px))` |
| `--spacing-safe-right` | `p-safe-right`, `gap-safe-right`, `h-safe-right` … | `var(--native-safe-right, env(safe-area-inset-right, 0px))` |
| `--spacing-safe-bottom` | `p-safe-bottom`, `gap-safe-bottom`, `h-safe-bottom` … | `var(--native-safe-bottom, env(safe-area-inset-bottom, 0px))` |
| `--spacing-safe-left` | `p-safe-left`, `gap-safe-left`, `h-safe-left` … | `var(--native-safe-left, env(safe-area-inset-left, 0px))` |
<!-- /generated -->

## Layers

How high a floating thing sits. These are the only z-index values outside a
component's own insides: a class takes `z-(--layer-dialog)`, a style
`var(--layer-dialog)`. Two things on one layer stack in the order they opened
(a later portal lands later in `<body>`), which is how a confirm sits over
another dialog. Order inside one component (`z-10` … `z-40`, the reader's
bars and scrims) is that component's business. The check fails a number
(`z-[60]`, `zIndex: 70`).

<!-- generated: tokens-layer -->
| Token | In a class | Value | For |
| --- | --- | --- | --- |
| `--layer-screen` | `z-(--layer-screen)` | 50 | Full-window views over the app: settings, the book's open card. |
| `--layer-float` | `z-(--layer-float)` | 60 | Floats over the reader and pages: the learning cards. |
| `--layer-sheet` | `z-(--layer-sheet)` | 70 | The command palette and the reader's chapter palette. |
| `--layer-dialog` | `z-(--layer-dialog)` | 80 | Dialogs and their backdrop (ui/Dialog). |
| `--layer-popover` | `z-(--layer-popover)` | 90 | Menus, context menus, popovers, dropdowns and their touch sheet: above the dialog they open from. |
| `--layer-toast` | `z-(--layer-toast)` | 100 | Toasts: seen over anything the reader is doing. |
| `--layer-system` | `z-(--layer-system)` | 110 | The few that must cover everything: first-run onboarding, MCP approval. |
<!-- /generated -->

## Icon sizes

Six steps, following the text beside the icon (maple, 2026-12-05, I1):

| Size | Beside | For example |
|---|---|---|
| 12 | a caption (`text-micro`, `text-caption`) | a chip, a footnote, a row's meta line |
| 14 | body text (`text-body`, `text-callout`) | a text link, a menu item, a settings action |
| 16 | a small button or a list row | dialog buttons, list rows, the library toolbar |
| 20 | the navigation rail; a page's error mark | the rail's tabs, the error page |
| 24 | the phone's tab bar; the picture on an empty list | the tab bar, an empty discussion or notes list |
| 32 | the picture of a whole page's state | review finished, an export done or failed |

`size` on an icon from `src/components/icons.ts` is typed `IconSize`, so a
size between the steps does not compile; the `icon-size` rule says the same
in lint for icons held in variables. `scripts/codemods/icon-ladder.mjs` folds
strays onto the ladder (13 → 14, 15 and 17 → 16, 18 → 20, …). The app's logo
is not an icon and carries `design-exempt`.

## Dialogs

Every dialog is `ui/Dialog` (or `settings/ConfirmDialog`, its yes/no form).
Settled with maple on 2026-12-05 (D1):

- **Three widths, by purpose.** `sm` 400: a confirmation, a delete. `md` 520:
  a form, a choice. `lg` 760: a tool or an explanation.
- **Title top left, no icon.** A dangerous action says so with the red primary
  (`<Button variant="danger">`), not with a picture.
- **× only on `lg`.** `sm` and `md` close with 取消 and Escape.
- **Buttons bottom right**, cancel first, the one primary last (one amber
  primary per screen; a delete is red).
- **Escape closes the topmost layer only**, never the one under it
  (`layer-stack.ts`; menus and sheets are layers too). A click on the backdrop
  closes as well, except when the form has unsaved changes (`dirty`) or work is
  running that cannot be stopped (`dismissible={false}`).
- **Focus** moves in when it opens and back to what opened it when it closes.
- **Every dialog leaves** with the dialog exit: mount it inside `<Presence>`
  (or pass `open`).
- On a phone a dialog stays a centred card; `lg` may take the whole screen
  (`fullScreenOnPhone`, the AI index does).

Not dialogs, so not the shell: the settings window, the command palettes, the
phone's bottom sheet, the first-run card and the book's open card. They use
the layer names.

## Surfaces

The classes a floating thing wears. Pick by what the thing is, not by how it
should look.

<!-- map: src/index.css (classes:surface-) -->
| Class | Use it for |
| --- | --- |
| `.surface-menu` | Menus and dropdown lists: thick translucent material, 14px corner, 6px inset. |
| `.surface-palette` | The command palette: the menu's material with a larger corner and a deeper shadow. |
| `.surface-panel` | Floating panels in the reader (contents, typography, AI). |
| `.surface-dialog` | Dialogs: opaque paper, no border, a rim and a deep shadow. |
<!-- /map -->

Also: `.toolbar-group` (a page's top-row tools in one glass capsule),
`.toolbar-search` (the capsule search beside it), `.segmented` (drawn by
`Segmented`), `.scroll-edge` (the fade a scroller gets instead of a line),
`.empty-state` (an empty page's note, about two fifths down the free space),
and the `pressable` utility (the press feedback every button already has).

## Shared components

Use these rather than building the same thing again. The check fails a
hand-made filled button, switch or native `<select>` outside them.

<!-- map: src/components/ui (*.tsx, *.ts) -->
| File | What it is |
| --- | --- |
| `BottomSheet.tsx` | A sheet rising from the bottom edge: the touch form of a dropdown or any desktop popover. |
| `bottom-sheet-drag.ts` | The drag-to-dismiss maths behind `BottomSheet`. |
| `Button.tsx` | Every button: `primary`, `danger`, `secondary`, `ghost`, `icon`; 32 / 36 / 40px, 44px on touch; capsule. One `primary` per view. |
| `Chip.tsx` | One option of a multiple choice; tone and a check say it is on. |
| `ColorControl.tsx` | A colour picker: swatches, hex field, opacity. |
| `ColorSwatches.tsx` | The quick-pick swatches on their own, for beside a preview. |
| `ComboField.tsx` | A text field with its known-good values one click away. |
| `DetailedHint.tsx` | A one-line settings hint with the full explanation behind a disclosure. |
| `Dialog.tsx` | Every dialog: three widths (`sm` 400 · `md` 520 · `lg` 760), title, body, button row; Escape, backdrop, focus, layer and exit built in. |
| `Disclosure.tsx` | `DisclosureSummary`: the summary row of a `<details>`, a chevron that turns, never the browser's triangle. |
| `FitLabel.tsx` | A one-line label that shrinks to fit a fixed slot (rail, phone tab bar) instead of cutting off. |
| `fit-label.ts` | The measuring behind `FitLabel`. |
| `Input.tsx` | A text field. |
| `LoadMoreSentinel.tsx` | The end of a list that loads more as it comes into view. |
| `LoadingNote.tsx` | The 「加载中」 note, painted only after 400 ms so a fast read never flashes it. |
| `OptionMenu.tsx` | The dropdown list of `Select` and `ComboField`, portaled and placed by hand. |
| `PanelTabs.tsx` | The docked side panel's tab switcher. |
| `ProgressBar.tsx` | The one progress bar for work under way: 4px amber capsule, `value` 0–1, or a sweep when the end is unknown. Not for showing a value. |
| `radio-group.ts` | Arrow-key movement for a group of options (`Segmented`, `PanelTabs`). |
| `Segmented.tsx` | A single choice among two to five short options, or a tab strip. |
| `Select.tsx` | A single choice among more or longer options; a bottom sheet on touch. |
| `Slider.tsx` | A continuous value. |
| `SlidingIndicator.tsx` | The selection background that slides between options in a nav, tab strip or segmented control. |
| `SortableList.tsx` | A list reordered by dragging a grip. |
| `Spinner.tsx` | The one spinner: sm 12 · md 16 · lg 24, shown after 400 ms, still under reduced motion; in a button, `fallback` keeps the button's icon until then. |
| `Stepper.tsx` | A number moved in steps with − and +. |
| `Tag.tsx` | A small neutral label beside a name (「推荐」, the jobs a model does): micro text on the input ground, the surface ground on a tinted row. Never amber, never a button. |
| `Toast.tsx` | A short notice; shown through the toast stack (`toast-stack.tsx`). |
| `Toggle.tsx` | An on/off switch. |
| `useFailureToast.tsx` | Say that something the reader asked for did not happen. |
| `wait-delay.ts` | The 400 ms every loading sign waits before it shows (`useWaitDelay`), and the spinner's sizes. |
<!-- /map -->

Outside `ui/`: `PageHeader.tsx` (a page's title row), `settings/SettingsRow.tsx`
(every settings row; rules S1 to S5 in `CLAUDE.md`), `settings/ConfirmDialog.tsx`
(a yes/no question on the `sm` dialog), `presence.tsx` (layers that leave with
an animation), `use-modal-keys.ts` (focus, Tab and Escape in a modal layer),
`layer-stack.ts` (which open layer the keyboard belongs to), `icons.ts` (every
icon).

## Same kind, same look

Two things of the same kind look and move the same, wherever they are.

| Kind | How |
| --- | --- |
| Menu, dropdown | `OptionMenu` or `.surface-menu` + `.motion-pop`; items `rounded-item`. |
| Dialog | `ui/Dialog`, three widths (`sm` / `md` / `lg`), or `ConfirmDialog`; see «Dialogs». |
| Disclosure | A native `<details>` with `DisclosureSummary` (a turning chevron, never the browser's triangle). |
| Reader panel | `.surface-panel` + `.motion-panel` (stays mounted) or `.motion-float` (mounts). |
| Notice | `Toast` in the stack; a failure through `useFailureToast`. |
| A choice | S1: `Segmented` / `Select` / `Chip` / `Toggle`. Selection is tone, not a border. |
| Button | `Button`. Icon buttons are `variant="icon"`. |
| Tag | `Tag`: a neutral label beside a name, never amber (R1). |
| Field | `Input` / `ComboField`: capsule on one line, `rounded-field` on several. |
| Page title row | `PageHeader`. |
| Empty page | `.empty-state`. |
| Loading | Nothing shows for the first 0.4 s. `Spinner`: one shape in three sizes, sm 12 beside a caption, md 16 in body text or a button, lg 24 for a whole area. `ProgressBar`: 4px, a capsule, amber; `value` 0–1, or a segment that sweeps back and forth when the end is unknown. `LoadingNote` or a placeholder in the content's shape for a list or card. |
| Settings row | `SettingsRow` inside a `SettingsGroup`. |
| Focus | The global `:focus-visible` ring. Do not draw a second one. |

## Skeleton

What must go through the common path, and what each part may do its own way.

**Always through the common path** (each has a check):

| Concern | The one way | Checked by |
| --- | --- | --- |
| OS differences | `src/services/platform.ts` (front end); `#[cfg]` rules in Rust | ESLint; `scripts/check-platform-cfg.mjs` |
| Icons | `src/components/icons.ts` | ESLint |
| Settings | `useSettings` (front end), `commands/settings.rs` (back end) | `check:design` (`arch-settings`) |
| Anything portaled out of the tree | `presencePortal` (animated exit, colour scope) | `check:design` (`arch-portal`) |
| Words on screen | i18n keys (`src/i18n/*.json`) | `check:design` (`copy-hardcoded`), `tests/i18n-keys.test.ts` |
| Light and dark | the scheme scopes above | `scripts/check-color-scheme.mjs` |
| Credentials | `secrets.db` and the credential sync store, never `lantern.db` | review; `docs/impls/credential-sync.md` |

**Free to vary:** a page's own layout and composition (as long as it is built
from the tokens and shared pieces), the book's typography inside the reader
(the reader's settings own it), and data colours (the exempt modules above).

## What the check holds

<!-- generated: design-rules -->
| Rule | Fails on | Do instead |
| --- | --- | --- |
| `color-palette` | Tailwind's own colours instead of the 纸灯 tokens | Use a token: bg-bg-page/surface/muted/input, text-text-primary/body/secondary/muted, border-border, bg-overlay, text-on-accent, the danger/success/warning tokens. |
| `color-literal` | A colour written by hand | Use a colour token, or add one to @theme (with its dark value in `.dark, .scheme-dark` and `.scheme-light`) after maple approves it. |
| `radius` | A radius off the ladder (item 8 · field 10 · menu 14 · card 16 · panel 20 · dialog 24) | Use rounded-item / -field / -menu / -card / -panel / -dialog / -full (or rounded-sm for a 4px mark). Tailwind's rounded-md/lg/xl and pixel values are the old way. |
| `shadow` | A shadow that is not one of the three | Use shadow-card, shadow-popover or shadow-context, or the surface classes (.surface-menu, .surface-dialog, .surface-panel) that carry their own; a control floating alone over content borrows the toolbar's, shadow-[var(--toolbar-shadow)]. |
| `spacing` | Padding, margin or gap off the 4px grid | Use the Tailwind scale (p-1 = 4px, p-1.5 = 6px, p-2 = 8px, p-3 = 12px …); page and section gaps are p-page / gap-section. |
| `motion-duration` | A duration written by hand | Use var(--motion-instant / exit / fast / base / travel) in CSS, duration-[var(--motion-fast)] in a class, motionDuration('fast') in JS. |
| `motion-easing` | A curve written by hand | Use var(--ease-out-soft / in-out-soft / exit) or var(--spring-smooth / bouncy); in JS, motionEasing('spring-bouncy'). linear is fine for spinners, fades of a scrim and progress. |
| `component-accent-button` | A hand-made filled button | Use <Button variant="primary"> (src/components/ui/Button.tsx); it carries the shape, press feedback and focus ring. |
| `component-switch` | A switch that is not the shared Toggle | Use <Toggle> (src/components/ui/Toggle.tsx). |
| `component-select` | A native <select> instead of the shared Select | Use <Select> (src/components/ui/Select.tsx), or <Segmented> for two to five short options. |
| `component-dialog` | A dialog built by hand instead of the shared shell | Use <Dialog size="sm\|md\|lg"> (src/components/ui/Dialog.tsx), or ConfirmDialog for a yes/no question: it carries the widths, the layer, Escape, the backdrop, focus and the exit. |
| `z-index` | A layer (z-index) written as a number | Use a named layer: z-(--layer-float / sheet / dialog / popover / toast / system) in a class, var(--layer-…) in a style. Order inside one component (z-10 … z-40) is fine. |
| `component-spinner` | A spinner that is not the shared Spinner | Use <Spinner size="sm\|md\|lg"> (src/components/ui/Spinner.tsx): one shape at 12/16/24, shown after 400 ms, still under reduced motion. In a button, pass the button's icon as `fallback`. |
| `component-progressbar` | A progress bar that is not the shared ProgressBar | Use <ProgressBar value={0–1 or null} label=…> (src/components/ui/ProgressBar.tsx): 4px amber capsule, a sweep when the end is unknown. A bar that shows a value (reading position, a share) is not a wait: mark it `design-exempt: a value, not a wait`. |
| `icon-size` | An icon size off the six-step ladder | Use 12 · 14 · 16 · 20 · 24 · 32, following the text beside the icon (ICON_SIZES in src/components/icons.ts). `node scripts/codemods/icon-ladder.mjs` folds strays. A logo is not an icon: mark it `design-exempt: the app's logo`. |
| `arch-portal` | A portal that skips presencePortal | Use presencePortal() from src/components/presence.tsx: it carries the colour-scheme scope (light/dark) and lets the exit animation play. |
| `arch-settings` | Settings read or written around useSettings | Go through src/hooks/useSettings.ts (useSettings, or its exported helpers), so every screen sees the same value and change events. |
| `copy-hardcoded` | Text on screen that is not translated | Put it in src/i18n/en.json and zh.json under one key and render t("…"). |
| `copy-spacing` | Chinese next to Latin letters or digits without a space | Put one space between Chinese and English or numbers: 「2 列」, 「共 {{count}} 本」, 「iCloud 同步」. |
| `copy-terms` | A name the glossary retired | Use the name in docs/design/terms.json (the same thing is called the same everywhere). |
| `copy-settings-path` | A settings path written by hand | Nest the generated path instead, e.g. 「$t(settingsPath.services.models)」 (keys in src/components/settings/settings-paths.ts): it is spelled from the settings window's own labels. |
<!-- /generated -->

Older code that breaks a rule is listed in `scripts/design-baseline.json`, file
by file. The list may only shrink: a file that gains a place fails, and a file
that loses one asks you to run `npm run check:design -- --update` so the lower
count becomes its new ceiling. `npm run check:design -- --list` prints every
place still on the list, which is the to-do for anyone tidying a screen.
