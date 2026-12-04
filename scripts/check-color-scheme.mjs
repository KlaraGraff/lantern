#!/usr/bin/env node
/**
 * Every value that changes between the light and the dark sheet lives in a
 * colour-scheme scope, and both scopes carry all of it
 * (docs/impls/color-scheme-scope.md).
 *
 * The app's sheet is chosen on the root (`.dark`), but a subtree can choose
 * its own: the reader's shell wears `.scheme-light` or `.scheme-dark` after
 * the book's paper, whatever the app is. A subtree only gets a whole sheet if
 * `.scheme-light` re-declares, at its light value, every variable the dark
 * scope sets — a variable left out keeps the app's value inside the subtree,
 * and a dark glass tint under the green theme's dark ink is exactly how the
 * reader's chapter palette went unreadable.
 *
 * So, from `src/index.css`:
 *   1. collect every variable a dark scope (`.dark, .scheme-dark { … }`) sets;
 *   2. find its light value in `@theme` / `:root`;
 *   3. require `.scheme-light` to set it to that same value.
 * And a light-sheet variable computed with `var()` in `:root` (resolved once,
 * at the root, so a scope cannot reach it) must be re-declared in the scopes.
 *
 *   node scripts/check-color-scheme.mjs           # check
 *   node scripts/check-color-scheme.mjs --print   # print the .scheme-light body it expects
 */
import { readdirSync, readFileSync, statSync } from "node:fs";

const path = new URL("../src/index.css", import.meta.url);
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
const css = stripComments(readFileSync(path, "utf8"));

function* cssFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const url = new URL(entry, dir);
    if (statSync(url).isDirectory()) yield* cssFiles(new URL(`${entry}/`, dir));
    else if (entry.endsWith(".css")) yield url;
  }
}

/** Top-level rule blocks only (selector → declarations), in source order. */
function blocks(source) {
  const out = [];
  let depth = 0;
  let start = 0;
  let selectorStart = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") {
      if (depth === 0) {
        start = i + 1;
        out.push({ selector: source.slice(selectorStart, i).trim(), body: "", line: source.slice(0, i).split("\n").length });
      }
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        out[out.length - 1].body = source.slice(start, i);
        selectorStart = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return out;
}

function declarations(body) {
  const map = new Map();
  // Only this block's own declarations, not nested rules.
  let flat = "";
  let depth = 0;
  for (const ch of body) {
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (depth === 0) flat += ch;
  }
  for (const part of flat.split(";")) {
    const match = /^\s*(--[\w-]+)\s*:\s*([\s\S]*?)\s*$/.exec(part);
    if (match) map.set(match[1], match[2].replace(/\s+/g, " "));
  }
  return map;
}

const selectorsOf = (selector) => selector.split(",").map((s) => s.trim());
const all = blocks(css);
const isLightBase = (b) => /^@theme\b/.test(b.selector) || selectorsOf(b.selector).includes(":root");
const isDarkScope = (b) => selectorsOf(b.selector).includes(".scheme-dark");
const isLightScope = (b) => selectorsOf(b.selector).includes(".scheme-light");

const light = new Map();
for (const b of all.filter(isLightBase)) for (const [k, v] of declarations(b.body)) light.set(k, v);
const dark = new Map();
for (const b of all.filter(isDarkScope)) for (const [k, v] of declarations(b.body)) dark.set(k, v);
const lightScope = new Map();
for (const b of all.filter(isLightScope)) for (const [k, v] of declarations(b.body)) lightScope.set(k, v);

const findings = [];

