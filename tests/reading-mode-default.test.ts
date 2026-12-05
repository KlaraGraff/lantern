import assert from "node:assert/strict";
import test from "node:test";

import { isPhoneUserAgent } from "../src/services/platform.ts";
import {
  defaultReadingModeFor,
  READING_MODE_DEFAULT_MARKER,
  readingModeDefaultRows,
} from "../src/pages/reader/reading-mode-default.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const ANDROID_PHONE = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 15; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";

test("phones scroll by default; computers and tablets turn pages", () => {
  const modeFor = (ua: string) => defaultReadingModeFor(isPhoneUserAgent(ua));
  assert.equal(modeFor(IPHONE), "scrolling");
  assert.equal(modeFor(ANDROID_PHONE), "scrolling");
  assert.equal(modeFor(IPAD), "paginated");
  assert.equal(modeFor(ANDROID_TABLET), "paginated");
  assert.equal(modeFor(WINDOWS), "paginated");
});

test("someone already reading who never picked a mode keeps page turning", () => {
  assert.deepEqual(readingModeDefaultRows({ onboarding_state: "done" }), {
    reading_mode: "paginated",
    [READING_MODE_DEFAULT_MARKER]: "1",
  });
});

test("a fresh install, or a reader who picked, only gets the marker", () => {
  assert.deepEqual(readingModeDefaultRows({}), { [READING_MODE_DEFAULT_MARKER]: "1" });
  assert.deepEqual(
    readingModeDefaultRows({ onboarding_state: "done", reading_mode: "scrolling" }),
    { [READING_MODE_DEFAULT_MARKER]: "1" },
  );
});

test("runs once per device", () => {
  assert.equal(readingModeDefaultRows({ onboarding_state: "done", [READING_MODE_DEFAULT_MARKER]: "1" }), null);
});
