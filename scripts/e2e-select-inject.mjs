#!/usr/bin/env node
// CI-only: one macOS debug build for every window check of a batch
// (.github/workflows/e2e-mac-windows.yml). The dock-morph, pregloss and weave
// drivers are copied into the built frontend with `--no-link`; this adds
// e2e-select.js, which asks the app for the setting `e2e_driver` and loads
// only that driver (and its config). Each driver's macOS script writes the
// setting into its throwaway library before the app starts; the checks that
// need no driver (images, pages, window chrome) leave it unset, and nothing
// loads.
//
// The frontend goes into the Rust binary at compile time, so without this
// every driver meant its own full build of the app.
//
//   npm run build && node scripts/e2e-dock-morph-inject.mjs --no-link \
//     && node scripts/e2e-pregloss-inject.mjs --no-link \
//     && node scripts/e2e-weave-inject.mjs --no-link \
//     && node scripts/e2e-select-inject.mjs [dist-dir]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "dist");
// The files each driver's own inject script writes, in load order.
const drivers = {
  "dock-morph": ["e2e-dock-auto.js", "e2e-dock-morph-driver.js"],
  pregloss: ["e2e-pregloss-auto.js", "e2e-pregloss-driver.js"],
  weave: ["e2e-weave-auto.js", "e2e-weave-driver.js"],
};
for (const file of Object.values(drivers).flat()) {
  if (!existsSync(join(dist, file))) throw new Error(`e2e: ${file} is missing; run the driver's inject script with --no-link first`);
}

const select = `(async () => {
  const drivers = ${JSON.stringify(drivers)};
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  for (let i = 0; i < 200 && !window.__TAURI_INTERNALS__; i++) await sleep(50);
  const which = await window.__TAURI_INTERNALS__.invoke("get_setting", { key: "e2e_driver" }).catch(() => null);
  for (const file of drivers[which] ?? []) {
    await new Promise((done, fail) => {
      const script = document.createElement("script");
      script.src = "/" + file;
      script.onload = done;
      script.onerror = () => fail(new Error("e2e: could not load " + file));
      document.head.appendChild(script);
    });
  }
})();
`;
writeFileSync(join(dist, "e2e-select.js"), select);
const index = join(dist, "index.html");
const html = readFileSync(index, "utf8");
if (!html.includes("e2e-select.js")) {
  // External file, not inline code: the app's CSP allows only 'self' scripts.
  writeFileSync(index, html.replace("</head>", '<script src="/e2e-select.js"></script></head>'));
}
console.log(`e2e: driver selector injected into ${index}`);