// A `.dark` block that is not also `.scheme-dark` is a value a subtree cannot
// opt into, and `.dark` inside a selector (`.dark .card`) answers to the root
// rather than the nearest scope: component CSS writes `@variant dark { … }`.
// Every stylesheet under src/ is held to this, not only index.css.
const DARK_TOKEN = /\.dark(?![\w-])/;
for (const file of cssFiles(new URL("../src/", import.meta.url))) {
  const source = file.href === path.href ? css : stripComments(readFileSync(file, "utf8"));
  const name = file.pathname.replace(/^.*\/src\//, "src/");
  const rules = (text, offset = 0) => blocks(text).flatMap((b) => {
    const line = b.line + offset;
    // Into @layer / @media / @supports; a rule's own nested rules are `&`-relative.
    return b.selector.startsWith("@") ? rules(b.body, line - 1) : [{ ...b, line }];
  });
  for (const b of rules(source)) {
    const parts = selectorsOf(b.selector);
    for (const part of parts) {
      if (!DARK_TOKEN.test(part)) continue;
      if (part === ".dark" && parts.includes(".scheme-dark")) continue;
      findings.push(part === ".dark"
        ? `${name}:${b.line}  \`${b.selector}\` sets the dark sheet without \`.scheme-dark\`; write \`.dark,\n.scheme-dark\``
        : `${name}:${b.line}  \`${part}\` keys off the root's \`.dark\`; use \`@variant dark { … }\` so it follows the nearest scope`);
    }
  }
}

const expected = [];
for (const name of dark.keys()) {
  const value = light.get(name);
  if (value === undefined) {
    findings.push(`${name}: set by the dark scope but has no light value in @theme or :root`);
    continue;
  }
  if (lightScope.get(name) === value) continue;
  if (/\bvar\(/.test(value)) continue; // re-declared derived values are checked below
  expected.push(`  ${name}: ${value};`);
  findings.push(lightScope.has(name)
    ? `${name}: .scheme-light has \`${lightScope.get(name)}\`, the light sheet has \`${value}\``
    : `${name}: missing from .scheme-light (light value \`${value}\`)`);
}

// `:root { --x: var(--y) }` resolves at the root; a scope that changes --y
// would still inherit the root's answer. Both scopes must re-declare it.
for (const [name, value] of light) {
  if (!/\bvar\(--color-/.test(value)) continue;
  for (const [scopeName, scope] of [[".scheme-light", lightScope], [".scheme-dark", dark]]) {
    if (scope.get(name) !== value) findings.push(`${name}: derived from \`${value}\` in :root; re-declare it in ${scopeName} or the scope keeps the root's value`);
  }
}

// Text tones against every surface they sit on, in both sheets, at WCAG AA.
// The reader's themes are held to the same bar at runtime (readable-tones.ts);
// the `contrast` smoke pass measures the rendered result.
const TEXTS = ["--color-text-primary", "--color-text-body", "--color-text-secondary", "--color-text-muted", "--color-accent-text", "--color-danger-text", "--color-success-text", "--color-link"];
const GROUNDS = ["--color-bg-page", "--color-bg-surface", "--color-bg-muted", "--color-bg-input", "--color-accent-bg"];
const FILLS = [["--color-on-accent", "--color-accent"], ["--color-on-danger", "--color-danger"], ["--color-on-danger", "--color-danger-hover"]];
// Grounds a component sets for the dark sheet only (`@variant dark { --x: #… }`,
// the settings blocks and the fields on them): the dark tones must read there too.
const VARIANT_GROUNDS = [...css.matchAll(/@variant dark\s*\{\s*(--(?:settings-group-bg|color-bg-[\w-]+))\s*:\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]);
const hexRgb = (hex) => (/^#[0-9a-f]{6}$/i.test(hex) ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) : null);
const lum = (c) => {
  const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
for (const [sheet, value] of [["light", (n) => light.get(n)], ["dark", (n) => dark.get(n) ?? light.get(n)]]) {
  const extra = sheet === "dark" ? VARIANT_GROUNDS : [];
  const pairs = [...TEXTS.flatMap((t) => [...GROUNDS, ...extra.map(([name]) => name)].map((g) => [t, g])), ...FILLS];
  const resolve = (name) => extra.find(([n]) => n === name)?.[1] ?? value(name);
  for (const [fg, bg] of pairs) {
    const a = hexRgb(value(fg) ?? "");
    const b = hexRgb(resolve(bg) ?? "");
    if (!a || !b) { findings.push(`${sheet}: ${fg} on ${bg} is not a #rrggbb pair, so its contrast cannot be checked`); continue; }
    const r = ratio(a, b);
    if (r < 4.5) findings.push(`${sheet}: ${fg} ${value(fg)} on ${bg} ${resolve(bg)} is ${r.toFixed(2)}:1, under AA 4.5:1`);
  }
}

// Class names that bypass those tones: the accent fill colour used as text
// (`text-accent-text` is its readable tone), the placeholder tone used for
// content (it is for `placeholder:` only), and white on a fill (the fill's
// `text-on-…` token flips with the sheet).
const BANNED = [
  [/(?<![\w-])(?:[\w-]+:)*text-accent(?![\w-])/, "`text-accent` as text; use `text-accent-text`"],
  [/(?<![\w:-])(?:(?!placeholder)[\w-]+:)*text-text-placeholder(?![\w-])/, "`text-text-placeholder` outside `placeholder:`; content takes `text-text-muted`"],
];
const FILL_WHITE = /(?<![\w-])bg-(accent|danger)(?![\w-])[^\n]*(?<![\w-])text-white(?![\w-])|(?<![\w-])text-white(?![\w-])[^\n]*(?<![\w-])bg-(accent|danger)(?![\w-])/;
function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const url = new URL(entry, dir);
    if (statSync(url).isDirectory()) yield* sourceFiles(new URL(`${entry}/`, dir));
    else if (/\.tsx?$/.test(entry) && !/\.test\./.test(entry)) yield url;
  }
}
for (const file of sourceFiles(new URL("../src/", import.meta.url))) {
  const name = file.pathname.replace(/^.*\/src\//, "src/");
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (/contrast-exempt:/.test(line)) return;
    // White on a fill set by the element a few lines up (an icon in a filled button).
    if (/(?<![\w-])text-white(?![\w-])/.test(line) && lines.slice(Math.max(0, index - 4), index).some((above) => /(?<![\w-])bg-(accent|danger)(?![\w-])/.test(above))) {
      findings.push(`${name}:${index + 1}  \`text-white\` inside an accent or danger fill; use \`text-on-accent\` / \`text-on-danger\``);
    }
    for (const [pattern, why] of BANNED) if (pattern.test(line)) findings.push(`${name}:${index + 1}  ${why}`);
    if (FILL_WHITE.test(line)) findings.push(`${name}:${index + 1}  \`text-white\` on an accent or danger fill; use \`text-on-accent\` / \`text-on-danger\``);
  });
}

if (process.argv.includes("--print")) {
  console.log(expected.join("\n"));
  process.exit(0);
}

if (findings.length) {
  console.error(`color scheme: ${findings.length} problem(s) in src/ (docs/impls/color-scheme-scope.md).`);
  for (const finding of findings) console.error(`  ${finding}`);
}
process.exit(findings.length ? 1 : 0);
