> **历史记录，不要据此改代码。** Historical record: do not change code based on this file. The current docs are listed in `docs/README.md`.

# Phone navigation and home (iPhone redesign, package A)

The phone only ever got the 「纸灯」 palette; its skeleton stayed a hamburger, an
edge drawer and a toolbar-style shelf header. This package gives the phone the
same navigation and home as the Mac, laid out for a narrow screen. One code
path: `useIsNarrow` (768px) for layout, `touch:` for input, no platform checks.

Design reference: the redesign proposal page (current vs. target screenshots),
section 1. Other packages run in parallel — B the reader, C settings and
haptics, D the learning and record pages — and this one touches only the files
listed below.

## Foundation (merged first, PR #155)

`src/index.css`, one self-contained block:

- `.glass-bar` — the material for every bar that floats over content (tab bar,
  search button, reader capsules and tray). maple's call: the same glass as
  the system's floating bars on current iOS, as see-through as the system
  makes them. Low-alpha paper tint, backdrop blur + saturation, a top
  highlight hairline, a faint outer rim, a soft warm shadow; light and dark.
  Opaque paper under `prefers-reduced-transparency` or without
  `backdrop-filter`. No refraction tricks: the web cannot bend light, and the
  PR says so.
- `--tabbar-clearance` — 0 by default; the tab bar writes its footprint onto the
  root element while it is mounted, and scrolling pages pad their foot with it.

The numbers follow published web recreations of the system's default
("regular") glass — blur 12–16px with saturate(180%), a white wash of about
8–15% — set a little thicker (18% light, 22% dark) so the bar's labels hold up
over dark covers and text, which the system handles by flipping its tint with
the content. maple chose this over a simulator side-by-side (2026-11-30).

## Main change

1. **Tab bar** (`components/TabBar.tsx`, narrow only). The rail's five
   workspaces from one shared list (`components/workspaces.ts`, read by
   `NavRail` too), the 学习 due dot included. A separate round search button
   opens the command palette. Both on `.glass-bar`, above the home indicator,
   `data-haptic="select"`.
2. **No drawer.** `Sidebar.tsx`, `useDrawerGesture.ts` and their tests go; so
   do the drawer state in `Home.tsx`, the `menuButton` prop of the four record
   pages (and `pages/ReadingStats.tsx`), and the i18n keys only they used.
3. **Home = dashboard + shelf at every width.** `HomeDashboard` renders on the
   phone too, with responsive classes: date over a larger greeting; a round
   「+」 and the avatar (→ settings) instead of the search field and labelled
   import; the 接着读 card's chapter-words aside hidden; the three 今日 tiles
   stood on end to fit one row.
4. **Shelf header.** `ShelfChips` on the phone too, on a full-bleed row of
   its own that swipes sideways (the chips lose `touch-none`; a touch never
   starts the chip drag). Long-press a collection for rename / delete / 左移 /
   右移.
5. **Layout button.** The four-way 2/3/4 列/列表 control becomes one button
   cycling 3 columns → 2 → list (3 is the default; a stored `grid4` reads as
   3). The sort select stays, compact. The inline search field is desktop-only;
   the phone's search button finds books.
6. **Covers.** The paper cover (spine, serif title, progress line) at every
   column count. The grip no longer sits on every cover under touch (it covered
   已读完); the book menu's 整理顺序 (touch only) turns on arranging mode, which
   shows the grips until 完成.
7. **Clearance.** Every page under the tab bar pads its scroll foot with
   `max(safe-bottom, --tabbar-clearance)`. Settings, the reader and review are
   other routes or modals and have no tab bar.
8. **Sync progress** was in the drawer; it is a toast now on every width (top
   centre on a phone, where the toast stack is off).
9. **Command palette** on a phone: height follows the visible viewport so the
   keyboard cannot cover the list; the keyboard hints are hidden under touch.

## Checks

- L1: `tsc`, lint, unit tests, `smoke:ci`; Playwright 393×812 (`?platform=ios`)
  before/after of the five tabs, light and dark; 1280×800 desktop unchanged
  except the shared code paths.
- Simulator: `e2e-ios-sim.yml`'s checks plus new ones in the driver — the tab
  bar has five workspaces on glass, the shelf's last row scrolls clear of it,
  the 学习 tab switches the page.

## Figma prompt

A phone library screen in the 「纸灯」 palette. Top: date in small muted type
over a large serif greeting; at the right a round amber 「+」 and a round ink
avatar. A 接着读 card (cover, title, author, progress, two buttons), then three
small 今日 tiles in a row. A 书架 heading with a compact sort menu and a layout
button; below it a swipeable row of filter chips. A three-column grid of paper
covers with spines and serif titles. Floating over the bottom: a pill-shaped
glass tab bar with five icon+label tabs (the current one tinted amber on a
soft pill) and a separate round glass search button. Show it over light and
dark content, and the arranging state (grips on covers, a 完成 button).
