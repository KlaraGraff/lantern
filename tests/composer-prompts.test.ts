import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyTitleKey, isNight, placeholderKey, PLACEHOLDER_KEYS } from "../src/components/composer/composer-prompts.ts";
import { readFileSync } from "node:fs";

const en = JSON.parse(readFileSync(new URL("../src/i18n/en.json", import.meta.url), "utf8")) as Record<string, string>;
const zh = JSON.parse(readFileSync(new URL("../src/i18n/zh.json", import.meta.url), "utf8")) as Record<string, string>;

test("night runs from 22:00 to 04:59", () => {
  assert.equal(isNight(21), false);
  assert.equal(isNight(22), true);
  assert.equal(isNight(0), true);
  assert.equal(isNight(4), true);
  assert.equal(isNight(5), false);
});

test("a selection keeps its own lines at night; an opening line turns into a night line", () => {
  assert.match(placeholderKey("selection", 23, 0), /^ai\.prompt\.selection\./);
  assert.match(placeholderKey("open", 23, 0), /^ai\.prompt\.night\./);
  assert.match(placeholderKey("open", 14, 0), /^ai\.prompt\.open\./);
  assert.match(placeholderKey("chapterEnd", 1, 0), /^ai\.prompt\.chapterEnd\./);
});

test("any seed picks a line, the same seed the same line", () => {
  for (const seed of [-7, 0, 1, 2, 3, 99, 1e9]) {
    const key = placeholderKey("open", 12, seed);
    assert.ok(PLACEHOLDER_KEYS.open.includes(key));
    assert.equal(placeholderKey("open", 12, seed), key);
  }
});

test("the empty title follows the hour", () => {
  assert.equal(emptyTitleKey(6), "ai.startChatMorning");
  assert.equal(emptyTitleKey(13), "ai.startChat");
  assert.equal(emptyTitleKey(23), "ai.startChatNight");
});

test("every line exists in both languages", () => {
  const keys = [...Object.values(PLACEHOLDER_KEYS).flat(), "ai.startChatMorning", "ai.startChat", "ai.startChatNight"];
  for (const key of keys) {
    assert.ok(en[key], `en ${key}`);
    assert.ok(zh[key], `zh ${key}`);
  }
});
