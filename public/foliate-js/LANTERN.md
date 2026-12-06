# Lantern vendored Foliate.js

This directory is a vendored copy of Foliate.js used by Lantern's reader. It was
converted from the `KlaraGraff/foliate-js` commit
`112eb278e4fc04f48f494dd71b213b2536bf4062` on 2026-07-17 so a Lantern checkout
does not require a Git submodule.

The original project remains MIT-licensed; see `LICENSE`. This copy includes
Lantern's iframe-load reliability fixes formerly maintained on
`lantern/iframe-load-timeout`. Make future reader-engine updates directly in
this directory and commit them with the Lantern change that requires them.

## Reader compatibility assets

Lantern supports the Safari 15 WKWebView shipped with macOS 12. Keep these
local compatibility paths when updating Foliate or its dependencies:

- `rollup/zip.js` uses zip.js's `zip-core-native.js`. It prefers platform
  Compression Streams and falls back to zip.js's pure-JavaScript streaming
  DEFLATE codec when `deflate-raw` is unavailable.
- `epub.js` uses local `groupByObject` and `groupByMap` helpers instead of the
  Safari 17.4 `Object.groupBy` and `Map.groupBy` APIs.
- PDF.js modern and legacy main/worker files must come from the same locked
  `pdfjs-dist` version. `pdf-compat.js` capability-selects a matched pair before
  importing either build; never add a static import of the modern module.
- PDF.js 5.5.207's official legacy files still contain a class static block and
  expect `structuredClone`. The Rollup copy step lowers the static block, and
  `pdf-compat.js` installs a legacy-only synchronous clone fallback before
  import. Revalidate both requirements when updating PDF.js.
- Do not ship legacy PDF.js source maps or duplicate CMaps, standard fonts, or
  CSS under the legacy directory.

Regenerate vendored assets after changing the nested dependency lockfile or
Rollup inputs:

```bash
npm --prefix public/foliate-js ci
npm --prefix public/foliate-js run build
```

The root `npm run build` then transpiles copied Reader `.js` files for Safari
15 and runs `scripts/check-reader-compat.mjs`. Commit source and generated
vendor changes together, and keep the compatibility tests green.

## Live Ranges

Every `Range` a document still holds is updated by the browser on each DOM
change until the Range is garbage-collected, so code that runs on every page
turn or repaint must not leave Ranges behind. `paginator.js`'s
`getVisibleRange` measures with two scratch Ranges and returns a new one;
keep it that way when updating Foliate. Lantern's own word marks follow the
same rule (`src/components/reader-interaction.ts`), and the reader's
performance probe counts Ranges per lookup and per page turn.

## Overlay after Lantern's word layers

Word marks and glosses wrap words in elements of the section document. Two
things in the overlay go stale when they do, and `Overlayer#repair` (called by
the reader once per paint, after its last write, only when a layer wrote) puts
both right:

- A live Range whose boundary sat in a text node that a wrapper moved collapses
  onto the wrapper's edge, and its annotation draws nothing. `view.js` hands
  `Overlayer#add` a `reanchor` callback (the annotation's CFI resolved again);
  `repair` re-resolves exactly the ranges whose text no longer matches what
  they held when added.
- A gloss that came or went changes line heights, so every annotation below it
  moved. `repair` therefore ends with `redraw`.

`redraw` measures every range before it draws any of them: measuring between
two SVG appends made each measurement lay the page out again, one layout per
annotation.

## Relocation after a relayout

A relayout of the open section (a font, a gloss) makes the paginator scroll
back to its anchor, which used to emit `relocate` every time. When that leaves
the same text on the same page of the same section, `#afterScroll` now emits
nothing: no reading position is saved again and the reading-behaviour screen is
not closed and reopened. A relayout that does move the reader still relocates.

## Scrolled flow across sections

Upstream's scrolled flow shows one section at a time and stops at its end: the
wheel and a finger did nothing there. `paginator.js` now joins sections end to
end. A sustained push past either end of a section (wheel 320px, touch 96px;
three times that with `chapter-join="pause"` on the renderer) calls `next()` or
`prev()`, which open the adjacent section at its top or its end. The counting
is the DOM-free `EdgePull` class, tested in `tests/paginator-edge-pull.test.ts`:
a pause of 400ms or a turn back starts it over, so a fling that merely lands on
the end does not jump on.

`#justAnchored` is a timestamp, not a flag. As a flag it waited for "the next
scroll event" to clear it; when navigation landed where the container already
was, no such event came and the reader's own first scroll was swallowed, so its
position never reached `relocate`. Now only scroll events within 600ms of the
anchoring scroll are skipped.

The scrolled container masks a 20px fade at its top and bottom edges
(`--lantern-scroll-edge-fade`) so lines are not cut mid-glyph.

## Locations that no longer fit the book

A location made against another copy of the book (a re-conversion, another
device's file) can name a section that is still there but nodes inside it that
are not; resolving its anchor throws (`Range.setStart` on a missing node).
Upstream let that escape `#display` with the section already on screen and no
`relocate`, so a saved position opened to an error page on every try.
`anchorTarget` in `paginator.js` opens such a section at its start and fires
`stale-anchor` (`{ index, error }`) on the renderer; the reader logs it, and
the relocation that follows saves over the old position. A location whose
section is not in the file at all never reaches the renderer (its `goTo` would
do nothing and leave the page blank): the reader drops it before `init`
(`src/pages/reader/restorable-location.ts`). Both are tested in `tests/`.

## KF8 resources keep their MIME type

`mobi.js` made every KF8 resource Blob with `{ newType }`, which is not a Blob
option, so the Blob had no type. A browser sniffs a JPEG without one, but never
an SVG: an AZW3 read without conversion showed its title page and the
Standard Ebooks imprint logo (both SVG) as broken images. The Blob now gets
`{ type: newType }`, so CSS and fonts carry their declared types too. `KF8` is
exported only so `tests/foliate-kf8-resource-type.test.ts` can reach
`loadResourceBlob`.
