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
| `icon-medium-*.svg` | Strokes 40% heavier, for 41–110 px and the in-app logo (`public/app-icon*.png`). |
| `icon-small-*.svg` | Redrawn for 40 px and below: no halo around the light, strokes nearly doubled, the light enlarged. A plain downscale of the full drawing turns to grey mush at 16 px. |
| `android-foreground.svg` | Adaptive-icon foreground, drawing inside the middle 66 of 108 dp. The background layer is the paper colour. |
| `android-monochrome.svg` | Single-colour layer for Android themed icons. |

Shapes per platform: iOS and Android get a full-bleed square that the system masks. The macOS `.icns` and the PNGs Tauri bundles carry the rounded tile themselves, with the margin macOS expects (824 of 1024). The Windows `.ico` is a rounded tile with no margin. Tiles have a faint hairline so the paper ground does not vanish on a white background.

The strokes are outlines, not live strokes: each was generated as a variable-width pen path, so edit them in a vector editor or redraw rather than changing a `stroke-width`.
