import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

/**
 * The 增强字体 switch's own `apply`, run as written: after a failed download
 * the status is `failed` and there is no package on disk, so turning the
 * switch on again has to download, not ask the backend to enable a package
 * that is not there (which answers ENHANCED_FONT_NOT_DOWNLOADED forever).
 */
const FILE = "src/components/settings/EnhancedFontSettings.tsx";

function apply(state: string) {
  const source = readFileSync(FILE, "utf8");
  const tree = ts.createSourceFile(FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression = "";
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "apply") expression = node.initializer!.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(expression);
  const commands: string[] = [];
  const fn = runInNewContext(ts.transpile(`(() => { const fn = ${expression}; return fn; })();`, { target: ts.ScriptTarget.ES2022 }), {
    value: { status: { state }, manifest: { downloadSize: 1 }, localPath: null },
    setBusy() {}, setFailed() {}, setValue() {}, installEnhancedFontFace() {},
    invoke: async (command: string) => { commands.push(command); return { status: { state: "enabled" }, localPath: "/x" }; },
  });
  return { fn, commands };
}

for (const state of ["not_downloaded", "failed"]) {
  test(`switching on from ${state} downloads`, async () => {
    const h = apply(state);
    await h.fn(true);
    assert.deepEqual(h.commands, ["enhanced_font_download"]);
  });
}

test("a kept package is switched on without downloading again", async () => {
  const h = apply("disabled_retained");
  await h.fn(true);
  assert.deepEqual(h.commands, ["enhanced_font_set_enabled"]);
});

test("switching off never downloads", async () => {
  const h = apply("enabled");
  await h.fn(false);
  assert.deepEqual(h.commands, ["enhanced_font_set_enabled"]);
});
