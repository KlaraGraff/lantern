#!/usr/bin/env node
/**
 * New code keeps to the design spec: tokens, shared components, the app's skeleton.
 *
 * The spec is docs/design/ui.md, docs/design/motion.md and docs/design/copy.md.
 * Each rule below is one sentence of it that a machine can hold: no colour,
 * radius, shadow, spacing, duration or curve written by hand; no second copy of
 * a shared component; no path around the settings hook or the portal helper;
 * no hard-coded or off-glossary text.
 *
 * Code written before the spec breaks some of these. Those places are counted
 * per file in scripts/design-baseline.json. A file may have fewer than its
 * count — then lower the count (`--update`) so it cannot creep back — and never
 * more. A file not on the list may have none.
 *
 * A line with a real reason carries `design-exempt: <why>` on it or on the line
 * above. "It was quicker" is not a reason; a value the spec lacks is a new style
 * and goes to maple with before/after screenshots first (docs/design/ui.md).
 *
 *   node scripts/check-design.mjs            check (part of `npm run lint`)
 *   node scripts/check-design.mjs --update   lower the baseline to what is left
 *   node scripts/check-design.mjs --list     every remaining place, by rule
 */
import { createRequire } from "node:module";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(ROOT, "scripts", "design-baseline.json");
const EXEMPT = /design-exempt:\s*\S/;

// ── what counts ────────────────────────────────────────────────────────────

const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const V = "(?:[a-z0-9-]+:)*"; // Tailwind variant prefixes: `hover:`, `dark:`, `max-md:`

/**
 * Files whose job is colour data, not interface colour: the reading themes,
 * the palettes a reader picks marks from. Their hex values are the product.
 */
const COLOUR_DATA = new Set([
  "src/pages/reader/reader-theme.ts",
  "src/components/mark-palette.ts",
  "src/components/marker-style.ts",
  "src/components/reader-settings.ts",
  "src/components/ui/ColorSwatches.tsx",
  "src/components/ui/ColorControl.tsx",
]);

/**
 * The surfaces that are not dialogs but share a dialog's backdrop or paper:
 * the shell itself, the settings window, the phone's bottom sheet, the
 * first-run card and the book's open card (the command palettes are matched
 * by folder in the rule).
 */
const DIALOG_SHELLS = new Set([
  "src/components/ui/Dialog.tsx",
  "src/components/SettingsModal.tsx",
  "src/components/ui/BottomSheet.tsx",
  "src/components/onboarding/OnboardingCard.tsx",
  "src/components/BookOpenCard.tsx",
]);

/** `prop: value;` pairs in a stylesheet, comments masked, with their offset. */
function* cssDeclarations(text) {
  for (const m of text.matchAll(/([-\w]+)\s*:\s*([^;{}]+);/g)) yield { prop: m[1], value: m[2], index: m.index };
}

/** The six icon sizes; src/components/icons.ts exports the same list as ICON_SIZES. */
const ICON_LADDER = [12, 14, 16, 20, 24, 32];

const TIME = /(?<![\w.-])(\d+(?:\.\d+)?)(ms|s)\b/g;
/** A time a stylesheet may write: zero, and the near-zero reduced-motion overrides. */
const negligible = (n, unit) => (unit === "s" ? Number(n) * 1000 : Number(n)) < 2;

/**
 * The rules. `where` picks files; `scan` returns hits as { index, text }. Each
 * rule names the spec section it holds and says, in one line, what to do.
 */
