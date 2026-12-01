#!/usr/bin/env node
/**
 * The type scale holds: no component sets its own pixel size.
 *
 * Every font size in `src/` is one of the eight steps in `src/index.css`
 * (`text-micro` … `text-display`). This finds the ones that are not: a
 * Tailwind `text-[Npx]` (with any variant prefix) and Tailwind's own
 * `text-xs` … `text-3xl`, which sit beside the scale rather than on it.
 *
 * A line that has a real reason — a size computed from the book's own text
 * size, a chart label sized from data — carries `type-scale-exempt: <why>` on
 * the same line or the line above, and is let through.
 *
 *   node scripts/check-type-scale.mjs           report; fail on any finding
 *   node scripts/check-type-scale.mjs --warn    report only
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const warnOnly = process.argv.includes("--warn");
const PATTERN = /(?<![\w-])(?:[a-z-]+:)*text-(?:\[\d+(?:\.\d+)?px\]|(?:xs|sm|base|lg|xl|[23]xl))(?![\w-])/g;
const EXEMPT = /type-scale-exempt:\s*\S/;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(tsx?|css)$/.test(name)) yield path;
  }
}

const findings = [];
for (const path of files(join(root, "src"))) {
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, index) => {
    const hits = line.match(PATTERN);
    if (!hits) return;
    if (EXEMPT.test(line) || EXEMPT.test(lines[index - 1] ?? "")) return;
    findings.push(`${relative(root, path)}:${index + 1}  ${hits.join(" ")}`);
  });
}

if (findings.length) {
  const say = warnOnly ? console.warn : console.error;
  say(`type scale: ${findings.length} line(s) set a size off the scale. Use text-micro … text-display (src/index.css).`);
  for (const finding of findings) say(`  ${finding}`);
}
process.exit(findings.length && !warnOnly ? 1 : 0);
