import { contrast, mix } from "../../components/reader-settings.ts";

/**
 * WCAG AA for body-size text, with a little room for the glass: a toolbar's
 * tint sits a shade off the paper it floats over.
 */
const READABLE = 4.6;
const ON_ACCENT_INK = "#151311";
const TEXT_TONES = ["--color-text-secondary", "--color-text-muted", "--color-accent-text"] as const;
const GROUNDS = ["--color-bg-page", "--color-bg-surface", "--color-bg-muted", "--color-bg-input", "--color-accent-bg"] as const;

/** `#rrggbb` or `#rrggbbaa`, the latter laid over `paper`. */
function opaque(colour: string, paper: string): string {
  if (colour.length !== 9) return colour;
  return mix(colour.slice(0, 7), paper, (parseInt(colour.slice(7, 9), 16) / 255) * 100);
}

/**
 * Every grey and the accent's text tone, raised until they read on every
 * surface the reader draws them on — the paper, the panels, a field, a
 * selected row. Applied to all themes rather than tuned by hand per theme,
 * because a custom theme is any colour the reader picks: its tones are
 * derived (`${text}A6`), and only a rule can promise they stay readable.
 * Each tone moves toward the primary ink in 5% steps, so it keeps its place
 * in the hierarchy (muted under secondary under primary) and its hue as far
 * as the contrast allows. Placeholders are left alone: a hint, not content.
 */
export function readableTones(vars: Record<string, string>): Record<string, string> {
  const paper = vars["--color-bg-page"];
  const ink = opaque(vars["--color-text-primary"], paper);
  const grounds = GROUNDS.map((name) => opaque(vars[name], paper));
  const out = { ...vars };
  for (const name of TEXT_TONES) {
    const start = opaque(vars[name], paper);
    let tone = start;
    for (let step = 1; step <= 20 && grounds.some((ground) => contrast(tone, ground) < READABLE); step += 1) {
      tone = mix(ink, start, step * 5);
    }
    out[name] = tone;
  }
  // Text on the accent fill: white or the ink, whichever reads on this theme's
  // accent. A custom theme keeps the light sheet's amber on any paper, so the
  // scheme's own choice (ink on a dark paper) would not do.
  if (vars["--color-accent"]) {
    const fill = opaque(vars["--color-accent"], paper);
    out["--color-on-accent"] = contrast("#FFFFFF", fill) >= contrast(ON_ACCENT_INK, fill) ? "#FFFFFF" : ON_ACCENT_INK;
  }
  return out;
}
