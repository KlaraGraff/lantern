import assert from "node:assert/strict";
import test from "node:test";
import { dictionaryFailureOf } from "../src/components/dictionary-failure.ts";

test("no reply and no network on the device: offline, with the download offered", () => {
  assert.deepEqual(dictionaryFailureOf("DICTIONARY_OFFLINE_MISSING", false), {
    reason: "offline",
    offerDownload: true,
  });
});

test("no reply while the device has a network names Youdao, not the connection", () => {
  assert.deepEqual(dictionaryFailureOf("DICTIONARY_OFFLINE_MISSING", true), {
    reason: "unreachable",
    offerDownload: true,
  });
  assert.deepEqual(dictionaryFailureOf("DICTIONARY_UNAVAILABLE", true), {
    reason: "unreachable",
    offerDownload: false,
  });
});

test("the offline dictionary already there or queued: no offer", () => {
  assert.deepEqual(dictionaryFailureOf("DICTIONARY_UNAVAILABLE", false), {
    reason: "offline",
    offerDownload: false,
  });
});

test("an error reply from Youdao is never called offline, whatever the device says", () => {
  for (const online of [true, false]) {
    assert.deepEqual(dictionaryFailureOf("DICTIONARY_SERVICE_ERROR_OFFLINE_MISSING", online), {
      reason: "service",
      offerDownload: true,
    });
    assert.deepEqual(dictionaryFailureOf(new Error("DICTIONARY_SERVICE_ERROR"), online), {
      reason: "service",
      offerDownload: false,
    });
  }
});

test("a genuine not-found is not a failure the card explains", () => {
  assert.equal(dictionaryFailureOf("DICTIONARY_NOT_FOUND", true), null);
  assert.equal(dictionaryFailureOf(new Error("anything else"), false), null);
});
