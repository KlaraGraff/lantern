import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SPINNER_MOTION,
  SPINNER_PX,
  WAIT_DELAY_MS,
  progressFillTransform,
  useWaitDelay,
} from "../src/components/ui/wait-delay.ts";
import { scanFile } from "../scripts/check-design.mjs";

// Spinner and ProgressBar (L1, maple 2026-12-05): one spinner in three sizes,
// one 4px amber bar, and neither shows before 0.4 s has passed.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function Probe({ delay }: { delay?: number }) {
  return createElement("i", null, useWaitDelay(delay) ? "shown" : "waiting");
}

test("a loading sign waits 0.4 s: nothing shows on the first paint", () => {
  assert.equal(WAIT_DELAY_MS, 400);
  assert.equal(renderToStaticMarkup(createElement(Probe, {})), "<i>waiting</i>");
});

test("a delay of 0 shows at once", () => {
  assert.equal(renderToStaticMarkup(createElement(Probe, { delay: 0 })), "<i>shown</i>");
});

test("the spinner has three sizes: 12, 16, 24", () => {
  assert.deepEqual(SPINNER_PX, { sm: 12, md: 16, lg: 24 });
});

test("under reduced motion the spinner does not turn", () => {
  assert.match(SPINNER_MOTION, /\banimate-spin\b/);
  assert.match(SPINNER_MOTION, /\bmotion-reduce:animate-none\b/);
  const spinner = readFileSync(path.join(root, "src/components/ui/Spinner.tsx"), "utf8");
  assert.match(spinner, /SPINNER_MOTION/);
});

test("under reduced motion the indeterminate bar holds still", () => {
  const css = readFileSync(path.join(root, "src/index.css"), "utf8");
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{\s*\.motion-progress-sweep \{([^}]*)\}/.exec(css);
  assert.ok(reduced, "a reduced-motion block for .motion-progress-sweep");
  assert.match(reduced[1], /animation:\s*none/);
});

test("a determinate bar's fill moves by transform, clamped to 0–1", () => {
  assert.equal(progressFillTransform(0), "translateX(-100.00%)");
  assert.equal(progressFillTransform(0.25), "translateX(-75.00%)");
  assert.equal(progressFillTransform(1), "translateX(0.00%)");
  assert.equal(progressFillTransform(2), "translateX(0.00%)");
  assert.equal(progressFillTransform(-1), "translateX(-100.00%)");
  assert.equal(progressFillTransform(Number.NaN), "translateX(-100.00%)");
});

test("the design check fails a hand-made spinner or progress bar outside the shared ones", () => {
  const spin = scanFile("src/components/X.tsx", '<Loader2 className="animate-spin" />');
  assert.equal(spin["component-spinner"]?.length, 1);
  const bar = scanFile("src/components/X.tsx", '<div role="progressbar"><div className="difficulty-scan" /></div>');
  assert.equal(bar["component-progressbar"]?.length, 2);
  const exempt = scanFile("src/components/X.tsx", '<div\n  // design-exempt: a value, not a wait\n  role="progressbar" />');
  assert.equal(exempt["component-progressbar"], undefined);
  assert.equal(scanFile("src/components/ui/Spinner.tsx", 'className="animate-spin"')["component-spinner"], undefined);
  assert.equal(scanFile("src/components/ui/ProgressBar.tsx", 'role="progressbar"')["component-progressbar"], undefined);
});
