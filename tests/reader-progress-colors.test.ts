import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { progressVars } from "../src/pages/reader/progress-colors.ts";

test("progress marks take the theme's text colour, read darker than unread", () => {
  assert.deepEqual(progressVars("#3B3325"), {
    "--color-progress-fill": "#3B332540",
    "--color-progress-track": "#3B332524",
  });
  assert.deepEqual(progressVars("rgb(0,0,0)"), {});
  assert.deepEqual(progressVars(undefined), {});
});

test("every reader theme gets its pair from its text colour, and the marks use it, not the accent", async () => {
  const theme = await readFile(new URL("../src/pages/reader/reader-theme.ts", import.meta.url), "utf8");
  assert.match(theme, /\.\.\.progressVars\(vars\["--color-text-primary"\]\)/);
  const spine = await readFile(new URL("../src/pages/reader/ReaderLeftSide.tsx", import.meta.url), "utf8");
  assert.match(spine, /bg-progress-fill/);
  assert.doesNotMatch(spine, /bg-accent/);
  const scrubber = await readFile(new URL("../src/components/ProgressScrubber.tsx", import.meta.url), "utf8");
  assert.match(scrubber, /bg-progress-track/);
  assert.match(scrubber, /bg-progress-fill/);
});
