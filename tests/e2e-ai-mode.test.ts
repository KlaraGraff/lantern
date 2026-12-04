import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// scripts/e2e-ai-mode.sh is the switch the macOS real-app checks
// (e2e-weave-macos.sh, e2e-pregloss-macos.sh) share: without
// LANTERN_E2E_ANTHROPIC_API_KEY a run is the simulated one it always was;
// with it, the relay to the real model answers instead, and the key must
// reach the relay and nothing else. A stub `node` on PATH stands in for
// both services and notes what it was started with.

const ROOT = resolve(import.meta.dirname, "..");
const KEY = "sk-test-mode-key-9876543210";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "e2e-ai-mode-"));
  const bin = join(dir, "bin");
  const out = join(dir, "out");
  const work = join(dir, "work");
  for (const path of [bin, out, work]) mkdirSync(path);
  const calls = join(dir, "calls.log");
  // Notes the arguments, and only the length of any key it was given.
  writeFileSync(join(bin, "node"), `#!/bin/sh
{ echo "args: $*"; echo "key: \${#LANTERN_E2E_ANTHROPIC_API_KEY}"; } >>"${calls}"
`);
  chmodSync(join(bin, "node"), 0o755);
  return { dir, bin, out, work, calls };
}

function bash(script: string, box: ReturnType<typeof sandbox>, env: Record<string, string> = {}) {
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n. "${ROOT}/scripts/e2e-ai-mode.sh"\n${script}`], {
    env: { PATH: `${box.bin}:${process.env.PATH}`, HOME: box.dir, ...env },
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const START = `
e2e_ai_mode
e2e_ai_start "${ROOT}" 4891 "$OUT" "$WORK"
wait "$AI_PID"
echo "real=$E2E_REAL"
echo "phase=$(e2e_ai_phase commands::weave::tests::e2e_weave_phase)"
echo "deadline=$(e2e_ai_deadline 420)"
echo "inherited=$(env | grep -c '^LANTERN_E2E_ANTHROPIC_API_KEY=' || true)"
`;

test("without the key a run starts the stand-in service and seeds the simulated library", () => {
  const box = sandbox();
  try {
    const run = bash(START, box, { OUT: box.out, WORK: box.work });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^real=0$/m);
    assert.match(run.stdout, /^phase=commands::weave::tests::e2e_weave_phase$/m);
    assert.match(run.stdout, /^deadline=420$/m);
    const calls = readFileSync(box.calls, "utf8");
    assert.match(calls, /args: .*scripts\/e2e-fake-ai\.mjs 4891 .*\/out\/fake-ai-requests\.log/);
    assert.match(calls, /key: 0/);
    assert.doesNotMatch(calls, /e2e-real-ai-relay/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("with the key only the relay gets it, and the real seeding phase runs", () => {
  const box = sandbox();
  try {
    const run = bash(START, box, { OUT: box.out, WORK: box.work, LANTERN_E2E_ANTHROPIC_API_KEY: KEY });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^real=1$/m);
    assert.match(run.stdout, /^phase=commands::weave::tests::e2e_weave_real_phase$/m);
    assert.match(run.stdout, /^deadline=1260$/m);
    // Unset for everything started after the switch: seeding, the app.
    assert.match(run.stdout, /^inherited=0$/m);
    const calls = readFileSync(box.calls, "utf8");
    assert.match(calls, /args: .*scripts\/e2e-real-ai-relay\.mjs 4891 .*\/out\/relay-requests\.log/);
    // In the relay's environment, never on its command line.
    assert.match(calls, new RegExp(`key: ${KEY.length}`));
    assert.equal(calls.includes(KEY), false);
    assert.equal(`${run.stdout}${run.stderr}`.includes(KEY), false);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const FINISH = `
e2e_ai_mode
status=0
e2e_ai_finish "$OUT" "$WORK" || status=$?
echo "status=$status"
`;

test("a real-model run deletes its work dir and fails, naming the file, if the key is in the out dir", () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.out, "report.json"), '{"checks":{"pass":true}}');
    writeFileSync(join(box.work, "app.out"), "anything");
    let run = bash(FINISH, box, { OUT: box.out, WORK: box.work, LANTERN_E2E_ANTHROPIC_API_KEY: KEY });
    assert.match(run.stdout, /^status=0$/m, run.stderr);
    assert.match(run.stdout, /key check passed/);
    assert.equal(existsSync(box.work), false);

    mkdirSync(box.work);
    writeFileSync(join(box.out, "macos-lantern-log.txt"), `request with x-api-key: ${KEY}\n`);
    run = bash(FINISH, box, { OUT: box.out, WORK: box.work, LANTERN_E2E_ANTHROPIC_API_KEY: KEY });
    assert.match(run.stdout, /^status=1$/m);
    assert.match(run.stderr, /the API key appears in these files/);
    assert.match(run.stderr, /macos-lantern-log\.txt/);
    assert.doesNotMatch(run.stderr, /report\.json/);
    assert.equal(`${run.stdout}${run.stderr}`.includes(KEY), false);
    assert.equal(existsSync(box.work), false);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("a simulated run keeps its work dir and skips the key check", () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.work, "app.out"), "anything");
    const run = bash(FINISH, box, { OUT: box.out, WORK: box.work });
    assert.match(run.stdout, /^status=0$/m, run.stderr);
    assert.doesNotMatch(run.stdout, /key check/);
    assert.equal(existsSync(join(box.work, "app.out")), true);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// A real-model screenshot takes the app's window by its window number
// (screencapture -l), never a rectangle of the screen: a rectangle also
// takes whatever window covers the app at that moment.
function shotStubs(box: ReturnType<typeof sandbox>, windowId: string) {
  const shots = join(box.dir, "shots.log");
  rmSync(shots, { force: true });
  writeFileSync(join(box.bin, "osascript"), `#!/bin/sh\nprintf '%s' '${windowId}'\n`);
  writeFileSync(join(box.bin, "screencapture"), `#!/bin/sh\necho "$*" >>"${shots}"\n`);
  chmodSync(join(box.bin, "osascript"), 0o755);
  chmodSync(join(box.bin, "screencapture"), 0o755);
  return shots;
}

