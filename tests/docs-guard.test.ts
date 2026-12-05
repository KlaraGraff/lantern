import assert from "node:assert/strict";
import test from "node:test";

import { drift, globToRegExp, overrides, refsOnly } from "../scripts/check-doc-drift.mjs";
import { isArchived, mapEntries, mapRows, withArchiveBanner } from "../scripts/check-docs.mjs";

// Paths built in pieces, so the docs check's scan for stale `docs/…` names in code skips these fixtures.
const doc = (...parts: string[]) => ["docs", ...parts].join("/");

const RULES = [
  { id: "foliate-vendor", why: "", code: ["public/foliate-js/**"], except: ["public/foliate-js/LANTERN.md", "public/foliate-js/vendor/**"], docs: ["public/foliate-js/LANTERN.md"] },
  { id: "mac-runner", why: "", code: ["scripts/mac-runner/**", ".github/workflows/mac-route.yml"], docs: ["docs/guide/mac-runner.md"] },
];

test("globs: ** spans directories, * stays in one segment", () => {
  assert.ok(globToRegExp("public/foliate-js/**").test("public/foliate-js/paginator.js"));
  assert.ok(globToRegExp("public/foliate-js/**").test("public/foliate-js/ui/menu.js"));
  assert.ok(globToRegExp("src/**/x.ts").test("src/x.ts"));
  assert.ok(!globToRegExp("scripts/check-*.mjs").test("scripts/lib/check-x.mjs"));
});

test("code that changes without its doc is reported", () => {
  const found = drift(RULES, ["public/foliate-js/paginator.js"], new Map());
  assert.deepEqual(found.map((f) => f.rule.id), ["foliate-vendor"]);
});

test("changing the doc too, or only excepted files, is fine", () => {
  assert.deepEqual(drift(RULES, ["public/foliate-js/paginator.js", "public/foliate-js/LANTERN.md"], new Map()), []);
  assert.deepEqual(drift(RULES, ["public/foliate-js/vendor/pdfjs/pdf.mjs"], new Map()), []);
  assert.deepEqual(drift(RULES, ["src/App.tsx"], new Map()), []);
});

test("Docs-Unchanged excuses one rule, and only with a reason", () => {
  const text = "Fix the paginator\n\nDocs-Unchanged: foliate-vendor — bug fix inside our own paginator code\nDocs-Unchanged: mac-runner";
  const excused = overrides(text);
  assert.equal(excused.has("foliate-vendor"), true);
  assert.equal(excused.has("mac-runner"), false, "a bare id is not a reason");
  const found = drift(RULES, ["public/foliate-js/paginator.js", "scripts/mac-runner/guard.sh"], excused);
  assert.deepEqual(found.map((f) => f.rule.id), ["mac-runner"]);
});

test("the map lists directories and the files a block asks for", () => {
  const dirs = new Set(["src", "src/pages", "src/pages/reader", "src/pages/home"]);
  const files = ["src/pages/Reader.tsx", "src/pages/Home.tsx", "src/pages/reader/x.ts", "src/pages/notes.md"];
  assert.deepEqual([...mapEntries("src/pages", "dirs, *.tsx", dirs, files)].sort(), ["Home.tsx", "Reader.tsx", "home/", "reader/"]);
  const rows = mapRows("| Path | What |\n| --- | --- |\n| `reader/` | the reader |\n| `home/` | TODO: say what it owns |\n");
  assert.deepEqual([...rows.keys()], ["reader/", "home/"]);
  assert.equal(rows.get("reader/"), "the reader");
});

test("an archived doc gets the history banner once, after an HTML doctype", () => {
  const md = withArchiveBanner("# Plan\n\nbody\n", doc("impls", "archive", "plan.md"));
  assert.match(md, /^> \*\*历史记录，不要据此改代码。\*\*/);
  assert.equal(withArchiveBanner(md, doc("impls", "archive", "plan.md")), md);
  const html = withArchiveBanner("<!DOCTYPE html>\n<html></html>\n", doc("impls", "archive", "x.html"));
  assert.match(html, /^<!DOCTYPE html>\n<!-- 历史记录，不要据此改代码/);
  assert.equal(isArchived(doc("impls", "archive", "plan.md")), true);
  assert.equal(isArchived(doc("impls", "archive", "README.md")), false);
  assert.equal(isArchived(doc("impls", "plan.md")), false);
});

test("a diff that only repoints a doc path is not a code change", () => {
  const moved = (from: string, to: string) => `--- a/x.rs\n+++ b/x.rs\n@@ -1 +1 @@\n-//! see ${from} §2\n+//! see ${to} §2\n`;
  assert.ok(refsOnly(moved(doc("impls", "plan.md"), doc("impls", "archive", "plan.md"))));
  assert.ok(!refsOnly(`--- a/x.rs\n+++ b/x.rs\n@@ -1 +1 @@\n-let a = 1;\n+let a = 2;\n`));
  assert.ok(!refsOnly(`${moved(doc("a.md"), doc("archive", "a.md"))}@@ -9 +9 @@\n-old()\n+new()\n`));
  assert.ok(!refsOnly(""));
});
