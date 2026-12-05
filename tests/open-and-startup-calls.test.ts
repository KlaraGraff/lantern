import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

// Opening a book and starting the app (docs/reviews/archive/performance-architecture-review-2026-12-02.md,
// step 7): settings reads issued together share one backend call, and the reader's open
// breadcrumbs reach the log in one batch instead of one call per line.

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>((yes) => setImmediate(yes));

async function bundle(entry: string, mocks: Record<string, string>) {
  const result = await build({ entryPoints: [entry], bundle: true, write: false, format: "cjs", platform: "node",
    define: { "import.meta.env.DEV": "false" },
    plugins: [{ name: "mocks", setup(builder) {
      const filter = new RegExp(Object.keys(mocks).join("|"));
      builder.onResolve({ filter }, ({ path }) => ({ path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
        const key = Object.keys(mocks).find((pattern) => new RegExp(pattern).test(path))!;
        return { contents: mocks[key] };
      });
    } }],
  });
  return result.outputFiles[0].text;
}

const settingsSource = await bundle("src/hooks/useSettings.ts", {
  "^react$": "export const {useState,useRef,useCallback,useEffect} = globalThis.host;",
  "^@tauri-apps/api/core$": "export const invoke = (...args) => globalThis.host.invoke(...args);",
  "settings-events\\.ts$": `export const notifySettingsChanged = async () => {};
    export const listenForSettingsChanged = async (handler) => { globalThis.host.listeners.push(handler); return () => {}; };
    export const applySettingsChange = (current, values) => ({ ...current, ...values });`,
});

function loadSettings() {
  const reads: ReturnType<typeof deferred<Record<string, string>>>[] = [];
  const writes: string[] = [];
  const listeners: ((values: Record<string, string>) => void)[] = [];
  const effects: (() => void)[] = [];
  const states: unknown[] = [];
  const module = { exports: {} as {
    getAllSettings(): Promise<Record<string, string>>;
    getSetting(key: string): Promise<string | null>;
    useSettings(): { settings: Record<string, string>; save(key: string, value: string): Promise<void> };
  } };
  runInNewContext(settingsSource, { module, exports: module.exports, console,
    host: {
      listeners,
      invoke(command: string) {
        if (command === "get_all_settings") { const read = deferred<Record<string, string>>(); reads.push(read); return read.promise; }
        writes.push(command); return Promise.resolve();
      },
      useState<T>(initial: T) { const index = states.length; states.push(initial); return [initial, (value: T | ((previous: T) => T)) => { states[index] = typeof value === "function" ? (value as (previous: T) => T)(states[index] as T) : value; }]; },
      useRef: <T>(current: T) => ({ current }), useCallback: <T>(fn: T) => fn, useEffect(effect: () => void) { effects.push(effect); },
    },
  });
  return { api: module.exports, reads, writes, listeners, effects, states };
}

test("settings reads issued together share one backend call; the next read asks again", async () => {
  const { api, reads } = loadSettings();
  const a = api.getAllSettings(); const b = api.getAllSettings(); const language = api.getSetting("language");
  assert.equal(reads.length, 1);
  reads[0].resolve({ language: "zh", theme: "dark" });
  assert.deepEqual(await a, { language: "zh", theme: "dark" });
  assert.deepEqual(await b, { language: "zh", theme: "dark" });
  assert.equal(await language, "zh");
  await settle();
  const later = api.getAllSettings();
  assert.equal(reads.length, 2, "nothing is kept once the read lands");
  reads[1].resolve({}); assert.equal(await api.getSetting("missing").catch(() => "x"), null); await later;
});

test("a change broadcast or a write drops the read in flight", async () => {
  const { api, reads, listeners, effects, states } = loadSettings();
  void api.getAllSettings(); await settle();
  assert.equal(listeners.length, 1);
  listeners[0]({ theme: "light" });
  void api.getAllSettings();
  assert.equal(reads.length, 2, "a read that started before the change is not joined");
  const hook = api.useSettings();
  await hook.save("theme", "dark");
  void api.getAllSettings();
  assert.equal(reads.length, 3, "a write through useSettings drops the shared read too");
  // An open reader (any useSettings consumer) takes the broadcast value at once.
  for (const effect of effects) effect();
  await settle();
  listeners[listeners.length - 1]({ font_size: "20" });
  assert.equal((states[0] as Record<string, string>).font_size, "20");
});

const diagnosticsSource = await bundle("src/utils/readerDiagnostics.ts", {
  "^@tauri-apps/api/core$": "export const invoke = (...args) => globalThis.host.invoke(...args);",
});

function loadDiagnostics() {
  const sent: string[] = [];
  const timers: (() => void)[] = [];
  const windowListeners: Record<string, () => void> = {};
  const module = { exports: {} as { logReaderDiagnostic(scope: string, detail?: unknown): void } };
  runInNewContext(diagnosticsSource, { module, exports: module.exports, console, performance,
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; }, clearTimeout() {},
    window: { addEventListener: (type: string, fn: () => void) => { windowListeners[type] = fn; } },
    document: { addEventListener() {}, visibilityState: "visible" },
    host: { invoke(_command: string, args: { message: string }) { sent.push(args.message); return Promise.resolve(); } },
  });
  return { log: module.exports.logReaderDiagnostic, sent, timers, windowListeners };
}

test("an open's breadcrumbs reach the log in one call, in order, when the open ends", () => {
  const { log, sent } = loadDiagnostics();
  log("reader.open.start", "format=epub");
  log("reader.env", "{}");
  log("reader.open.fetch-done", "status=200");
  assert.equal(sent.length, 0);
  log("reader.open.ready");
  assert.equal(sent.length, 1);
  const lines = sent[0].split("\n");
  assert.deepEqual(lines.map((line) => line.split(/ \|| @/)[0]), ["reader.open.start", "reader.env", "reader.open.fetch-done", "reader.open.ready"]);
  assert.match(lines[0], / @\d+ms$/, "a held line keeps its own time");
});

test("faults go out at once with what waited before them; a stalled open still flushes", () => {
  const { log, sent, timers, windowListeners } = loadDiagnostics();
  log("reader.open.start");
  log("ui.boundary.region", "TypeError: x");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^ui\.boundary\.region \| TypeError: x$/m);
  log("reader.open.fetch-start");
  assert.equal(sent.length, 1);
  timers[timers.length - 1]();
  assert.equal(sent.length, 2, "the timer sends a stalled open's trail");
  log("reader.open.init-start");
  windowListeners.pagehide();
  assert.equal(sent.length, 3, "closing the page sends what is waiting");
});

test("a batch never passes the backend's 4,096-character message limit", () => {
  const { log, sent } = loadDiagnostics();
  for (let i = 0; i < 6; i += 1) log("reader.open.fetch-start", "x".repeat(1_500));
  log("reader.open.ready");
  assert.ok(sent.length >= 3);
  for (const message of sent) assert.ok(message.length <= 4_096);
  assert.equal(sent.join("\n").split("\n").length, 7);
});
