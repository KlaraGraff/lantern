import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { backdropCloses } from "../src/components/ui/dialog-backdrop.ts";

/**
 * Escape belongs to the topmost layer only (docs/design/ui.md, «Dialogs»):
 * a confirm over settings, a dropdown inside a dialog. Run against the real
 * module with a stand-in `document` that keeps its capture listeners.
 */
const bundle = await build({ entryPoints: ["src/components/layer-stack.ts"], bundle: true, write: false, format: "cjs", platform: "node" });

function stack() {
  const listeners = new Set<(event: any) => void>();
  const module = { exports: {} as typeof import("../src/components/layer-stack.ts") };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    document: {
      addEventListener: (_: string, fn: any) => listeners.add(fn),
      removeEventListener: (_: string, fn: any) => listeners.delete(fn),
    },
  });
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    const event = { key, stopped: false, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
    for (const fn of [...listeners]) fn(event);
    return event;
  };
  return { api: module.exports, press, listeners };
}

test("Escape closes only the topmost layer, then the one under it", () => {
  const { api, press } = stack();
  const closed: string[] = [];
  const popSettings = api.pushKeyLayer({ onEscape: () => closed.push("settings dialog") });
  const popConfirm = api.pushKeyLayer({ onEscape: () => closed.push("confirm") });
  press("Escape");
  assert.deepEqual(closed, ["confirm"]);
  popConfirm();
  press("Escape");
  assert.deepEqual(closed, ["confirm", "settings dialog"]);
  popSettings();
});

test("Escape is swallowed, so a surface listening on document below never sees it", () => {
  const { api, press } = stack();
  api.pushKeyLayer({ onEscape: () => {} });
  const event = press("Escape");
  assert.equal(event.stopped, true);
  assert.equal(event.prevented, true);
});

test("a dropdown opened inside a dialog takes Escape before the dialog", () => {
  const { api, press } = stack();
  const closed: string[] = [];
  api.pushKeyLayer({ onEscape: () => closed.push("dialog") });
  const popMenu = api.pushKeyLayer({ onEscape: () => closed.push("menu") });
  press("Escape");
  popMenu();
  assert.deepEqual(closed, ["menu"]);
});

test("a layer closing out of order leaves the rest in order", () => {
  const { api, press } = stack();
  const closed: string[] = [];
  const popA = api.pushKeyLayer({ onEscape: () => closed.push("a") });
  api.pushKeyLayer({ onEscape: () => closed.push("b") });
  popA();
  press("Escape");
  assert.deepEqual(closed, ["b"]);
  assert.equal(api.keyLayerDepth(), 1);
});

test("Tab goes to the top layer's trap only", () => {
  const { api, press } = stack();
  const tabbed: string[] = [];
  api.pushKeyLayer({ onEscape: () => {}, onTab: () => tabbed.push("under") });
  api.pushKeyLayer({ onEscape: () => {}, onTab: () => tabbed.push("top") });
  press("Tab");
  assert.deepEqual(tabbed, ["top"]);
});

test("Escape that ends an IME composition is left to the input method", () => {
  const { api, press } = stack();
  let closed = 0;
  api.pushKeyLayer({ onEscape: () => closed++ });
  const event = press("Escape", { isComposing: true });
  assert.equal(closed, 0);
  assert.equal(event.stopped, false);
});

test("the listener comes off when the last layer closes", () => {
  const { api, listeners } = stack();
  const pop = api.pushKeyLayer({ onEscape: () => {} });
  assert.equal(listeners.size, 1);
  pop();
  assert.equal(listeners.size, 0);
});

test("a backdrop press closes a dialog, unless the form was changed or work is running", () => {
  assert.equal(backdropCloses({ onBackdrop: true, dirty: false, dismissible: true }), true);
  assert.equal(backdropCloses({ onBackdrop: true, dirty: true, dismissible: true }), false);
  assert.equal(backdropCloses({ onBackdrop: true, dirty: false, dismissible: false }), false);
  // A press that started inside the panel is not a backdrop press.
  assert.equal(backdropCloses({ onBackdrop: false, dirty: false, dismissible: true }), false);
});

test("dialogs are mounted inside <Presence>, so they leave with the exit before unmounting", () => {
  // A dialog mounted with a bare `open && <X/>` is gone the frame it closes.
  const callers: Record<string, string[]> = {
    "src/components/ProfileContent.tsx": ["HardLimitDialog", "DeleteCardDialog", "DeleteAllDialog"],
    "src/components/settings/LibrarySyncSettings.tsx": ["ConfirmDialog", "Dialog"],
    "src/components/DictionaryContent.tsx": ["Dialog", "ConfirmDialog"],
    "src/components/BookGrid.tsx": ["DeleteBookDialog", "EditMetadataModal", "IndexManagerModal"],
    "src/components/BookList.tsx": ["DeleteBookDialog", "EditMetadataModal", "IndexManagerModal"],
    "src/components/settings/GeneralSettings.tsx": ["ResetDataDialog"],
    "src/components/settings/LearningSettings.tsx": ["ClearVocabProfileDialog"],
  };
  for (const [file, names] of Object.entries(callers)) {
    const source = readFileSync(file, "utf8");
    for (const name of names) {
      for (const m of source.matchAll(new RegExp(`<${name}\\b`, "g"))) {
        const before = source.slice(Math.max(0, m.index - 160), m.index);
        assert.match(before, /<Presence>\{[^}]*$/s, `${file}: <${name}> is not inside <Presence>`);
      }
    }
  }
});
