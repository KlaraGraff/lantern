#!/usr/bin/env node
// Record the sync files this build writes, as the sample for one released
// version. The sample-compat test (`compat_tests::every_recorded_version_still_reads`)
// replays every version under src-tauri/tests/fixtures/sync-compat/ at the
// current readers, so a later build that can no longer read what this one
// wrote fails CI.
//
//   node scripts/write-sync-compat-fixture.mjs <version> <out-dir>
//   node scripts/write-sync-compat-fixture.mjs 4.0.0 src-tauri/tests/fixtures/sync-compat/v4.0.0
//
// Deterministic: a fixed device id, timestamps and ULIDs (see
// src-tauri/src/sync/compat_fixture.rs), so running it twice on the same code
// gives the same bytes. The release flow runs it for the version being tagged
// and commits the directory.

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [version, outArg] = process.argv.slice(2);
if (!version || !outArg || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: node scripts/write-sync-compat-fixture.mjs <version> <out-dir>");
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(outArg);

// Start clean so a file the generator no longer writes does not linger.
if (existsSync(out)) rmSync(out, { recursive: true });
mkdirSync(out, { recursive: true });

const result = spawnSync(
  "cargo",
  [
    "test",
    "--manifest-path",
    resolve(root, "src-tauri/Cargo.toml"),
    "--lib",
    "sync::compat_fixture::write_sync_compat_fixture",
    "--",
    "--ignored",
    "--exact",
    "--nocapture",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      SYNC_COMPAT_FIXTURE_VERSION: version,
      SYNC_COMPAT_FIXTURE_OUT: out,
    },
  },
);
if (result.status !== 0) {
  console.error(`write-sync-compat-fixture: the generator failed (exit ${result.status})`);
  process.exit(result.status ?? 1);
}
console.log(`write-sync-compat-fixture: wrote the v${version} sample to ${out}`);
