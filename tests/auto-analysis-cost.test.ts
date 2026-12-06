import assert from "node:assert/strict";
import test from "node:test";

import {
  BOOK_JOB_USE,
  bookCostYuan,
  bookTokens,
  CHECKLIST_GROUPS,
  groupJobs,
} from "../src/components/settings/auto-analysis-cost.ts";
import { BOOK_BACKGROUND, costUsd, knownModel } from "../src/components/settings/ai-prices.ts";

const ALL = Object.keys(BOOK_JOB_USE);

// H3: the per-book figure comes from book_cost_measure on Pride and Prejudice.
test("every job on, one novel at Luna's official price is about 2.2 yuan", () => {
  const yuan = bookCostYuan("gpt-6-luna", ALL);
  assert.ok(yuan !== null && yuan > 2.1 && yuan < 2.3, `got ${yuan}`);
});

test("the dearer models cost proportionally more, DeepSeek at its peak price", () => {
  const luna = bookCostYuan("gpt-6-luna", ALL)!;
  const flash = bookCostYuan("deepseek-flash", ALL)!;
  const terra = bookCostYuan("gpt-6.1-terra", ALL)!;
  assert.ok(flash > 2 * luna && flash < 3 * luna, `flash ${flash}`);
  assert.ok(terra > 9 * luna, `terra ${terra}`);
});

test("a relay's spelling of a known model still prices", () => {
  assert.equal(bookCostYuan("openai/gpt-6-luna", ALL), bookCostYuan("gpt-6-luna", ALL));
});

test("a model Lantern does not know gets no money, only tokens", () => {
  assert.equal(bookCostYuan("qwen-max", ALL), null);
  assert.ok(bookTokens(ALL).input > 2_000_000);
});

test("switched-off jobs drop out of the sum, and jobs with no per-book cost add nothing", () => {
  const without = bookCostYuan("gpt-6-luna", ALL.filter((id) => id !== "pregloss"))!;
  assert.ok(without < bookCostYuan("gpt-6-luna", ALL)!);
  assert.deepEqual(bookTokens(["user_profile", "followup_difficulty"]), { input: 0, cachedInput: 0, output: 0 });
  assert.equal(bookCostYuan("gpt-6-luna", []), 0);
});

test("the checklist puts every job somewhere, unknown ones last", () => {
  const jobs = ["weave", "pregloss", "book_summary", "user_profile", "something_new"].map((id) => ({ id }));
  const groups = groupJobs(jobs);
  assert.deepEqual(groups.map(([id]) => id), ["reading", "discussion", "accumulated"]);
  assert.deepEqual(groups[0][1].map((job) => job.id), ["pregloss", "weave"]);
  assert.deepEqual(groups[2][1].map((job) => job.id), ["user_profile", "something_new"]);
  const listed = CHECKLIST_GROUPS.flatMap((group) => group.jobs);
  assert.equal(new Set(listed).size, listed.length, "no job in two groups");
});

test("the models page's per-book figure is the measured all-on sum", () => {
  assert.deepEqual(BOOK_BACKGROUND, bookTokens(ALL));
});

test("cached input is charged at the cached price, never more than the input itself", () => {
  const luna = knownModel("gpt-6-luna")!;
  assert.equal(costUsd(luna, { input: 1_000_000, cachedInput: 1_000_000, output: 0 }), 0.01);
  assert.equal(costUsd(luna, { input: 1_000_000, output: 0 }), 0.1);
  assert.equal(costUsd(luna, { input: 1_000_000, cachedInput: 5_000_000, output: 0 }), 0.01);
});
