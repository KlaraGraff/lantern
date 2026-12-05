#!/usr/bin/env node
/**
 * Settings and first-run onboarding mark a choice by tone, never by an outline
 * (docs/impls/settings-redesign.md S1).
 *
 * A single choice is a `Segmented`, a multiple choice a `Chip`, the current
 * page the accent tint: none of them draws `border-accent` or `ring-accent`.
 * This finds the lines under `src/components/settings/` and
 * `src/components/onboarding/` that do. Onboarding joined after the 12-05
 * audit (item 19) found its level and explanation choices outlined. A focus ring
 * (`focus:` / `focus-visible:` variants) and a hover tint are not selection and
 * are let through. A real exception — a colour swatch, which cannot be tinted
 * and keeps its ring — carries `selection-exempt: <why>` on the same line or
 * the line above.
 *
 *   node scripts/check-settings-selection.mjs
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
// No variant prefix (a bare class), and not `border-accent-bg` and friends.
const PATTERN = /(?<![\w:-])(?:border|ring)-accent(?![\w-])(?:\/\d+)?/g;
const EXEMPT = /selection-exempt:\s*\S/;
/**
 * Panes the settings redesign has not reached yet, each dropped from this list
 * by the change that redraws it. Empty once the redesign lands.
 */
const PENDING = new Set([
]);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.tsx?$/.test(name)) yield path;
  }
}

/** Where a choice is drawn the way Settings draws it. */
const SCANNED = ["src/components/settings", "src/components/onboarding"];

const findings = [];
for (const path of SCANNED.flatMap((dir) => [...files(join(root, dir))])) {
  const rel = relative(root, path);
  if (PENDING.has(rel)) continue;
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, index) => {
    const hits = line.match(PATTERN);
    if (!hits) return;
    if (EXEMPT.test(line) || EXEMPT.test(lines[index - 1] ?? "")) return;
    findings.push(`${rel}:${index + 1}  ${hits.join(" ")}`);
  });
}

if (findings.length) {
  console.error(
    `settings/onboarding selection: ${findings.length} line(s) mark a choice with an accent border or ring. ` +
      "Use Segmented (single choice), Chip (multiple) or the accent tint; a swatch carries `selection-exempt: <why>`.",
  );
  for (const finding of findings) console.error(`  ${finding}`);
}
process.exit(findings.length ? 1 : 0);
