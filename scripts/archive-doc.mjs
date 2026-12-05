#!/usr/bin/env node
/**
 * Move a doc into history: its directory's `archive/`, a banner on top saying
 * not to change code from it, and every link and code comment that named it
 * repointed. Moves only; nothing is deleted and the body is not edited.
 *
 *   node scripts/archive-doc.mjs docs/impls/<plan>.md docs/impls/<plan>-mockup.html
 *   node scripts/archive-doc.mjs --dry-run docs/reviews/<report>.md
 *
 * A doc in `docs/<dir>/` goes to `docs/<dir>/archive/`; one already inside an
 * `archive/` only gets the banner. Then `check-docs --fix` repoints links.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isArchived, withArchiveBanner } from "./check-docs.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));

if (!files.length) {
  console.error("usage: node scripts/archive-doc.mjs [--dry-run] <docs/...> [...]");
  process.exit(2);
}

let moved = 0;
for (const input of files) {
  const file = posix.normalize(input.replace(/\\/g, "/"));
  if (!file.startsWith("docs/") || !existsSync(join(ROOT, file))) {
    console.error(`skip ${file}: not a file under docs/`);
    process.exitCode = 1;
    continue;
  }
  const target = isArchived(file) || /(^|\/)archive\//.test(file)
    ? file
    : posix.join(posix.dirname(file), "archive", posix.basename(file));
  if (target !== file && existsSync(join(ROOT, target))) {
    console.error(`skip ${file}: ${target} already exists`);
    process.exitCode = 1;
    continue;
  }
  console.log(target === file ? `banner ${file}` : `move   ${file} → ${target}`);
  if (dryRun) continue;
  if (target !== file) {
    mkdirSync(join(ROOT, posix.dirname(target)), { recursive: true });
    execFileSync("git", ["mv", file, target], { cwd: ROOT, stdio: "inherit" });
    moved += 1;
  }
  const text = readFileSync(join(ROOT, target), "utf8");
  writeFileSync(join(ROOT, target), withArchiveBanner(text, target));
}

if (!dryRun && moved) {
  // Repoint links into and out of the moved files, and code comments naming them.
  try {
    execFileSync(process.execPath, [join(ROOT, "scripts/check-docs.mjs"), "--fix", "--only=links,code-refs,archive"], {
      cwd: ROOT,
      stdio: "inherit",
    });
  } catch {
    // The files are moved and what could be repointed is; the rest is listed above.
    console.error("\nMoved. The references listed above need a hand: fix them, then run `npm run check:docs`.");
    process.exitCode = 1;
  }
}
