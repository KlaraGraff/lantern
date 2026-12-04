// Fails when an app-icon file in the repo no longer matches the design sources:
// a source SVG changed without rebuilding, or a generated file was edited or
// replaced by hand. The manifest is written by scripts/build-app-icons.mjs.
//
//   node scripts/check-app-icons.mjs

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

// macOS 26 draws the app icon from src-tauri/icons/Assets.car, which actool
// compiled from that document (the "Icon Composer render" workflow does it and
// compares). The record beside it names the document it was compiled from, so
// editing the document without recompiling fails here, on Linux.
//   node scripts/check-app-icons.mjs --record-car   (after replacing Assets.car)
const car = "src-tauri/icons/Assets.car";
const recordPath = "src-tauri/icons/Assets.car.json";
const walk = (rel) => readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
const document = Object.fromEntries(walk(icon).sort().map((f) => [f.slice(icon.length + 1), sha(f)]));
if (process.argv.includes("--record-car")) {
  writeFileSync(join(root, recordPath), JSON.stringify({ car: sha(car), document }, null, 2) + "\n");
  console.log(`recorded ${car} against ${Object.keys(document).length} document files`);
  console.log("This only records what is on disk. Assets.car must be the catalog the workflow compiled from this document.");
}
const record = JSON.parse(readFileSync(join(root, recordPath), "utf8"));
if (sha(car) !== record.car) problems.push(`${car} is not the file ${recordPath} records`);
if (JSON.stringify(document) !== JSON.stringify(record.document)) problems.push(`${icon} changed since ${car} was compiled from it; recompile (see assets/icon-src/README.md)`);

// The macOS bundle takes the base icon list plus that catalog. A platform
// config replaces the list instead of extending it, so the two can drift.
const baseIcons = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).bundle.icon;
const macIcons = JSON.parse(readFileSync(join(root, "src-tauri/tauri.macos.conf.json"), "utf8")).bundle.icon ?? [];
if (JSON.stringify(macIcons) !== JSON.stringify([...baseIcons, "icons/Assets.car"])) problems.push("tauri.macos.conf.json bundle.icon is not tauri.conf.json's list plus icons/Assets.car");

if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  console.error('\nRebuild with: NODE_PATH="$(npm root -g)" node scripts/build-app-icons.mjs');
  process.exit(1);
}
console.log(`app icons match their sources (${Object.keys(manifest.outputs).length} files)`);
