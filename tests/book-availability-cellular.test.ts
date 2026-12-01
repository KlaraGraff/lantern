import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

/**
 * D-016 on the ordinary open path. A book that is still in iCloud is polled by
 * `useBookAvailability`, and that poll is what starts the download — so it is
 * where the "ask before using cellular" gate has to be answered. Before this,
 * only the reader's open-failure path ever reached the gate; the poll fetched
 * the book silently.
 */
const bundle = await build({ entryPoints: ["src/pages/reader/useBookAvailability.ts"], bundle: true, write: false, format: "cjs", platform: "node",
  plugins: [{ name: "boundaries", setup(builder) {
    builder.onResolve({ filter: /^react$|hooks\/useBooks$/ }, ({ path }) => ({ path, namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: path === "react"
      ? "export const useState = (v) => globalThis.host.useState(v); export const useEffect = (fn) => globalThis.host.useEffect(fn); export const useCallback = (fn) => fn;"
      : "export const checkBookAvailable = (id) => globalThis.host.check(id); export const getBook = (id) => globalThis.host.getBook(id);" }));
  } }],
});

const settle = () => new Promise<void>((yes) => setImmediate(yes));
const CONSENT = "BOOK_DOWNLOAD_NEEDS_CELLULAR_CONSENT";

function run(answers: ("allow" | "deny")[], checks: (() => Promise<unknown>)[]) {
  const states: unknown[] = []; let effect: (() => unknown) | null = null; const asked: number[] = [];
  const host = {
    useState(initial: unknown) { return [initial, (value: unknown) => states.push(value)]; },
    useEffect(fn: () => unknown) { effect = fn; },
    check: () => (checks.shift() ?? (() => Promise.resolve({ available: false, status: "icloud_placeholder" })))(),
    getBook: async (id: string) => ({ id, available: true }),
  };
  const module = { exports: {} as { useBookAvailability: (...args: any[]) => unknown } };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, host, setTimeout: (fn: () => void) => setImmediate(fn), Date });
  const requestConsent = async () => { asked.push(1); return answers.shift() ?? "deny"; };
  module.exports.useBookAvailability({ id: "b", available: false }, () => {}, requestConsent);
  const cleanup = (effect as unknown as () => () => void)();
  return { states, asked, cleanup };
}

test("on cellular with no answer yet, the poll asks before anything downloads; allow carries on", async () => {
  const h = run(["allow"], [
    () => Promise.reject(CONSENT),
    () => Promise.resolve({ available: true, status: "available" }),
  ]);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.states.at(-1), null, "opened once the file arrived");
});

test("deny stops the wait and says why, instead of spinning on 'downloading'", async () => {
  const h = run(["deny"], [() => Promise.reject(CONSENT)]);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.states.at(-1), "cellular_denied");
});

test("any other failure is still an error", async () => {
  const h = run([], [() => Promise.reject("disk")]);
  for (let i = 0; i < 3; i++) await settle();
  assert.equal(h.asked.length, 0);
  assert.equal(h.states.at(-1), "error");
});
