#!/usr/bin/env node
// CI-only: puts the iOS smoke driver into a built frontend, set to run by
// itself (WKWebView on iOS has no DevTools port to drive it over).
// e2e-ios-sim.yml runs this as the Simulator build's `beforeBuildCommand`,
// after `npm run build`; nothing is committed and a release build never
// carries it.
//
//   node scripts/e2e-ios-smoke-inject.mjs [dist-dir]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(dist, "e2e-ios-auto.js"), "window.__LANTERN_IOS_SMOKE_AUTO = true;\n");
copyFileSync(join(here, "e2e-ios-smoke-driver.js"), join(dist, "e2e-ios-smoke-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-ios-smoke-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-ios-auto.js"></script><script src="/e2e-ios-smoke-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: iOS smoke driver injected into ${index}`);
