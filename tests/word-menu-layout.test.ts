import assert from "node:assert/strict";
import test from "node:test";

import { readerMenuRows, wordMenuLayout } from "../src/components/reader-bindings.ts";

test("the default word menu: one row, three icons, the rest behind 更多", () => {
  const rows = readerMenuRows(["primary", "ask-ai", "save", "highlight", "speak", "copy"]);
  assert.deepEqual(wordMenuLayout(rows), {
    lead: "primary",
    quick: ["save", "ask-ai", "highlight"],
    more: ["speak", "copy"],
  });
});

test("an action the reader turned off stays off, wherever it would have gone", () => {
  const layout = wordMenuLayout(["ask-ai", "copy"]);
  assert.equal(layout.lead, null);
  assert.deepEqual(layout.quick, ["ask-ai"]);
  assert.deepEqual(layout.more, ["copy"]);
});

test("更多 keeps the reader's own order, custom actions included", () => {
  const layout = wordMenuLayout(["copy", "custom_a", "primary", "translate", "save"]);
  assert.deepEqual(layout.more, ["copy", "custom_a", "translate"]);
  assert.deepEqual(layout.quick, ["save"]);
});

test("nothing is lost: every row lands in exactly one place", () => {
  const rows = readerMenuRows(["primary", "ask-ai", "save", "highlight", "translate", "speak", "copy"], {
    showTranslate: true,
  });
  const layout = wordMenuLayout(rows);
  const placed = [...(layout.lead ? [layout.lead] : []), ...layout.quick, ...layout.more];
  assert.deepEqual([...placed].sort(), [...rows].sort());
});
