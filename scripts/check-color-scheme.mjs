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
import { readFileSync } from "node:fs";

const path = new URL("../src/index.css", import.meta.url);
const css = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));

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

// A `.dark` block that is not also `.scheme-dark` is a value a subtree cannot opt into.
for (const b of all) {
  const parts = selectorsOf(b.selector);
  if (parts.includes(".dark") && !parts.includes(".scheme-dark")) {
    findings.push(`index.css:${b.line}  \`${b.selector}\` sets the dark sheet without \`.scheme-dark\`; write \`.dark,\n.scheme-dark\``);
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

if (process.argv.includes("--print")) {
  console.log(expected.join("\n"));
  process.exit(0);
}

if (findings.length) {
  console.error(`color scheme: ${findings.length} problem(s) in src/index.css (docs/impls/color-scheme-scope.md).`);
  for (const finding of findings) console.error(`  ${finding}`);
}
process.exit(findings.length ? 1 : 0);
