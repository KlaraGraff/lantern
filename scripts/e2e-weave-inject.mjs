#!/usr/bin/env node
// CI-only: puts the weave driver into a built frontend, set to run by
// itself, for the macOS check (WKWebView has no DevTools port to evaluate it
// over). e2e-weave.yml runs this as the debug build's `beforeBuildCommand`,
// after `npm run build`; nothing is committed and a release build never
// carries it.
//
//   node scripts/e2e-weave-inject.mjs [dist-dir] [--no-link]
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
const expected = JSON.parse(readFileSync(join(here, "../tests/fixtures/e2e/weave-answer.json"), "utf8")).items;
// The words `e2e_weave_phase` puts in the vocabulary book.
const vocab = ["envelope"];
writeFileSync(join(dist, "e2e-weave-auto.js"), `window.__LANTERN_WEAVE_E2E = ${JSON.stringify({ auto: true, expected, vocab })};\n`);
copyFileSync(join(here, "e2e-weave-driver.js"), join(dist, "e2e-weave-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (link && !html.includes("e2e-weave-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-weave-auto.js"></script><script src="/e2e-weave-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: weave driver injected into ${index}`);