export const RULES = [
  {
    id: "color-palette",
    title: "Tailwind's own colours instead of the 纸灯 tokens",
    spec: "docs/design/ui.md#colour",
    fix: "Use a token: bg-bg-page/surface/muted/input, text-text-primary/body/secondary/muted, border-border, bg-overlay, text-on-accent, the danger/success/warning tokens.",
    where: (f) => /\.tsx?$/.test(f),
    pattern: new RegExp(`(?<![\\w-])${V}(?:bg|text|border|ring|fill|stroke|from|to|via|outline|divide|decoration|accent|caret|placeholder|shadow)-(?:(?:${PALETTE})-\\d{2,3}|white|black)(?:\\/\\d+)?(?![\\w-])`, "g"),
  },
  {
    id: "color-literal",
    title: "A colour written by hand",
    spec: "docs/design/ui.md#colour",
    fix: "Use a colour token, or add one to @theme (with its dark value in `.dark, .scheme-dark` and `.scheme-light`) after maple approves it.",
    where: (f) => (/\.tsx?$/.test(f) && !COLOUR_DATA.has(f)) || f.endsWith(".css"),
    scan(text, file) {
      if (file.endsWith(".css")) {
        const hits = [];
        for (const d of cssDeclarations(text)) {
          if (d.prop.startsWith("--")) continue; // a token's own definition
          if (/^(?:-webkit-)?mask(?:-image)?$/.test(d.prop)) continue; // a mask reads only opacity: #000 there means "shown", not black
          for (const m of d.value.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/g)) hits.push({ index: d.index, text: `${d.prop}: ${m[0]}` });
        }
        return hits;
      }
      return [
        ...text.matchAll(/(?:bg|text|border|ring|fill|stroke|from|to|via|outline|shadow|decoration|caret)-\[(?:#|rgba?\(|hsla?\(|oklch\(|color-mix\()[^\]]*\]/g),
        ...text.matchAll(/(["'`])#[0-9a-fA-F]{3,8}\1|\b(?:rgba?|hsla?)\(\s*\d/g),
      ].map((m) => ({ index: m.index, text: m[0] }));
    },
  },
  {
    id: "radius",
    title: "A radius off the ladder (item 8 · field 10 · menu 14 · card 16 · panel 20 · dialog 24)",
    spec: "docs/design/ui.md#radius",
    fix: "Use rounded-item / -field / -menu / -card / -panel / -dialog / -full (or rounded-sm for a 4px mark). Tailwind's rounded-md/lg/xl and pixel values are the old way.",
    where: (f) => /\.tsx?$/.test(f) || f.endsWith(".css"),
    scan(text, file) {
      if (file.endsWith(".css")) {
        return [...cssDeclarations(text)]
          .filter((d) => /^border(?:-[a-z]+)*-radius$/.test(d.prop) && /\d+(?:\.\d+)?px/.test(d.value) && !d.value.includes("var("))
          .map((d) => ({ index: d.index, text: `${d.prop}: ${d.value.trim()}` }));
      }
      return [
        ...text.matchAll(/(?<![\w-])rounded(?:-[trblse]{1,2})?-\[(?!var\(--radius-)[^\]]+\]/g),
        ...text.matchAll(new RegExp(`(?<![\\w-])${V}rounded(?:-[trblse]{1,2})?(?:-(?:md|lg|xl|2xl|3xl))?(?![\\w-])`, "g")),
      ].map((m) => ({ index: m.index, text: m[0] }));
    },
  },
  {
    id: "shadow",
    title: "A shadow that is not one of the three",
    spec: "docs/design/ui.md#shadow",
    fix: "Use shadow-card, shadow-popover or shadow-context, or the surface classes (.surface-menu, .surface-dialog, .surface-panel) that carry their own; a control floating alone over content borrows the toolbar's, shadow-[var(--toolbar-shadow)].",
    where: (f) => /\.tsx?$/.test(f),
    pattern: new RegExp(`(?<![\\w-])${V}shadow(?:-(?:sm|md|lg|xl|2xl|inner)|-\\[(?!var\\(--toolbar-shadow\\)\\])[^\\]]+\\])?(?![\\w-])`, "g"),
  },
  {
    id: "spacing",
    title: "Padding, margin or gap off the 4px grid",
    spec: "docs/design/ui.md#spacing",
    fix: "Use the Tailwind scale (p-1 = 4px, p-1.5 = 6px, p-2 = 8px, p-3 = 12px …); page and section gaps are p-page / gap-section.",
    where: (f) => /\.tsx?$/.test(f),
    pattern: new RegExp(`(?<![\\w-])${V}-?(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|ms|me|gap|gap-x|gap-y|space-x|space-y)-\\[-?\\d+(?:\\.\\d+)?(?:px|rem|em)\\]`, "g"),
  },
  {
    id: "motion-duration",
    title: "A duration written by hand",
    spec: "docs/design/motion.md#durations",
    fix: "Use var(--motion-instant / exit / fast / base / travel) in CSS, duration-[var(--motion-fast)] in a class, motionDuration('fast') in JS.",
    where: (f) => /\.tsx?$/.test(f) || f.endsWith(".css"),
    scan(text, file) {
      if (file.endsWith(".css")) {
        const hits = [];
        for (const d of cssDeclarations(text)) {
          if (d.prop.startsWith("--") || !/^(?:transition|animation)(?:-duration|-delay)?$/.test(d.prop)) continue;
          for (const t of d.value.matchAll(TIME)) if (!negligible(t[1], t[2])) hits.push({ index: d.index, text: `${d.prop}: ${t[0]}` });
        }
        return hits;
      }
      return [
        ...text.matchAll(new RegExp(`(?<![\\w-])${V}(?:duration|delay)-(?:\\d+|\\[\\d+(?:\\.\\d+)?m?s\\])(?![\\w-])`, "g")),
        ...text.matchAll(/\b(?:duration|delay)\s*:\s*\d+(?!\s*\*)/g),
        ...text.matchAll(/\b(?:transition|animation)(?:Duration)?\s*:\s*["'`][^"'`]*\b\d+(?:\.\d+)?m?s\b/g),
      ].map((m) => ({ index: m.index, text: m[0] }));
    },
  },
  {
    id: "motion-easing",
    title: "A curve written by hand",
    spec: "docs/design/motion.md#curves",
    fix: "Use var(--ease-out-soft / in-out-soft / exit) or var(--spring-smooth / bouncy); in JS, motionEasing('spring-bouncy'). linear is fine for spinners, fades of a scrim and progress.",
    where: (f) => /\.tsx?$/.test(f) || f.endsWith(".css"),
    scan(text, file) {
      if (file.endsWith(".css")) {
        const hits = [];
        for (const d of cssDeclarations(text)) {
          if (d.prop.startsWith("--") || !/^(?:transition|animation)(?:-timing-function)?$/.test(d.prop)) continue;
          for (const m of d.value.matchAll(/cubic-bezier\(|\bease(?:-in|-out|-in-out)?\b(?!-)/g)) hits.push({ index: d.index, text: `${d.prop}: ${m[0]}` });
        }
        return hits;
      }
      return [
        ...text.matchAll(new RegExp(`(?<![\\w-])${V}ease-(?:in|out|in-out|\\[(?!var\\()[^\\]]+\\])(?![\\w-])`, "g")),
        ...text.matchAll(/\beasing\s*:\s*["'`](?:ease|cubic-bezier)/g),
      ].map((m) => ({ index: m.index, text: m[0] }));
    },
  },
  {
    id: "component-accent-button",
    title: "A hand-made filled button",
    spec: "docs/design/ui.md#shared-components",
    fix: "Use <Button variant=\"primary\"> (src/components/ui/Button.tsx); it carries the shape, press feedback and focus ring.",
    where: (f) => /\.tsx$/.test(f) && !f.startsWith("src/components/ui/"),
    pattern: /(?<![\w-])bg-accent(?![\w-])[^"`\n]*\btext-on-accent\b|\btext-on-accent\b[^"`\n]*(?<![\w-])bg-accent(?![\w-])/g,
  },
  {
    id: "component-switch",
    title: "A switch that is not the shared Toggle",
    spec: "docs/design/ui.md#shared-components",
    fix: "Use <Toggle> (src/components/ui/Toggle.tsx).",
    where: (f) => /\.tsx$/.test(f) && f !== "src/components/ui/Toggle.tsx",
    pattern: /role=["']switch["']/g,
  },
  {
    id: "component-select",
    title: "A native <select> instead of the shared Select",
    spec: "docs/design/ui.md#shared-components",
    fix: "Use <Select> (src/components/ui/Select.tsx), or <Segmented> for two to five short options.",
    where: (f) => /\.tsx$/.test(f) && !f.startsWith("src/components/ui/"),
    pattern: /<select\b/g,
  },
  {
    id: "component-dialog",
    title: "A dialog built by hand instead of the shared shell",
    spec: "docs/design/ui.md#dialogs",
    fix: "Use <Dialog size=\"sm|md|lg\"> (src/components/ui/Dialog.tsx), or ConfirmDialog for a yes/no question: it carries the widths, the layer, Escape, the backdrop, focus and the exit.",
    where: (f) => /\.tsx$/.test(f) && !DIALOG_SHELLS.has(f) && !f.startsWith("src/components/command-palette/"),
    pattern: /fixed inset-0[^"'`\n]*bg-overlay|bg-overlay[^"'`\n]*fixed inset-0|(?<![\w-])surface-dialog(?![\w-])/g,
  },
  {
    id: "z-index",
    title: "A layer (z-index) written as a number",
    spec: "docs/design/ui.md#layers",
    fix: "Use a named layer: z-(--layer-float / sheet / dialog / popover / toast / system) in a class, var(--layer-…) in a style. Order inside one component (z-10 … z-40) is fine.",
    where: (f) => /\.tsx?$/.test(f) || f.endsWith(".css"),
    scan(text, file) {
      if (file.endsWith(".css")) {
        return [...cssDeclarations(text)]
          .filter((d) => d.prop === "z-index" && /^\s*\d+\s*$/.test(d.value) && Number(d.value) >= 50)
          .map((d) => ({ index: d.index, text: `z-index: ${d.value.trim()}` }));
      }
      return [
        ...text.matchAll(new RegExp(`(?<![\\w-])${V}-?z-\\[\\d+\\]`, "g")),
        ...[...text.matchAll(/\b(?:zIndex|z-index)\s*[:=]\s*["'`]?(\d+)/g)].filter((m) => Number(m[1]) >= 50),
      ].map((m) => ({ index: m.index, text: m[0] }));
    },
  },
  {
    id: "component-spinner",
    title: "A spinner that is not the shared Spinner",
    spec: "docs/design/ui.md#same-kind-same-look",
    fix: "Use <Spinner size=\"sm|md|lg\"> (src/components/ui/Spinner.tsx): one shape at 12/16/24, shown after 400 ms, still under reduced motion. In a button, pass the button's icon as `fallback`.",
    where: (f) => /\.tsx?$/.test(f) && f !== "src/components/ui/Spinner.tsx" && f !== "src/components/ui/wait-delay.ts",
    pattern: /(?<![\w-])(?:[a-z0-9-]+:)*animate-spin(?![\w-])/g,
  },
  {
    id: "component-progressbar",
    title: "A progress bar that is not the shared ProgressBar",
    spec: "docs/design/ui.md#same-kind-same-look",
    fix: "Use <ProgressBar value={0–1 or null} label=…> (src/components/ui/ProgressBar.tsx): 4px amber capsule, a sweep when the end is unknown. A bar that shows a value (reading position, a share) is not a wait: mark it `design-exempt: a value, not a wait`.",
    where: (f) => /\.tsx$/.test(f) && f !== "src/components/ui/ProgressBar.tsx",
    pattern: /role=["'{]+progressbar["'}]+|(?<![\w-])difficulty-scan(?![\w-])/g,
  },
  {
    id: "icon-size",
    title: "An icon size off the six-step ladder",
    spec: "docs/design/ui.md#icon-sizes",
    fix: "Use 12 · 14 · 16 · 20 · 24 · 32, following the text beside the icon (ICON_SIZES in src/components/icons.ts). `node scripts/codemods/icon-ladder.mjs` folds strays. A logo is not an icon: mark it `design-exempt: the app's logo`.",
    where: (f) => /\.tsx?$/.test(f) && f !== "src/components/icons.ts",
    scan(text) {
      const hits = [];
      const off = (expr) => [...expr.matchAll(/(?<![\w.])(\d+)(?![\w.])/g)].some((n) => !ICON_LADDER.includes(Number(n[1])));
      for (const m of text.matchAll(/<[A-Z][\w.]*\b[^<>]*?\bsize=\{([^{}]*)\}/gs)) {
        if (off(m[1])) hits.push({ index: m.index + m[0].lastIndexOf("size="), text: `size={${m[1].trim()}}` });
      }
      for (const m of text.matchAll(/\{\s*size:\s*(\d+)\s*[,}]/g)) {
        if (off(m[1])) hits.push({ index: m.index, text: `size: ${m[1]}` });
      }
      return hits;
    },
  },
  {
    id: "arch-portal",
    title: "A portal that skips presencePortal",
    spec: "docs/design/ui.md#skeleton",
    fix: "Use presencePortal() from src/components/presence.tsx: it carries the colour-scheme scope (light/dark) and lets the exit animation play.",
    where: (f) => /\.tsx?$/.test(f) && f !== "src/components/presence.tsx",
    pattern: /\bcreatePortal\(/g,
  },
  {
    id: "arch-settings",
    title: "Settings read or written around useSettings",
    spec: "docs/design/ui.md#skeleton",
    fix: "Go through src/hooks/useSettings.ts (useSettings, or its exported helpers), so every screen sees the same value and change events.",
    where: (f) => /\.tsx?$/.test(f) && f !== "src/hooks/useSettings.ts",
    pattern: /\binvoke(?:<[^>]*>)?\(\s*["'](?:get_setting|set_setting|set_settings_bulk|get_all_settings|get_book_settings|set_book_settings_bulk|delete_book_settings)["']/g,
  },
  {
    id: "copy-hardcoded",
    title: "Text on screen that is not translated",
    spec: "docs/design/copy.md#where-text-lives",
    fix: "Put it in src/i18n/en.json and zh.json under one key and render t(\"…\").",
    where: (f) => f.endsWith(".tsx"),
    scan: (text) => hardcodedText(text),
  },
  {
    id: "copy-spacing",
    title: "Chinese next to Latin letters or digits without a space",
    spec: "docs/design/copy.md#spacing",
    fix: "Put one space between Chinese and English or numbers: 「2 列」, 「共 {{count}} 本」, 「iCloud 同步」.",
    where: (f) => f === "src/i18n/zh.json",
    scan: (text) => cjkSpacing(text),
  },
  {
    id: "copy-terms",
    title: "A name the glossary retired",
    spec: "docs/design/copy.md#glossary",
    fix: "Use the name in docs/design/terms.json (the same thing is called the same everywhere).",
    where: (f) => f === "src/i18n/zh.json" || f === "src/i18n/en.json",
    scan: (text, file) => retiredTerms(text, file),
  },
  {
    id: "copy-settings-path",
    title: "A settings path written by hand",
    spec: "docs/design/copy.md#settings-paths",
    fix: "Nest the generated path instead, e.g. 「$t(settingsPath.services.models)」 (keys in src/components/settings/settings-paths.ts): it is spelled from the settings window's own labels.",
    where: (f) => f === "src/i18n/zh.json" || f === "src/i18n/en.json",
    scan: (text, file) => handWrittenSettingsPaths(text, file),
  },
];

// ── scanners that need more than a regex ───────────────────────────────────

const CJK = "\\u3400-\\u9fff\\uf900-\\ufaff";
/** Values of a flat locale file, with the offset of each, markup and placeholders aware. */
function* localeValues(text) {
  for (const m of text.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/gm)) {
    yield { key: m[1], value: m[2], index: m.index };
  }
}

const NUMERIC = /^(?:count|n|num|number|total|percent|pct|seconds|minutes|hours|days|weeks|pages|words|score|\w*(?:Count|Total|Pages|Words|Minutes|Hours|Days))$/;

export function cjkSpacing(text) {
  const hits = [];
  const touch = new RegExp(`[${CJK}][A-Za-z0-9]|[A-Za-z0-9][${CJK}]`);
  for (const { key, value, index } of localeValues(text)) {
    // Tags are not prose. A placeholder that holds a number reads as a digit
    // (「{{count}} 分钟前」); one that holds a name may be Chinese, so it is left out.
    const prose = value
      .replace(/<[^>]+>/g, " ")
      .replace(/\{\{\s*(\w+)[^}]*\}\}/g, (_, name) => (NUMERIC.test(name) ? "0" : " "))
      .replace(/\\n/g, " ");
    if (touch.test(prose)) hits.push({ index, text: `${key}: ${value.slice(0, 40)}` });
  }
  return hits;
}

let TERMS;
function terms() {
  TERMS ??= JSON.parse(readFileSync(join(ROOT, "docs/design/terms.json"), "utf8")).terms;
  return TERMS;
}

export function retiredTerms(text, file, glossary = terms()) {
  const lang = file.endsWith("zh.json") ? "zh" : "en";
  const hits = [];
  for (const { key, value, index } of localeValues(text)) {
    for (const term of glossary) {
      for (const old of term.retired?.[lang] ?? []) {
        const pattern = lang === "en" ? new RegExp(`\\b${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`) : null;
        if (pattern ? pattern.test(value) : value.includes(old)) hits.push({ index, text: `${key}: 「${old}」→「${term[lang]}」` });
      }
    }
  }
  return hits;
}

/** How a hand-written path joins its steps: 设置 → 阅读, 设置 › AI, 学习 · 查词, Settings > General. */
const PATH_STEP = "\\s*(?:→|->|›|»|·|>|＞)\\s*";
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The names the settings window shows, in one language: every `labelKey` in
 * settings-sections.ts (sidebar entries, tabs, the 高级 list), looked up in the
 * locale being checked. Two of them joined like a path are a path.
 */
export function settingsLabels(table) {
  const source = readFileSync(join(ROOT, "src/components/settings/settings-sections.ts"), "utf8");
  const keys = new Set();
  for (const m of maskComments(source, "x.ts").matchAll(/labelKey:([^,}\n]*)/g)) {
    for (const k of m[1].matchAll(/"(settings\.[^"]+)"/g)) keys.add(k[1]);
  }
  return [...keys].map((k) => table[k]).filter((v) => typeof v === "string" && v.trim());
}

/**
 * Locale values that spell a settings path by hand: 设置 / Settings followed by
 * a separator, or two settings labels joined by one (「阅读 › 排版」). Such a
 * path goes stale the day a pane moves (12-05 audit item 9 found four pointing
 * at places that no longer exist); the generated `$t(settingsPath.…)` keys
 * cannot.
 */
export function handWrittenSettingsPaths(text, file, labels) {
  let table = {};
  try {
    table = JSON.parse(text);
  } catch {
    // A fragment (the tests pass one) has no labels of its own; the root still counts.
  }
  const names = (labels ?? settingsLabels(table)).map(escapeRegExp).sort((a, b) => b.length - a.length);
  const root = new RegExp(`(?:设置|\\bSettings\\b)${PATH_STEP}\\S`, "i");
  const label = names.length ? `(?:${names.join("|")})` : null;
  // Latin labels must be whole words ("AI" is not the end of "EMAIL"); Chinese has no word edges.
  const pair = label ? new RegExp(`(?<![A-Za-z0-9])${label}${PATH_STEP}${label}(?![A-Za-z0-9])`, "i") : null;
  const hits = [];
  for (const { key, value, index } of localeValues(text)) {
    const prose = value.replace(/<[^>]+>/g, " ");
    if (root.test(prose) || pair?.test(prose)) hits.push({ index, text: `${key}: ${value.slice(0, 40)}` });
  }
  return hits;
}

let ts;
/** JSX text and user-facing string attributes that do not go through t(). */
export function hardcodedText(text) {
  ts ??= createRequire(import.meta.url)("typescript");
  const hits = [];
  const sf = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node) => {
    let value = null;
    if (ts.isJsxText(node)) value = node.text.replace(/&[a-z]+;|&#\d+;/gi, " ").trim();
    else if (
      ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)
      && /^(?:title|aria-label|aria-description|placeholder|alt)$/.test(node.name.getText())
    ) value = node.initializer.text;
    // Two letters in a row, or one Chinese character, is words; symbols and units are not.
    if (value && (/[A-Za-z]{2,}/.test(value) || new RegExp(`[${CJK}]`).test(value))) {
      hits.push({ index: node.getStart(sf), text: value.replace(/\s+/g, " ").slice(0, 40) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

// ── scan ───────────────────────────────────────────────────────────────────

/** Comments become spaces (lengths kept), so a rule explained in a comment is not a hit. */
export function maskComments(text, file) {
  const blank = (m) => m.replace(/[^\n]/g, " ");
  let out = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (!file.endsWith(".css") && !file.endsWith(".json")) out = out.replace(/(^|[\s;{}(,])\/\/[^\n]*/g, (m, lead) => lead + blank(m.slice(lead.length)));
  return out;
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.(?:tsx?|css|json)$/.test(entry.name)) yield relative(ROOT, path).split(sep).join("/");
  }
}

export function scanFile(file, text) {
  const masked = maskComments(text, file);
  const lines = text.split("\n");
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const lineAt = (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const out = {};
  for (const rule of RULES) {
    if (!rule.where(file)) continue;
    const raw = rule.scan
      ? rule.scan(rule.id === "copy-hardcoded" ? text : masked, file)
      : [...masked.matchAll(rule.pattern)].map((m) => ({ index: m.index, text: m[0] }));
    const hits = raw
      .map((h) => ({ line: lineAt(h.index), text: h.text }))
      .filter((h) => !EXEMPT.test(lines[h.line - 1] ?? "") && !EXEMPT.test(lines[h.line - 2] ?? ""));
    if (hits.length) out[rule.id] = hits;
  }
  return out;
}

export async function scanRepo() {
  const found = {};
  for (const file of sourceFiles(join(ROOT, "src"))) {
    if (file.endsWith(".json") && !/^src\/i18n\/(?:en|zh)\.json$/.test(file)) continue;
    const hits = scanFile(file, readFileSync(join(ROOT, file), "utf8"));
    for (const [rule, list] of Object.entries(hits)) (found[rule] ??= {})[file] = list;
  }
  return found;
}

// ── run ────────────────────────────────────────────────────────────────────

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const started = Date.now();
  const update = process.argv.includes("--update");
  // Only for creating the list the first time (or for a new rule): never to make room.
  const init = process.argv.includes("--init-baseline");
  const list = process.argv.includes("--list");
  const found = await scanRepo();
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const allowed = baseline.rules ?? {};
  if (init) {
    for (const rule of RULES) {
      if (allowed[rule.id] && !process.argv.includes(`--rule=${rule.id}`)) continue;
      allowed[rule.id] = Object.fromEntries(Object.entries(found[rule.id] ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([f, h]) => [f, h.length]));
    }
    baseline.rules = allowed;
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  }

  const over = [];
  const lowered = [];
  for (const rule of RULES) {
    const now = found[rule.id] ?? {};
    const was = allowed[rule.id] ?? {};
    for (const [file, hits] of Object.entries(now)) {
      const max = was[file] ?? 0;
      if (hits.length > max) over.push({ rule, file, hits, max });
      else if (hits.length < max) lowered.push({ rule: rule.id, file, from: max, to: hits.length });
    }
    for (const [file, max] of Object.entries(was)) if (!now[file]) lowered.push({ rule: rule.id, file, from: max, to: 0 });
  }

  if (list) {
    for (const rule of RULES) {
      const files = Object.entries(found[rule.id] ?? {});
      if (!files.length) continue;
      console.log(`\n[${rule.id}] ${rule.title} — ${files.reduce((n, [, h]) => n + h.length, 0)} left`);
      for (const [file, hits] of files) for (const h of hits) console.log(`  ${file}:${h.line}  ${h.text}`);
    }
  }

  if (update && lowered.length) {
    for (const { rule, file, to } of lowered) {
      if (to === 0) delete allowed[rule][file];
      else allowed[rule][file] = to;
    }
    for (const rule of Object.keys(allowed)) {
      allowed[rule] = Object.fromEntries(Object.entries(allowed[rule]).sort(([a], [b]) => a.localeCompare(b)));
    }
    baseline.rules = allowed;
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`design: baseline lowered in ${lowered.length} place(s).`);
  }

  if (over.length) {
    console.error(`\ndesign: ${over.length} file(s) add to what the design spec forbids. Fix the new place; existing ones are listed in scripts/design-baseline.json and may only go down.\n`);
    for (const { rule, file, hits, max } of over) {
      console.error(`[${rule.id}] ${rule.title}`);
      console.error(`  ${file}: ${hits.length} here, ${max} allowed${max ? " (one of these is new; `git diff` shows which)" : ""}`);
      for (const h of hits.slice(0, 8)) console.error(`    :${h.line}  ${h.text}`);
      if (hits.length > 8) console.error(`    … ${hits.length - 8} more`);
      console.error(`  → ${rule.fix}`);
      console.error(`    Spec: ${rule.spec}. A value the spec lacks is a new style: show maple before/after first.\n`);
    }
    process.exitCode = 1;
  }
  if (lowered.length && !update) {
    console.error(`design: ${lowered.length} place(s) improved — thank you. Run \`npm run check:design -- --update\` to lower scripts/design-baseline.json so they cannot come back.`);
    for (const { rule, file, from, to } of lowered.slice(0, 10)) console.error(`  [${rule}] ${file}: ${from} → ${to}`);
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    const left = Object.values(allowed).reduce((n, files) => n + Object.values(files).reduce((a, b) => a + b, 0), 0);
    console.log(`design: nothing new off the spec (${left} older places on the baseline; ${Date.now() - started} ms).`);
  }
}
