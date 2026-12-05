#!/usr/bin/env node
// CI-only: puts the pregloss driver into a built frontend, set to run by
// itself, for the macOS check (WKWebView has no DevTools port to evaluate it
// over). e2e-pregloss.yml runs this as the debug build's `beforeBuildCommand`,
// after `npm run build`; nothing is committed and a release build never
// carries it.
//
//   node scripts/e2e-pregloss-inject.mjs [dist-dir] [--no-link]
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
const expected = JSON.parse(readFileSync(join(here, "../tests/fixtures/e2e/pregloss-answer.json"), "utf8")).items;
writeFileSync(join(dist, "e2e-pregloss-auto.js"), `window.__LANTERN_PREGLOSS_E2E = ${JSON.stringify({ auto: true, expected })};\n`);
copyFileSync(join(here, "e2e-pregloss-driver.js"), join(dist, "e2e-pregloss-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (link && !html.includes("e2e-pregloss-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-pregloss-auto.js"></script><script src="/e2e-pregloss-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: pregloss driver injected into ${index}`);
