#!/usr/bin/env node
// CI-only: puts the window-zoom driver into a built frontend, set to run by
// itself, for the macOS check (WKWebView has no DevTools port to evaluate it
// over). e2e-window-zoom.yml runs this as the debug build's
// `beforeBuildCommand`, after `npm run build`; nothing is committed and a
// release build never carries it.
//
//   node scripts/e2e-window-zoom-inject.mjs [dist-dir]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(dist, "e2e-zoom-auto.js"), "window.__LANTERN_ZOOM_E2E_AUTO = true;\n");
copyFileSync(join(here, "e2e-window-zoom-driver.js"), join(dist, "e2e-window-zoom-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-window-zoom-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-zoom-auto.js"></script><script src="/e2e-window-zoom-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: window-zoom driver injected into ${index}`);
