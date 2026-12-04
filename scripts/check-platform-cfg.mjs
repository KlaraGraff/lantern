#!/usr/bin/env node
/**
 * Per-OS branches in the Rust backend live in `src-tauri/src/platform/`.
 *
 * Counts every `cfg(…)`, `cfg!(…)` and `cfg_attr(…)` outside that directory
 * whose condition names a platform — `target_os`, `target_vendor`,
 * `target_family`, `unix`, `windows`, or Tauri's `desktop` / `mobile` aliases —
 * and fails when a file has more than `scripts/platform-cfg-allowlist.json`
 * allows. A file not on the list allows none.
 *
 * The list is the code that predates `platform/` and has not moved yet. Its
 * numbers only go down: moving a branch into `platform/` lowers a file's
 * count, and the script then asks for the number to be lowered with it. A new
 * branch goes into `platform/` behind an ordinary function, not onto the list.
 *
 *   node scripts/check-platform-cfg.mjs          report; fail on any excess
 *   node scripts/check-platform-cfg.mjs --fix    also lower stale numbers
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(root, "src-tauri", "src");
const allowlistPath = join(root, "scripts", "platform-cfg-allowlist.json");
const fix = process.argv.includes("--fix");

const PLATFORM = /\b(?:target_os|target_vendor|target_family|target_env|unix|windows|desktop|mobile)\b/;
const OPENER = /\bcfg(?:_attr)?!?\s*\(/g;

function* rustFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* rustFiles(path);
    else if (name.endsWith(".rs")) yield path;
  }
}

/** Line comments and doc comments only; a cfg is never written in a block comment here. */
function stripComments(text) {
  return text
    .split("\n")
    .map((line) => {
      const at = line.indexOf("//");
      return at === -1 ? line : line.slice(0, at);
    })
    .join("\n");
}

/** `any(a, b), attr` → `any(a, b)`: the text before the first comma outside parentheses. */
function beforeTopLevelComma(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
    else if (text[i] === "," && depth === 0) return text.slice(0, i);
  }
  return text;
}

/** The condition inside each cfg opener, across lines, by matching parentheses. */
function platformCfgCount(text) {
  let count = 0;
  for (const match of text.matchAll(OPENER)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") depth -= 1;
      i += 1;
    }
    let condition = text.slice(start, i - 1);
    // `cfg_attr(cond, attr)`: only the condition counts, not the attribute.
    if (match[0].startsWith("cfg_attr")) condition = beforeTopLevelComma(condition);
    if (PLATFORM.test(condition)) count += 1;
  }
  return count;
}

const allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));
const allowed = allowlist.files;
const platformDir = join(srcDir, "platform") + sep;

const counts = {};
for (const path of rustFiles(srcDir)) {
  if (path.startsWith(platformDir)) continue;
  const count = platformCfgCount(stripComments(readFileSync(path, "utf8")));
  if (count > 0) counts[relative(root, path).split(sep).join("/")] = count;
}

const over = [];
const stale = [];
for (const [file, count] of Object.entries(counts)) {
  const max = allowed[file] ?? 0;
  if (count > max) over.push(`${file}: ${count} platform cfg (allowed ${max})`);
  else if (count < max) stale.push([file, count, max]);
}
for (const [file, max] of Object.entries(allowed)) {
  if (!(file in counts)) stale.push([file, 0, max]);
}

if (stale.length > 0) {
  for (const [file, count, max] of stale) {
    if (count === 0) delete allowed[file];
    else allowed[file] = count;
    console.log(`${file}: ${count} platform cfg, allowlist still says ${max} — lower it`);
  }
  if (fix) {
    allowlist.files = Object.fromEntries(Object.entries(allowed).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(allowlistPath, `${JSON.stringify(allowlist, null, 2)}\n`);
    console.log("platform-cfg: allowlist lowered");
  }
}

if (over.length > 0) {
  console.error(over.join("\n"));
  console.error(
    "\nPer-OS code goes in src-tauri/src/platform/ behind an ordinary function " +
      "(see its mod.rs). Do not raise the allowlist to make room.",
  );
  process.exit(1);
}
if (stale.length > 0 && !fix) {
  console.error("\nRun `node scripts/check-platform-cfg.mjs --fix` to lower the allowlist.");
  process.exit(1);
}
console.log(`platform-cfg: ${Object.keys(counts).length} files outside platform/ still branch on the OS, none over their allowance`);
