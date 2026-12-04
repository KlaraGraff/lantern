// Writes effect variants of src-tauri/icons/AppIcon.icon so the Icon Composer
// renderer can show them side by side. Usage: node scripts/icon-composer-variants.mjs <out dir>
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = join(root, "src-tauri/icons/AppIcon.icon");
const out = resolve(process.argv[2] ?? "icon-variants");
const json = () => JSON.parse(readFileSync(join(base, "icon.json"), "utf8"));
const glass = (doc, names) => doc.groups[0].layers.forEach((l) => (l.glass = names.includes(l.name)));

const variants = {
  "1-flat": (d) => d,
  "2-glass-lamp": (d) => { glass(d, ["lamp"]); d.groups[0].specular = true; },
  "3-glass-all": (d) => { glass(d, ["cat", "lamp"]); d.groups[0].specular = true; },
  "4-glass-all-shadow": (d) => { glass(d, ["cat", "lamp"]); d.groups[0].specular = true; d.groups[0].shadow = { kind: "neutral", opacity: 0.5 }; },
  "5-glass-all-translucent": (d) => { glass(d, ["cat", "lamp"]); d.groups[0].specular = true; d.groups[0].shadow = { kind: "neutral", opacity: 0.5 }; d.groups[0].translucency = { enabled: true, value: 0.5 }; },
  "6-flat-shadow": (d) => { d.groups[0].shadow = { kind: "neutral", opacity: 0.5 }; },
};
for (const [name, change] of Object.entries(variants)) {
  const dir = join(out, `${name}.icon`);
  mkdirSync(dir, { recursive: true });
  cpSync(join(base, "Assets"), join(dir, "Assets"), { recursive: true });
  const doc = json();
  change(doc);
  writeFileSync(join(dir, "icon.json"), JSON.stringify(doc, null, 2));
}
console.log(Object.keys(variants).join("\n"));
