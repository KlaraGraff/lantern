import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

/**
 * Confirm dialogs are handed inline arrow callbacks, so every re-render of the
 * parent gives them a new `onEscape`. Focus must land once, when the dialog
 * opens — not every time the parent renders and yanks it back to the first
 * button. Run against the real hook with a minimal React stand-in that keeps
 * refs and re-runs an effect only when its dependencies change.
 */
const bundle = await build({ entryPoints: ["src/components/use-modal-keys.ts"], bundle: true, write: false, format: "cjs", platform: "node",
  plugins: [{ name: "boundaries", setup(builder) {
    builder.onResolve({ filter: /^react$|focus-trap|\/presence$/ }, ({ path }) => ({ path, namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: path === "react"
      ? "export const useRef = (v) => globalThis.host.useRef(v); export const useEffect = (fn, deps) => globalThis.host.useEffect(fn, deps);"
      : path.endsWith("presence")
        ? "export const usePresenceState = () => globalThis.host.presence ?? 'open';"
        : "export const focusFirstElement = (c) => globalThis.host.focused.push(c); export const trapTabKey = () => {};" }));
  } }],
});

function renderer() {
  const refs: { current: unknown }[] = []; const effects: { deps?: unknown[]; cleanup?: (() => void) | void }[] = [];
  let refIndex = 0; let effectIndex = 0;
  const listeners = new Set<(event: any) => void>();
  const host = {
    focused: [] as unknown[],
    presence: "open" as "open" | "closing",
    useRef(initial: unknown) { refs[refIndex] ??= { current: initial }; return refs[refIndex++]; },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const index = effectIndex++; const previous = effects[index];
      const changed = !previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps![i]));
      if (!changed) return;
      pending.push(() => { previous?.cleanup?.(); effects[index] = { deps, cleanup: fn() }; });
    },
  };
  let pending: (() => void)[] = [];
  const module = { exports: {} as { useModalKeys: (...args: any[]) => void } };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, host,
    document: { addEventListener: (_: string, fn: any) => listeners.add(fn), removeEventListener: (_: string, fn: any) => listeners.delete(fn) } });
  const render = (...args: any[]) => {
    refIndex = 0; effectIndex = 0; pending = [];
    module.exports.useModalKeys(...args);
    for (const run of pending) run();
  };
  const press = (key: string) => { for (const fn of [...listeners]) fn({ key, preventDefault() {}, stopPropagation() {} }); };
  return { host, render, press };
}

test("focus lands once on open, not on every re-render with a new callback", () => {
  const r = renderer(); const dialog = { current: "dialog" };
  r.render(dialog, () => {});
  r.render(dialog, () => {});
  r.render(dialog, () => {});
  assert.equal(r.host.focused.length, 1);
});

test("Escape calls the latest callback", () => {
  const r = renderer(); const dialog = { current: "dialog" }; const calls: string[] = [];
  r.render(dialog, () => calls.push("first"));
  r.render(dialog, () => calls.push("second"));
  r.press("Escape");
  assert.deepEqual(calls, ["second"]);
});

test("an inactive layer neither takes focus nor answers Escape", () => {
  const r = renderer(); const dialog = { current: "dialog" }; const calls: string[] = [];
  r.render(dialog, () => calls.push("esc"), { active: false });
  r.press("Escape");
  assert.equal(r.host.focused.length, 0);
  assert.equal(calls.length, 0);
  r.render(dialog, () => calls.push("esc"), { active: true });
  assert.equal(r.host.focused.length, 1);
});

test("a layer on its way out lets go of Escape as soon as it starts closing", () => {
  const r = renderer(); const dialog = { current: "dialog" }; const calls: string[] = [];
  r.render(dialog, () => calls.push("esc"));
  r.host.presence = "closing";
  r.render(dialog, () => calls.push("esc"));
  r.press("Escape");
  assert.equal(calls.length, 0);
});

test("the dialogs that took inline callbacks go through the shared shell, and it through the hook", async () => {
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync("src/components/ui/Dialog.tsx", "utf8"), /useModalKeys\(/);
  for (const file of ["src/components/settings/ConfirmDialog.tsx", "src/components/settings/DensityHelpDialog.tsx", "src/components/McpApprovalDialog.tsx"]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /from "\.{1,2}\/(?:ui\/)?Dialog"|from "\.\/ui\/Dialog"/, file);
    assert.doesNotMatch(source, /focusFirstElement\(/, file);
  }
});
