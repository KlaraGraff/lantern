#!/usr/bin/env node
// Real-app check of the automatic update on Windows: an installed old Lantern
// finds, downloads, verifies and installs a newer one from a local update feed,
// restarts into it, and then reports it is up to date.
//
//   node scripts/e2e-updater.mjs <old-setup.exe> <new-setup.exe> <new-setup.exe.sig> <old-version> <new-version>
//
// Both setups are debug builds made by .github/workflows/e2e-updater-windows.yml
// with a throwaway signing key and an updater endpoint of http://127.0.0.1:8787
// (scripts/e2e-updater-config.mjs). Nothing here touches the real release feed.
// The update goes through the app's own commands (update_check, update_download,
// update_install — the ones the update toast calls), invoked from its WebView2
// over the DevTools protocol, and the real NSIS installer replaces the app.
// Run it on a runner only: it installs under %LOCALAPPDATA% and empties the
// app's data folder first.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { connect, dataDir, endApp, pageTarget, printLogs, readLog, sleep, startCount } from "./e2e-windows-lib.mjs";

const [oldSetup, newSetup, newSig, oldVersion, newVersion] = process.argv.slice(2);
if (!newVersion) {
  console.error("usage: e2e-updater.mjs <old-setup.exe> <new-setup.exe> <new-setup.exe.sig> <old-version> <new-version>");
  process.exit(2);
}
const PORT = 8787;
const installDir = join(process.env.LOCALAPPDATA, "Lantern");
const installedExe = join(installDir, "lantern.exe");
// The update staging folder is under Tauri's app data folder, which a debug
// build names with the same `-dev` identifier as its library
// (platform/open_files.rs, `context_for_this_build`).
const stagingDir = join(dataDir(), "updates");

function fail(message) {
  console.error(`e2e: FAILED: ${message}`);
  printLogs(80);
  endApp();
  process.exit(1);
}
const expect = (condition, message) => condition || fail(message);

// --- the local update feed -------------------------------------------------
const requests = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === "/latest.json") {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        version: newVersion,
        notes: "e2e update",
        pub_date: "2030-01-01T00:00:00Z",
        platforms: {
          "windows-x86_64": {
            signature: readFileSync(resolve(newSig), "utf8").trim(),
            url: `http://127.0.0.1:${PORT}/lantern-setup.exe`,
          },
        },
      }),
    );
  } else if (req.url === "/lantern-setup.exe") {
    res.setHeader("content-type", "application/octet-stream");
    res.end(readFileSync(resolve(newSetup)));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((listening) => server.listen(PORT, "127.0.0.1", listening));

const installedVersion = () => {
  if (!existsSync(installedExe)) return null;
  const run = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `(Get-Item '${installedExe}').VersionInfo.ProductVersion`],
    { encoding: "utf8" },
  );
  return run.stdout.trim() || null;
};

/** A DevTools connection to the freshly started app, once its frontend is up. */
async function attach() {
  const devtools = await connect((await pageTarget()).webSocketDebuggerUrl);
  for (let i = 0; i < 120; i += 1) {
    if (await devtools.evaluate("typeof window.__TAURI_INTERNALS__?.invoke === 'function'").catch(() => false)) {
      return devtools;
    }
    await sleep(500);
  }
  fail("the app's frontend never came up");
}
const invoke = (devtools, command) =>
  devtools.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)})`);

// --- install the old version ----------------------------------------------
endApp();
rmSync(dataDir(), { recursive: true, force: true });
rmSync(stagingDir, { recursive: true, force: true });
rmSync(installDir, { recursive: true, force: true });
console.log(`e2e: installing the old version ${oldVersion}`);
const setup = spawnSync(resolve(oldSetup), ["/S"], { stdio: "inherit" });
expect(setup.status === 0, `the old installer exited ${setup.status}`);
expect(installedVersion() === oldVersion, `installed version is ${installedVersion()}, wanted ${oldVersion}`);

// --- the old app finds, downloads and installs the new one -----------------
console.log("e2e: starting the installed old app");
const startsBefore = startCount();
spawn(installedExe, [], { stdio: "ignore", detached: true }).unref();
let devtools = await attach();
const shownVersion = await invoke(devtools, "plugin:app|version").catch(() => null);
console.log(`e2e: the app reports version ${shownVersion}`);
expect(shownVersion === oldVersion, `old app reports version ${shownVersion}`);

const status = await invoke(devtools, "update_check");
console.log("e2e: update_check", JSON.stringify(status));
expect(status.available === newVersion, `update_check offered ${status.available}, wanted ${newVersion}`);
expect(status.staged === false, "nothing should be staged before the download");

const staged = await invoke(devtools, "update_download");
expect(staged === newVersion, `update_download staged ${staged}`);
const pkg = join(stagingDir, `v${newVersion}.pkg`);
expect(existsSync(pkg), `staged package ${pkg} is missing`);
expect(statSync(pkg).size === statSync(resolve(newSetup)).size, "staged package differs in size from the served setup");
const again = await invoke(devtools, "update_check");
expect(again.staged === true, "the downloaded package did not verify as staged");
console.log("e2e: downloaded and verified");

// The installer replaces the app and the app exits at once, so this never answers.
console.log("e2e: installing the update");
void devtools.evaluate(`window.__TAURI_INTERNALS__.invoke("update_install"); 1`).catch(() => {});

let swapped = false;
for (let i = 0; i < 120 && !swapped; i += 1) {
  await sleep(2000);
  swapped = installedVersion() === newVersion;
}
expect(swapped, `the installed version is still ${installedVersion()} two minutes after update_install`);
console.log(`e2e: installed version is now ${newVersion}`);
devtools.close();

// --- the new app starts by itself ------------------------------------------
devtools = await attach();
const afterVersion = await invoke(devtools, "plugin:app|version").catch(() => null);
console.log(`e2e: restarted app reports version ${afterVersion}`);
expect(afterVersion === newVersion, `restarted app reports version ${afterVersion}`);
expect(startCount() >= startsBefore + 2, "the app did not log a second start after the update");
const upToDate = await invoke(devtools, "update_check");
expect(upToDate.available === null, `after the update the feed still offers ${upToDate.available}`);
const leftover = existsSync(stagingDir) ? readdirSync(stagingDir) : [];
expect(leftover.length === 0, `staging folder not emptied: ${leftover.join(", ")}`);
expect(requests.includes("/lantern-setup.exe"), "the setup was never fetched from the local feed");
const errors = readLog().split("\n").filter((line) => /panicked/i.test(line));
expect(errors.length === 0, `panics in the app log:\n${errors.join("\n")}`);

devtools.close();
endApp();
server.close();
console.log(`e2e: PASS — ${oldVersion} found, downloaded, verified and installed ${newVersion}, restarted, now up to date`);
process.exit(0);
