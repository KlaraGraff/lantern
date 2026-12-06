#!/usr/bin/env node
// CI-only: puts the open-with driver into a built frontend for the macOS
// check (WKWebView has no DevTools port to run it over). e2e-open-with.yml
// runs this as the debug build's `beforeBuildCommand`, after `npm run build`;
// nothing is committed and a release build never carries it. The driver
// idles unless the library's setting `e2e_open_with` is `run`.
//
//   node scripts/e2e-open-with-inject.mjs [dist-dir]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
copyFileSync(join(here, "e2e-open-with-driver.js"), join(dist, "e2e-open-with-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-open-with-driver.js")) {
  // An external file, not inline code: the app's CSP allows only 'self' scripts.
  writeFileSync(index, html.replace("</head>", '<script src="/e2e-open-with-driver.js"></script></head>'));
}
console.log(`e2e: open-with driver injected into ${index}`);
