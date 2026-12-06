#!/usr/bin/env node
/**
 * Fold every icon size onto the six-step ladder (docs/design/ui.md#icon-sizes):
 * 12 · 14 · 16 · 20 · 24 · 32. Kept for the next time sizes drift; the
 * `icon-size` rule in scripts/check-design.mjs and the `IconSize` type in
 * src/components/icons.ts stop new ones.
 *
 * Rewrites numbers inside `size={…}` on any capitalised JSX element and in
 * `{ size: N }` objects passed to `h(...)`/`createElement(...)`. A line with
 * `design-exempt:` on it or the line above is left alone (the app's logo).
 *
 *   node scripts/codemods/icon-ladder.mjs          rewrite src/ in place
 *   node scripts/codemods/icon-ladder.mjs --dry    list what would change
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const LADDER = [12, 14, 16, 20, 24, 32];

/** The decided fold (2026-12-05 hand-off, I1): ties go to the step the look was closest to. */
const FOLD = { 9: 12, 10: 12, 11: 12, 13: 14, 15: 16, 17: 16, 18: 20, 19: 20, 21: 20, 22: 24, 25: 24, 26: 24, 27: 24, 28: 24, 30: 32, 34: 32 };

export function onLadder(n) {
  if (LADDER.includes(n)) return n;
  if (FOLD[n]) return FOLD[n];
  return LADDER.reduce((best, step) => (Math.abs(step - n) < Math.abs(best - n) ? step : best));
}

const EXEMPT = /design-exempt:\s*\S/;

export function fold(text) {
  const lines = text.split("\n");
  let changes = 0;
  const out = lines.map((line, i) => {
    if (EXEMPT.test(line) || EXEMPT.test(lines[i - 1] ?? "")) return line;
    const numbers = (expr) =>
      expr.replace(/(?<![\w.])(\d+)(?![\w.])/g, (m, n) => {
        const to = onLadder(Number(n));
        if (to !== Number(n)) changes++;
        return String(to);
      });
    return line
      .replace(/(\bsize=\{)([^{}]*)(\})/g, (_, a, expr, b) => a + numbers(expr) + b)
      .replace(/(\{\s*size:\s*)(\d+)(?=\s*[,}])/g, (_, a, n) => a + numbers(n));
  });
  return { text: out.join("\n"), changes };
}

function* files(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) yield p;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes("--dry");
  let total = 0;
  for (const file of files(join(ROOT, "src"))) {
    const before = readFileSync(file, "utf8");
    const { text, changes } = fold(before);
    if (!changes) continue;
    total += changes;
    console.log(`${relative(ROOT, file)}: ${changes}`);
    if (!dry) writeFileSync(file, text);
  }
  console.log(`icon-ladder: ${total} size(s) ${dry ? "would move" : "moved"} onto ${LADDER.join(" · ")}.`);
}
