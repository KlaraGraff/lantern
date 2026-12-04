# App icon sources

The Lantern icon is a cat seen from behind, sitting beside a small amber light: one broad-nib pen stroke for the body, one for the tail, a flat paper ground. These SVGs are the source for every icon file in the repo. After changing one, rebuild them all:

```sh
NODE_PATH="$(npm root -g)" node scripts/build-app-icons.mjs
```

| Source | Used for |
| --- | --- |
| `icon-light.svg` | The full drawing on paper `#F5F1E8`. Sizes above 110 px, the iOS light icon, the README. |
| `icon-dark.svg` | The same on warm black `#1D1A17`. The iOS dark icon. |
| `icon-tinted.svg` | Greyscale master for the iOS tinted appearance; the system adds the colour. |
| `icon-medium-*.svg` | Strokes 40% heavier, for 41–110 px. |
| `icon-small-*.svg` | Redrawn for 40 px and below, and for the in-app logo (`public/app-icon*.png`, shown at about 28 px): no halo around the light, strokes nearly doubled, the light enlarged. A plain downscale of the full drawing turns to grey mush at 16 px. |
| `android-foreground.svg` | Adaptive-icon foreground, drawing inside the middle 66 of 108 dp. The background layer is the paper colour. |
| `android-monochrome.svg` | Single-colour layer for Android themed icons. |

Shapes per platform: iOS and Android get a full-bleed square that the system masks. The macOS `.icns` and the PNGs Tauri bundles carry the rounded tile themselves, with the margin macOS expects (824 of 1024). The Windows `.ico` is a rounded tile with no margin. Tiles have a faint hairline so the paper ground does not vanish on a white background.

The strokes are outlines, not live strokes: each was generated as a variable-width pen path, so edit them in a vector editor or redraw rather than changing a `stroke-width`.

## Icon Composer document

`src-tauri/icons/AppIcon.icon` is the same drawing as an Apple Icon Composer document (the layered format macOS, iOS and iPadOS 26 prefer): paper or warm-black fill, and three layers (cat, light, halo) with a light, a dark and a white-on-dark set. The white set is for the tinted and clear appearances, where the system keeps only each layer's lightness and an ink-dark cat would vanish. The cat and the light are glass with a neutral shadow; the halo stays flat and nothing is translucent. maple picked this from six combinations rendered side by side with `ictool` (flat, glass on the light only, glass on both, glass and shadow, glass with shadow and translucency, shadow only).

`icon-composer.yml` renders it with `ictool` in all six appearances and compiles it with `actool`.

The Mac app ships it compiled: `src-tauri/icons/Assets.car`, listed in `tauri.macos.conf.json`. macOS 26 draws the icon from that catalog (glass and shadow included). `icon.icns` stays in the bundle beside it for systems that do not use the catalog. The catalog is committed rather than built on the fly because listing the `.icon` itself makes `tauri build` fail on macOS 26: `actool` throws inside the bundler, though the same command line succeeds when run by hand. The bundler copies a `.car` as it is.

After changing the document, recompile: run the "Icon Composer render" workflow by hand with `print_car`, take the catalog from its log (or its artifact), replace `src-tauri/icons/Assets.car`, and run `node scripts/check-app-icons.mjs --record-car`. `check-app-icons.mjs` fails if the document changes without that; the workflow fails if the committed catalog is not what the document compiles to, and asks macOS 26 and macOS 15 to draw the icon of a bundle carrying both files (26 must be using the catalog; on 15 it must still be our icon). The iPhone app takes the document itself: it is a resource of the Xcode target (`src-tauri/gen/apple/project.yml` and the committed `.xcodeproj`), named `AppIcon` like the PNG set, and Xcode 26 compiles it in place of that set. The iOS Simulator check fails if the built app has no layered icon.
