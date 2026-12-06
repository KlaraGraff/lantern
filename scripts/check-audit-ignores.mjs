#!/usr/bin/env node
/**
 * Every advisory `src-tauri/.cargo/audit.toml` lets through still matches a crate in Cargo.lock.
 *
 * Each entry in that file says when it goes. Once an update drops the crate,
 * nothing else notices: the entry stays, and would hide the same advisory if
 * the crate ever came back. This fails instead, naming the entry to delete.
 *
 * It runs `cargo audit` from the repository root, where that file is not
 * read, so every advisory shows, and compares the two lists. Needs
 * cargo-audit; extra arguments go to it (`--no-fetch` reuses the advisory
 * database a previous run fetched). Run by dependency-audit.yml.
 *
 *   node scripts/check-audit-ignores.mjs [--no-fetch]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const config = "src-tauri/.cargo/audit.toml";
const ignored = [...readFileSync(root + config, "utf8").matchAll(/^\s*"(RUSTSEC-\d{4}-\d{4})"/gm)].map((m) => m[1]);

let report;
try {
  report = execFileSync("cargo", ["audit", "--json", "--file", "src-tauri/Cargo.lock", ...process.argv.slice(2)], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  // A vulnerability makes cargo audit exit 1; its report is still on stdout.
  if (!error.stdout) throw error;
  report = error.stdout;
}

const { vulnerabilities, warnings } = JSON.parse(report);
const found = new Set([
  ...vulnerabilities.list.map((v) => v.advisory.id),
  ...Object.values(warnings).flatMap((list) => list.flatMap((w) => (w.advisory ? [w.advisory.id] : []))),
]);
const stale = ignored.filter((id) => !found.has(id));

if (stale.length) {
  console.error(`${config} lets through advisories that no crate in Cargo.lock has any more:`);
  for (const id of stale) console.error(`  ${id}`);
  console.error("Delete those entries and their comments: the crate is gone, and the entry would hide it if it came back.");
  process.exit(1);
}
console.log(`${config}: all ${ignored.length} entries still match a crate.`);
