#!/usr/bin/env node
// Writes a Tauri config overlay for the Windows auto-update check.
//
//   node scripts/e2e-updater-config.mjs <version> <public-key-file> <out.json>
//
// The overlay changes only what the test needs, so the same build steps give an
// "old" and a "new" app: the version, the updater's key and endpoint (a local
// server and a throwaway key, never the release key or the real feed), and a
// DevTools port for the window so the test can drive the real WebView2.
import { readFileSync, writeFileSync } from "node:fs";

const [version, keyFile, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: e2e-updater-config.mjs <version> <public-key-file> <out.json>");
  process.exit(2);
}
const base = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const windows = base.app.windows.map((window) => ({
  ...window,
  additionalBrowserArgs:
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9222",
}));
const overlay = {
  version,
  app: { windows },
  bundle: { createUpdaterArtifacts: true, targets: ["nsis"] },
  plugins: {
    updater: {
      pubkey: readFileSync(keyFile, "utf8").trim(),
      endpoints: ["http://127.0.0.1:8787/latest.json"],
      dangerousInsecureTransportProtocol: true,
    },
  },
};
writeFileSync(out, JSON.stringify(overlay, null, 2));