const SHOT = `
e2e_ai_mode
status=0
e2e_ai_shot "$OUT/macos-card.png" 4242 || status=$?
echo "status=$status"
`;

test("a real-model screenshot takes the app's window by number, not a piece of the screen", () => {
  const box = sandbox();
  try {
    const shots = shotStubs(box, "8123");
    const run = bash(SHOT, box, { OUT: box.out, LANTERN_E2E_ANTHROPIC_API_KEY: KEY });
    assert.match(run.stdout, /^status=0$/m, run.stderr);
    const args = readFileSync(shots, "utf8").trim();
    assert.match(args, /(^| )-l8123( |$)/);
    assert.doesNotMatch(args, /(^| )-R( |$)/);
    assert.match(args, /\/out\/macos-card\.png$/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("a real-model screenshot with no app window takes no picture at all", () => {
  const box = sandbox();
  try {
    for (const id of ["", "missing value"]) {
      const shots = shotStubs(box, id);
      const run = bash(SHOT, box, { OUT: box.out, LANTERN_E2E_ANTHROPIC_API_KEY: KEY });
      assert.match(run.stdout, /^status=1$/m, run.stderr);
      assert.match(run.stdout, /no app window to take for macos-card\.png/);
      assert.equal(existsSync(shots), false);
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("a simulated run's screenshot is the whole screen, as before", () => {
  const box = sandbox();
  try {
    const shots = shotStubs(box, "8123");
    const run = bash(SHOT, box, { OUT: box.out });
    assert.match(run.stdout, /^status=0$/m, run.stderr);
    assert.equal(readFileSync(shots, "utf8").trim(), `-x ${box.out}/macos-card.png`);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
