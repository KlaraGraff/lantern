# Colour-scheme scopes

## The bug this answers

The reader's chapter palette (⌘K) in a dark app under the default eye-care green
reading theme drew the green theme's dark ink on the dark app's glass: typed
text measured 1.04:1. The light app under the night reading theme was the same
bug in reverse.

The cause was structural. The reader's shell re-declared 14 colour variables
(paper, ink, borders, accent) after the book's theme, but about 40 other
variables that also change between the light and the dark sheet — the menu and
palette glass (`--menu-tint`), shadows, field rings, status colours, the
vocabulary band and mastery colours, the overlay, and the dark sheet's lighter
emphasis weights — were set only on the root's `.dark`. Inside the reader, half
the sheet followed the book and half followed the app. `dark:` utilities had
the same split, and `--glass-solid: var(--color-bg-surface)` was resolved once
at the root, so the reader's reduced-transparency glass was the app's paper.
`OptionMenu` carried the reader's colours across its portal by copying the 14
variables by hand, which reproduced the split in every dropdown.

## The rule

A colour scheme is a scope, not a root class.

- `src/index.css` declares the light sheet at `:root` (with `@theme`) and the
  dark sheet at `.dark, .scheme-dark`. `.scheme-light` re-declares, at its
  light value, every variable the dark scope sets. `color-scheme` follows the
  scope, so native controls, carets and scrollbars do too.
- Any subtree can choose its sheet with `scheme-light` / `scheme-dark`. The
  reader's shell does, from the lightness of its paper
  (`readerColorScheme()` in `src/pages/reader/reader-theme.ts`).
- `dark:` resolves to the scope it sits in (`@custom-variant dark` in
  index.css). Scopes do not nest opposite ways: a `scheme-dark` inside a
  `scheme-light` would get dark variables but light `dark:` utilities. Nothing
  does that today; a change that needs it rewrites the variant first.
  Component CSS that differs in the dark sheet uses `@variant dark { … }`
  rather than a `.dark …` descendant selector.
- A value computed from another variable (`--glass-solid`) is re-declared in
  both scopes; a `var()` in `:root` is resolved at the root.
- A layer portaled to `<body>` from inside a scope takes the scope with it:
  `schemeScopeOf(anchor)` (`src/components/color-scheme-scope.ts`) returns the
  scope's class and the trigger's colours, together. `OptionMenu` does.
  `BottomSheet` (a phone's picker and panels) is the exception: it portals to
  `<body>` with the app's whole sheet, which is consistent and readable, and
  the reader's own sheets render `inline` inside the shell instead.
- The chapter documents (foliate iframes) declare the shell's `color-scheme`
  too (`getReaderCSS`): an iframe whose element and document disagree is
  painted with an opaque canvas, which would hide a background picture.

## Reading themes keep their small text readable

The contrast check below found that the reading themes' secondary and muted
greys, and the accent's text tone, sat between 3:1 and 4.5:1 on some of the
surfaces the reader draws them on (a selected row, a field, the glass).
`readableTones()` in `reader-theme.ts` raises each of those tones toward the
primary ink in 5% steps until it clears 4.6:1 on every reader surface. It is a
rule rather than hand-tuned values because a custom theme is any colour the
reader picks. Placeholders are left as they are.

## The app's own tones

The same check, run over the rest of the app (every workspace, the command
palette, every settings pane, book details, flashcards), found the same
pattern in both sheets, about 145 runs of text under AA. One rule per cause:

- **Muted grey** was 4.2–4.5:1 on the darker paper steps. Light `#7a7064` →
  `#6c6358`, dark `#9a8f80` → `#a79d8e`: the nearest tones that clear 4.6:1
  on page, surface, muted, input and the accent tint.
- **Text on a fill** was hard-coded white, which is 2.6:1 on the dark sheet's
  brighter amber. `--color-on-accent` and `--color-on-danger` (white on the
  light sheet, the ink on the dark) replace `text-white` on accent and danger
  fills; `bg-red-500` buttons became `bg-danger`.
- **The accent fill used as text** (`text-accent`, 4.0:1 on its own tint) is
  `text-accent-text` everywhere.
- **The placeholder tone used for content** (3.0:1) is `text-text-muted`;
  `text-text-placeholder` is for `placeholder:` only.
- **Dimming by opacity**: a faded count on a chosen chip, and an unavailable
  book dimmed whole. The count takes the chip's tone; the book dims its cover,
  not its title. A switched-off menu entry or card module stays dimmed as an
  inactive control and carries `data-contrast-exempt`.

## Emphasis in the dark sheet

The dark sheet does not shrink type. It lightens emphasis one step
(`--font-weight-medium` 450, `semibold` 500, `bold` 600; light sheet 500 / 600
/ 700), because light strokes on a dark ground read heavier. These variables
are part of the scheme, so a light page in a dark app keeps its full weights
and the night paper in a light app gets the lighter ones. The three
hand-written `font-weight` values in index.css now read the variables.

## Checks

- `scripts/check-color-scheme.mjs` (in `npm run lint`): every variable a dark
  scope sets has a light value and appears in `.scheme-light` at that value;
  no `.dark` block without `.scheme-dark`, and no `.dark …` selector in any
  stylesheet under `src/`; derived variables are re-declared in both scopes;
  every text tone clears 4.5:1 on every paper step and on-fill token on its
  fill, in both sheets; no `text-accent`, content `text-text-placeholder`, or
  `text-white` on an accent or danger fill in `src/`. `--print` writes the
  `.scheme-light` body it expects.
- `?smoke=contrast&surface=app` measures the app pages listed above, light
  and dark.
- `?smoke=contrast` (`harness/contrast.ts`, run by `npm run smoke:ci` once per
  built-in reading theme): opens the reader, and in the light and then the
  dark app opens the chapter palette and every panel on the reader toolbar,
  measuring each visible run of text against its composited background. Below
  WCAG AA (4.5:1, 3:1 for large text) fails with kind `low-contrast`. Disabled
  controls, placeholders and `[data-contrast-exempt]` are not measured.
