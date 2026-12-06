import assert from "node:assert/strict";
import test from "node:test";

import { cleanApiKey, cleanText } from "../src/utils/cleanInput.ts";

test("a pasted key drops what came along with it", () => {
  assert.equal(cleanApiKey("  sk-abc123\n"), "sk-abc123");
  assert.equal(cleanApiKey("\u200Bsk-abc\uFEFF123\u00AD"), "sk-abc123");
  assert.equal(cleanApiKey("Bearer sk-abc123"), "sk-abc123");
  assert.equal(cleanApiKey("bearer\tsk-abc123"), "sk-abc123");
  assert.equal(cleanApiKey("Authorization: Bearer sk-abc123"), "sk-abc123");
  assert.equal(cleanApiKey("\"sk-abc123\""), "sk-abc123");
  assert.equal(cleanApiKey("'Bearer sk-abc123'"), "sk-abc123");
  // Wrapped where it was copied.
  assert.equal(cleanApiKey("sk-abc\r\n123"), "sk-abc123");
  assert.equal(cleanApiKey(" \n\t\u200B "), "");
});

test("only a prefix that is a prefix comes off", () => {
  assert.equal(cleanApiKey("sk-bearer-123"), "sk-bearer-123");
  assert.equal(cleanApiKey("bearerish-123"), "bearerish-123");
  assert.equal(cleanApiKey("sk-'quoted"), "sk-'quoted");
});

test("an address or name keeps its inside and loses its edges", () => {
  assert.equal(cleanText("  https://relay.example/v1\u200B "), "https://relay.example/v1");
  assert.equal(cleanText("中转站 A\n"), "中转站 A");
  assert.equal(cleanText("\uFEFF"), "");
});
