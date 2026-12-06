import assert from "node:assert/strict";
import test from "node:test";

import { preselectBackground } from "../src/components/settings/background-start.ts";

const p = (id: string, model: string, enabled = true) => ({ id, model, enabled });

test("the old-user card offers the summary model first, if it is still usable", () => {
  const list = [p("luna", "gpt-6-luna"), p("terra", "gpt-6.1-terra")];
  assert.equal(preselectBackground(list, "terra"), "terra");
  assert.equal(preselectBackground([p("luna", "gpt-6-luna"), p("terra", "gpt-6.1-terra", false)], "terra"), "luna");
});

test("then Luna, then the cheapest priced model, then the first", () => {
  assert.equal(preselectBackground([p("sol", "gpt-6.2-sol"), p("luna", "openai/gpt-6-luna")], undefined), "luna");
  assert.equal(preselectBackground([p("sol", "gpt-6.2-sol"), p("ds", "deepseek-flash"), p("x", "qwen-max")], undefined), "ds");
  assert.equal(preselectBackground([p("x", "qwen-max"), p("y", "llama")], undefined), "x");
  assert.equal(preselectBackground([], undefined), null);
});
