#!/usr/bin/env node
/**
 * Settings mark a choice by tone, never by an outline
 * (docs/impls/settings-redesign.md S1).
 *
 * A single choice is a `Segmented`, a multiple choice a `Chip`, the current
 * page the accent tint: none of them draws `border-accent` or `ring-accent`.
 * This finds the lines under `src/components/settings/` that do. A focus ring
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
  "src/components/settings/AiSettings.tsx",
  "src/components/settings/AutoAnalysisSettings.tsx",
  "src/components/settings/DensityHelpDialog.tsx",
  "src/components/settings/LearningSettings.tsx",
  "src/components/settings/MarkerStyleSettings.tsx",
  "src/components/settings/PassiveVocabSettings.tsx",
  "src/components/settings/ReaderBindingsSettings.tsx",
  "src/components/settings/ReadingSettings.tsx",
  "src/components/settings/ToolsSettings.tsx",
]);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.tsx?$/.test(name)) yield path;
  }
}

const findings = [];
for (const path of files(join(root, "src/components/settings"))) {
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
    `settings selection: ${findings.length} line(s) mark a choice with an accent border or ring. ` +
      "Use Segmented (single choice), Chip (multiple) or the accent tint; a swatch carries `selection-exempt: <why>`.",
  );
  for (const finding of findings) console.error(`  ${finding}`);
}
process.exit(findings.length ? 1 : 0);
