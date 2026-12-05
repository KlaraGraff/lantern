#!/usr/bin/env node
// CI-only: puts the dock-morph driver into a built frontend, set to run by
// itself, for the macOS check (WKWebView has no DevTools port to evaluate
// it over). e2e-dock-morph.yml runs this as the debug build's
// `beforeBuildCommand`, after `npm run build`; nothing is committed and a
// release build never carries it.
//
//   node scripts/e2e-dock-morph-inject.mjs [dist-dir] [--no-link]
//
// --no-link copies the files but leaves index.html alone: the one-build
// macOS batch (e2e-mac-windows.yml) loads them through scripts/e2e-select-inject.mjs.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const link = !args.includes("--no-link");
const dist = resolve(args.find((arg) => !arg.startsWith("--")) ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(dist, "e2e-dock-auto.js"), "window.__LANTERN_DOCK_E2E_AUTO = true;\n");
copyFileSync(join(here, "e2e-dock-morph-driver.js"), join(dist, "e2e-dock-morph-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (link && !html.includes("e2e-dock-morph-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-dock-auto.js"></script><script src="/e2e-dock-morph-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: dock-morph driver injected into ${index}`);
