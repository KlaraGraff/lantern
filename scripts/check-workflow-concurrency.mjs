#!/usr/bin/env node
/**
 * Every workflow a pull request can start must cancel its own older run.
 *
 * A pull request that is pushed three times otherwise leaves three runs in the
 * queue, and on GitHub's Macs (five at a time for the whole account) those
 * stale runs are what kept Lantern's checks waiting for hours on 2026-12-04.
 *
 * For each file in `.github/workflows/` whose top-level `on:` names
 * `pull_request` or `pull_request_target`, this asks for a top-level
 * `concurrency:` block with a `cancel-in-progress:` that is not `false`
 * (`true`, or an expression such as ci.yaml's, which cancels on PRs only).
 * The group should name the workflow and the ref, e.g.
 *
 *   concurrency:
 *     group: <file>-${{ github.workflow }}-${{ github.ref }}
 *     cancel-in-progress: true
 *
 * A real exception carries a `concurrency-exempt: <why>` comment in the file.
 *
 *   node scripts/check-workflow-concurrency.mjs
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = join(root, ".github", "workflows");

/** The lines of a top-level key's block (the key's own line included), or null. */
function topLevelBlock(lines, keyPattern) {
  const start = lines.findIndex((l) => keyPattern.test(l));
  if (start < 0) return null;
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l) && !l.startsWith("#")) break;
    block.push(l);
  }
  return block;
}

const stripComment = (l) => l.replace(/(^|\s)#.*$/, "");

const failures = [];
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
for (const file of files) {
  const text = readFileSync(join(dir, file), "utf8");
  const lines = text.split(/\r?\n/);

  const on = topLevelBlock(lines, /^(?:on|"on"|'on'|true)\s*:/);
  if (!on) continue;
  const onText = on.map(stripComment).join("\n");
  if (!/\bpull_request(?:_target)?\b/.test(onText)) continue;

  if (/concurrency-exempt:\s*\S/.test(text)) continue;

  const conc = topLevelBlock(lines, /^concurrency\s*:/);
  const cancel = conc
    ?.map(stripComment)
    .map((l) => l.match(/^\s+cancel-in-progress\s*:\s*(.+?)\s*$/))
    .find(Boolean)?.[1];
  if (!conc) {
    failures.push(`${file}: runs on pull_request but has no top-level concurrency block`);
  } else if (!cancel || /^(?:false|'false'|"false")$/.test(cancel)) {
    failures.push(`${file}: concurrency block does not set cancel-in-progress`);
  }
}

if (failures.length) {
  console.error("Workflows started by pull requests must cancel their older runs:");
  for (const f of failures) console.error(`  ${f}`);
  console.error(
    "Add, after `permissions:`:\n" +
      "  concurrency:\n" +
      "    group: <file>-${{ github.workflow }}-${{ github.ref }}\n" +
      "    cancel-in-progress: true\n" +
      "or a `concurrency-exempt: <why>` comment for a real exception.",
  );
  process.exit(1);
}
console.log(`check-workflow-concurrency: ${files.length} workflows, all pull-request workflows cancel stale runs`);
