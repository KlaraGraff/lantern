#!/usr/bin/env node
// Prints every screenshot, report and log of a real-app check into the CI log,
// base64 between `E2E-FILE <name>` and `E2E-END`, so a run can be read even
// when its artifact is gone.
//
//   node scripts/e2e-pregloss-print.mjs <out-dir>
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
for (const name of existsSync(dir) ? readdirSync(dir) : []) {
  if (!/\.(png|json|log|txt)$/.test(name)) continue;
  const data = readFileSync(join(dir, name)).toString("base64");
  console.log(`E2E-FILE ${name}`);
  for (let i = 0; i < data.length; i += 4000) console.log(data.slice(i, i + 4000));
  console.log("E2E-END");
}
