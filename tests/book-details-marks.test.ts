import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

/**
 * 书详情「划线笔记」: `list_annotations` already folds every note into its
 * union (a note written on a highlight is the same row as the highlight), so
 * adding `list_notes` on top counted each note twice. The count is the same
 * set the 划线笔记 page lists: everything except looked-up words.
 */
const bundle = await build({ entryPoints: ["src/pages/book-details/side-facts.ts"], bundle: true, write: false, format: "cjs", platform: "node",
  plugins: [{ name: "invoke", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, ({ path }) => ({ path, namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const invoke = (...args) => globalThis.hostInvoke(...args);" }));
  } }],
});

function load(invoke: (command: string, args: any) => Promise<unknown>) {
  const module = { exports: {} as { loadBookSideFacts: (id: string) => Promise<{ activeSeconds: number; marks: number }> } };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, hostInvoke: invoke, Date });
  return module.exports.loadBookSideFacts;
}

test("marks are the page's own union, counted once", async () => {
  const calls: { command: string; args: any }[] = [];
  const facts = await load(async (command, args) => {
    calls.push({ command, args });
    if (command === "get_reading_stats_dashboard") return { overview: { totalActiveSeconds: 90 } };
    if (command === "list_annotations") return { total: 3 };
    if (command === "list_notes") return { total: 2 };
    throw new Error(command);
  })("b1");
  assert.deepEqual({ ...facts }, { activeSeconds: 90, marks: 3 });
  assert.equal(calls.some((call) => call.command === "list_notes"), false);
  const annotations = calls.find((call) => call.command === "list_annotations")!;
  assert.equal(annotations.args.bookId, "b1");
  const pageKind = /const KIND = "(\w+)"/.exec(readFileSync("src/components/AnnotationsContent.tsx", "utf8"))![1];
  assert.equal(annotations.args.kind, pageKind);
});

test("a metric that cannot be read is zero, not a failed page", async () => {
  const facts = await load(async () => { throw new Error("offline"); })("b1");
  assert.deepEqual({ ...facts }, { activeSeconds: 0, marks: 0 });
});
