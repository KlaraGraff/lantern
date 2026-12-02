#!/usr/bin/env node
// CI-only: puts the UI latency driver into a built frontend, set to run by
// itself (scripts/e2e-ui-latency-driver.js). e2e-ui-latency.yml runs this as
// the debug build's `beforeBuildCommand`, after `npm run build`; nothing is
// committed and a release build never carries it.
//
//   node scripts/e2e-ui-latency-inject.mjs [dist-dir]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? "dist");
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(dist, "e2e-ui-latency-auto.js"), `window.__LANTERN_LATENCY_E2E = ${JSON.stringify({ idleMs: 10_000 })};\n`);
copyFileSync(join(here, "e2e-ui-latency-driver.js"), join(dist, "e2e-ui-latency-driver.js"));
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-ui-latency-driver.js")) {
  // External files, not inline code: the app's CSP allows only 'self' scripts.
  const tags = '<script src="/e2e-ui-latency-auto.js"></script><script src="/e2e-ui-latency-driver.js"></script>';
  writeFileSync(index, html.replace("</head>", `${tags}</head>`));
}
console.log(`e2e: UI latency driver injected into ${index}`);
