#!/usr/bin/env node
/**
 * One list of paths per check, in `.github/ci-paths/<check>.txt`.
 *
 * The merge queue (`.github/scripts/queue-select.py`) reads those files to pick
 * the slow checks a group needs. GitHub cannot read `on.pull_request.paths`
 * from a file, so the few Linux checks that also run on pull requests
 * (android-check, dependency-audit, reader-marks-gate) repeat their list in
 * the workflow; this keeps the two equal, and makes sure every check that
 * queue.yml can call has a list and every list has a job in queue.yml.
 *
 *   node scripts/check-ci-paths.mjs
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const listDir = join(root, ".github", "ci-paths");
const wfDir = join(root, ".github", "workflows");
const problems = [];

const lists = {};
for (const f of readdirSync(listDir).filter((f) => f.endsWith(".txt"))) {
  lists[f.slice(0, -4)] = readFileSync(join(listDir, f), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** `on.pull_request.paths` of a workflow as written (block list), or null. */
function prPaths(text) {
  const lines = text.split("\n");
  let i = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (i < 0) return null;
  for (i++; i < lines.length && !/^\S/.test(lines[i]); i++) {
    if (!/^  pull_request:\s*$/.test(lines[i])) continue;
    for (i++; i < lines.length && /^ {4}|^\s*$/.test(lines[i]); i++) {
      if (!/^ {4}paths:(\s*&[\w-]+)?\s*$/.test(lines[i])) continue;
      const out = [];
      for (i++; i < lines.length && /^ {6}- /.test(lines[i]); i++) {
        out.push(lines[i].replace(/^ {6}- /, "").replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim());
      }
      return out;
    }
    return null;
  }
  return null;
}

const queue = readFileSync(join(wfDir, "queue.yml"), "utf8");
const called = [...queue.matchAll(/uses: \.\/\.github\/workflows\/([\w-]+)\.yml/g)].map((m) => m[1]);
for (const name of called) {
  if (!lists[name]) problems.push(`queue.yml calls ${name} but .github/ci-paths/${name}.txt is missing`);
}
for (const name of Object.keys(lists)) {
  if (!called.includes(name)) problems.push(`.github/ci-paths/${name}.txt has no job in queue.yml`);
  const wf = join(wfDir, `${name}.yml`);
  if (!existsSync(wf)) { problems.push(`.github/ci-paths/${name}.txt: no workflow ${name}.yml`); continue; }
  const pr = prPaths(readFileSync(wf, "utf8"));
  if (pr === null) continue; // runs in the merge queue only
  const want = [...lists[name]].sort().join("\n");
  const have = [...pr].sort().join("\n");
  if (want !== have) {
    problems.push(`${name}.yml on.pull_request.paths differs from .github/ci-paths/${name}.txt:\n  only in workflow: ${pr.filter((p) => !lists[name].includes(p)).join(", ") || "-"}\n  only in list: ${lists[name].filter((p) => !pr.includes(p)).join(", ") || "-"}`);
  }
}

if (problems.length) {
  console.error("check-ci-paths:\n" + problems.map((p) => "- " + p).join("\n"));
  process.exit(1);
}
console.log(`check-ci-paths: ${Object.keys(lists).length} lists, ${called.length} queue jobs, pull-request paths in step`);
