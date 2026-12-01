import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

/**
 * The 划线笔记 page's own callbacks, executed as written in
 * `AnnotationsContent.tsx` rather than re-implemented here: two overlapping
 * searches, a "load more" that outlives a filter change, and a delete whose
 * second half fails.
 */
const FILE = "src/components/AnnotationsContent.tsx";

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>((yes) => setImmediate(yes));

function expressionOf(name: string): string {
  const source = readFileSync(FILE, "utf8");
  const tree = ts.createSourceFile(FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression = "";
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) expression = node.initializer!.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(expression, `${name} not found`);
  return expression;
}

function host(overrides: Record<string, unknown> = {}) {
  const state = { items: [] as unknown[], nextCursor: null as string | null, total: 0, loading: true, loaded: false, loadingMore: false, confirmingId: "x" as string | null };
  const failures: string[] = [];
  const queries: { cursor: string | null; result: ReturnType<typeof deferred<any>> }[] = [];
  const globals: Record<string, any> = {
    useCallback: <T>(fn: T) => fn,
    generationRef: { current: 0 },
    queryPage: (cursor: string | null) => { const result = deferred<any>(); queries.push({ cursor, result }); return result.promise; },
    rememberBooks() {},
    setItems: (value: any) => { state.items = typeof value === "function" ? value(state.items) : value; },
    setNextCursor: (value: string | null) => { state.nextCursor = value; },
    setTotal: (value: number) => { state.total = value; },
    setLoading: (value: boolean) => { state.loading = value; },
    setLoaded: (value: boolean) => { state.loaded = value; },
    setLoadingMore: (value: boolean) => { state.loadingMore = value; },
    setConfirmingId: (value: string | null) => { state.confirmingId = value; },
    showFailure: (message: string) => failures.push(message),
    t: (key: string) => key,
    ...overrides,
  };
  const make = (name: string) => runInNewContext(ts.transpile(`(() => { const fn = ${expressionOf(name)}; return fn; })();`, { target: ts.ScriptTarget.ES2022 }), globals);
  globals.refresh = make("refresh");
  return { state, failures, queries, globals, make };
}

const page = (ids: string[], next: string | null = null) => ({ annotations: ids.map((id) => ({ id })), next_cursor: next, total: ids.length });

test("an older search that answers last cannot replace the newer one's results", async () => {
  const h = host();
  const first = h.globals.refresh(); const second = h.globals.refresh();
  h.queries[1].result.resolve(page(["new"]));
  await second;
  h.queries[0].result.resolve(page(["old"], "old-cursor"));
  await first;
  assert.deepEqual(h.state.items, [{ id: "new" }]);
  assert.equal(h.state.nextCursor, null);
  assert.equal(h.state.loading, false);
});

test("a page loaded under the old filter is not appended after the filter changed", async () => {
  const h = host();
  h.globals.nextCursor = "c1"; h.globals.loadingMore = false;
  const more = h.make("loadMore")();
  const refreshed = h.globals.refresh();
  h.queries[1].result.resolve(page(["filtered"]));
  await refreshed;
  h.queries[0].result.resolve(page(["stale-page-2"]));
  await more;
  assert.deepEqual(h.state.items, [{ id: "filtered" }]);
});

test("a new search drops the previous filter's cursor before it answers", async () => {
  const h = host();
  h.state.nextCursor = "old";
  void h.globals.refresh();
  assert.equal(h.state.nextCursor, null);
});

test("a failed search says so instead of leaving the page silent", async () => {
  const h = host();
  const run = h.globals.refresh();
  h.queries[0].result.reject(new Error("db busy"));
  await run;
  assert.deepEqual(h.failures, ["annotations.loadFailed"]);
  assert.equal(h.state.loading, false);
});

test("delete: a failure halfway refreshes the list, says so, and keeps the confirm open for a retry", async () => {
  const calls: string[] = [];
  const h = host({
    invoke: async (command: string) => {
      calls.push(command);
      if (command === "remove_highlight") throw new Error("locked");
    },
  });
  const run = h.make("deleteItem")({ id: "h:1", note_id: "n1", highlight_id: "h1" });
  await settle();
  h.queries[0].result.resolve(page(["h:1"]));
  await run;
  assert.deepEqual(calls, ["delete_note", "remove_highlight"]);
  assert.deepEqual(h.failures, ["annotations.deleteFailed"]);
  assert.equal(h.state.confirmingId, "x");
  assert.equal(h.queries.length, 1, "list re-read after the partial delete");
});

test("delete: success closes the confirm and refreshes", async () => {
  const h = host({ invoke: async () => {} });
  const run = h.make("deleteItem")({ id: "h:1", note_id: null, highlight_id: "h1" });
  await settle();
  h.queries[0].result.resolve(page([]));
  await run;
  assert.equal(h.state.confirmingId, null);
  assert.deepEqual(h.failures, []);
});

test("saving a note that fails says so and keeps the draft for another try", async () => {
  let stopped = false; let saving = false;
  const h = host({
    saving: false, draft: "new text",
    invoke: async () => { throw new Error("disk full"); },
    setSaving: (value: boolean) => { saving = value; },
    stopEditing: () => { stopped = true; },
  });
  await h.make("commit")({ id: "n:1", note_id: "n1", anchor_kind: "selection", content: "old", scope: "book" });
  assert.equal(stopped, false);
  assert.equal(saving, false);
  assert.deepEqual(h.failures, ["annotations.saveFailed"]);
});

test("only the first read counts as not loaded yet: a later one keeps the list on screen", async () => {
  const { state, queries, globals } = host();
  const first = globals.refresh();
  assert.equal(state.loaded, false);
  queries[0].result.resolve(page(["a"]));
  await first; await settle();
  assert.equal(state.loaded, true);
  const second = globals.refresh();
  // Reading again: still loaded, so the page keeps the list instead of 「加载中」.
  assert.equal(state.loading, true);
  assert.equal(state.loaded, true);
  assert.deepEqual(state.items, [{ id: "a" }]);
  queries[1].result.resolve(page(["a", "b"]));
  await second; await settle();
  assert.equal(state.items.length, 2);
});
