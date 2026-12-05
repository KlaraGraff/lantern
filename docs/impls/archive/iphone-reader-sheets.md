> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# iPhone reader: floating capsules + bottom sheets (package B)

Part of the 2026-11-30 iPhone upgrade (packages A–D). This package owns the
reader page only. Mac layout is unchanged except the assistant's purple → amber.

## What changes

| Area | Before (narrow) | After (narrow) |
| --- | --- | --- |
| Raised chrome | Full-width top bar + bottom bar, opaque, hard borders, pop in/out | Three top capsules (back, chapter, assistant) + one bottom tray (scrubber, readout, five keys), `glass-bar`, fade + 8px slide |
| Silent strips | `bg-bg-surface` + `border-b` | Page colour, no divider (heights unchanged — they are load-bearing for foliate) |
| TOC / search / notes / AI | `absolute inset-0` cover + ⟨ bar + edge swipe | `BottomSheet` with detents; page stays visible above |
| Typography | Full-screen sheet + ⟨ bar | Same `BottomSheet`; scope sub-views keep a small ⟨ row inside |
| Assistant accent | Reader themes quiet/dark/green/custom set `--color-accent` to violet; quote chip uses `mist`/`lavender` | Amber in every reader theme; quote chip and quoted reply use accent tokens |

## BottomSheet

One component for the whole app (`src/components/ui/BottomSheet.tsx`). New,
all opt-in so existing callers (`Select`, `ExplainPopover`,
`TranslationPopover`, `LearningCardController`, `BookDetails`) keep their
shape; every caller gains the slide-in and drag-down-to-dismiss on the grabber.

- `detents` — two heights, half (~55%) and near-full; drag the grabber/title
  between them; drag below half or flick down closes. Height, not transform,
  so the bottom of the content (the AI composer) is never pushed off-screen.
- `initialDetent` — `"half"` default.
- `inline` — render in place instead of portaling to `body`, so reader panels
  keep the reader theme's CSS variables set on the shell.
- `keepMounted` — closed sheets stay mounted but hidden (TOC scroll, search
  results, AI composer draft survive a close, as the old covering panels did).
- `sheetRef` — ReaderSettings needs the dialog node for its Escape layering.
- Enter/exit animation with `--motion-travel` / `--ease-out-soft`;
  `motion-reduce` drops transitions. Keyboard: the scrim is `fixed inset-0`,
  which index.css already clamps to `--app-viewport-height`.
- Card stays opaque (`bg-bg-surface`).

## Reader wiring

- `narrowPanel()` still picks the single open panel; each panel renders into
  one `BottomSheet open={coveringPanel === id}`. `panelShellVisible`,
  `coveringPanelBar`, and the edge-swipe on panels go away.
- AI sheet: no title (AiPanel's own header is the only one). Quote chips move
  to the top of the panel when narrow.
- Haptics: `data-haptic` on capsules (`light`), tray keys (`select`), sheet
  detent change handled by the grabber (`select`).

## Event safety

Hidden chrome is `pointer-events-none` + `inert`; the capsule row and tray are
`pointer-events-none` containers with `pointer-events-auto` children, so taps
in the gaps reach the page. Closed sheets are `hidden`. Verified with the
iOS simulator checks (page turn, tap word → card) plus a new
"open assistant sheet, drag down to close" check.
