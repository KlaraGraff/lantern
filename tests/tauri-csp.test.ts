import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The packaged app never talks to the Vite dev server, so its policy must not
// let a page reach that port (audit 2026-12-05, item 18). `devCsp` is the
// policy `tauri dev` picks: the same one plus the dev server and its
// hot-reload socket. docs/guide/security.md says why and how to check a change.
const config = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const { csp, devCsp } = config.app.security as { csp: string; devCsp: string };
const devServer = new URL(config.build.devUrl as string);
const DEV_SERVER_SOURCES = [`http://${devServer.host}`, `ws://${devServer.host}`];

function directives(policy: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) map.set(name, sources);
  }
  return map;
}

test("the packaged app's CSP does not allow the dev server", () => {
  assert.doesNotMatch(csp, new RegExp(devServer.host.replace(".", "\\.")));
});

test("devCsp is the packaged policy plus the dev server and its hot-reload socket", () => {
  const expected = directives(csp);
  expected.set("connect-src", [...(expected.get("connect-src") ?? []), ...DEV_SERVER_SOURCES]);
  assert.deepEqual(directives(devCsp), expected);
});
