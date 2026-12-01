import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MAIN_WINDOW_LIGHTS_CLEARANCE_PX, MAIN_WINDOW_TITLEBAR_PX, MAIN_WINDOW_TRAFFIC_LIGHTS } from "../src/services/window-chrome.ts";

const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");

test("the library window places its traffic lights where window-chrome.ts says", () => {
  assert.deepEqual(config.app.windows[0].trafficLightPosition, MAIN_WINDOW_TRAFFIC_LIGHTS);
});

test("the library window's top row in index.css is the height window-chrome.ts says", () => {
  const block = css.match(/:root\[data-window="main"\]\s*\{([^}]*)\}/);
  assert.ok(block, "index.css has no :root[data-window=\"main\"] block");
  assert.match(block[1], new RegExp(`--spacing-titlebar:\\s*calc\\(${MAIN_WINDOW_TITLEBAR_PX}px\\s*/`));
});

test("rail-less pages clear the traffic lights by the amount window-chrome.ts says", () => {
  const block = css.match(/:root\[data-window="main"\]\s*\{([^}]*)\}/);
  assert.ok(block, "index.css has no :root[data-window=\"main\"] block");
  assert.match(block[1], new RegExp(`--spacing-lights-clear:\\s*calc\\(${MAIN_WINDOW_LIGHTS_CLEARANCE_PX}px\\s*/`));
});
