// Fails when an app-icon file in the repo no longer matches the design sources:
// a source SVG changed without rebuilding, or a generated file was edited or
// replaced by hand. The manifest is written by scripts/build-app-icons.mjs.
//
//   node scripts/check-app-icons.mjs

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (rel) => createHash("sha256").update(readFileSync(join(root, rel))).digest("hex");
const manifest = JSON.parse(readFileSync(join(root, "assets/icon-src/manifest.json"), "utf8"));
const problems = [];

const onDisk = readdirSync(join(root, "assets/icon-src")).filter((f) => f.endsWith(".svg")).sort();
for (const f of onDisk) {
  if (!(f in manifest.sources)) problems.push(`source ${f} is not in the manifest`);
  else if (sha(`assets/icon-src/${f}`) !== manifest.sources[f]) problems.push(`source ${f} changed since the icons were built`);
}
for (const f of Object.keys(manifest.sources)) if (!onDisk.includes(f)) problems.push(`source ${f} is in the manifest but missing`);

for (const [rel, want] of Object.entries(manifest.outputs)) {
  if (!existsSync(join(root, rel))) problems.push(`${rel} is missing`);
  else if (sha(rel) !== want) problems.push(`${rel} is not the file the sources produced`);
}

// The Icon Composer document draws the same cat: every layer it names exists.
const icon = "src-tauri/icons/AppIcon.icon";
const doc = JSON.parse(readFileSync(join(root, icon, "icon.json"), "utf8"));
const named = doc.groups.flatMap((g) => g.layers).flatMap((l) => [l["image-name"], ...(l["image-name-specializations"] ?? []).map((s) => s.value)]).filter(Boolean);
for (const name of named) if (!existsSync(join(root, icon, "Assets", name))) problems.push(`${icon} names ${name}, which is not in Assets/`);

if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  console.error('\nRebuild with: NODE_PATH="$(npm root -g)" node scripts/build-app-icons.mjs');
  process.exit(1);
}
console.log(`app icons match their sources (${Object.keys(manifest.outputs).length} files)`);
