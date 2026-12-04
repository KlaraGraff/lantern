import assert from "node:assert/strict";
import test from "node:test";
import { contrast, getCustomThemeStyles } from "../src/components/reader-settings.ts";
import { readableTones } from "../src/pages/reader/readable-tones.ts";

const GROUNDS = ["--color-bg-page", "--color-bg-surface", "--color-bg-muted", "--color-bg-input", "--color-accent-bg"];
const TONES = ["--color-text-secondary", "--color-text-muted", "--color-accent-text"];

// The night reading theme's values as shipped before the rule: muted read 4.36:1 on a selected row.
const night = {
  "--color-bg-page": "#0E0E11",
  "--color-bg-surface": "#121216",
  "--color-bg-muted": "#1A1A1F",
  "--color-bg-input": "#222228",
  "--color-text-primary": "#EDEDF0",
  "--color-text-secondary": "#B4B4BD",
  "--color-text-muted": "#8E8E98",
  "--color-accent-text": "#efa068",
  "--color-accent-bg": "#3a2718",
};

test("reader greys and accent text clear AA on every reader surface", () => {
  const out = readableTones(night);
  for (const tone of TONES) for (const ground of GROUNDS) {
    assert.ok(contrast(out[tone], out[ground]) >= 4.5, `${tone} on ${ground}: ${contrast(out[tone], out[ground]).toFixed(2)}`);
  }
});

test("a tone that already reads is left as it is", () => {
  const out = readableTones(night);
  assert.equal(out["--color-text-secondary"], "#B4B4BD");
  assert.notEqual(out["--color-text-muted"], "#8E8E98");
});

test("custom themes' translucent tones are resolved over the paper and raised", () => {
  const { body, text } = getCustomThemeStyles({ color: "#7FB77E", opacity: 40 } as never);
  const out = readableTones({
    "--color-bg-page": body,
    "--color-bg-surface": body,
    "--color-bg-muted": body,
    "--color-bg-input": `${text}12`,
    "--color-text-primary": text,
    "--color-text-secondary": `${text}CC`,
    "--color-text-muted": `${text}A6`,
    "--color-accent-text": "#a04c19",
    "--color-accent-bg": `${text}12`,
  });
  assert.match(out["--color-text-muted"], /^#[0-9A-F]{6}$/i);
  assert.ok(contrast(out["--color-text-muted"], body) >= 4.5);
});

test("text on the accent fill reads whatever the paper: a dark custom theme keeps white on its amber", () => {
  const out = readableTones({ ...night, "--color-accent": "#b4561f" });
  assert.equal(out["--color-on-accent"], "#FFFFFF");
  assert.ok(contrast(out["--color-on-accent"], "#b4561f") >= 4.5);
  const bright = readableTones({ ...night, "--color-accent": "#e08a4e" });
  assert.equal(bright["--color-on-accent"], "#151311");
  assert.ok(contrast(bright["--color-on-accent"], "#e08a4e") >= 4.5);
});
