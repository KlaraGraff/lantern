import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MAIN_WINDOW_LIGHTS_CLEARANCE_PX,
  MAIN_WINDOW_TITLEBAR_PX,
  MAIN_WINDOW_TRAFFIC_LIGHTS,
  mainWindowTitlebarScreenPx,
  mainWindowTrafficLights,
} from "../src/services/window-chrome.ts";

const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
const rust = readFileSync(new URL("../src-tauri/src/commands/traffic_lights.rs", import.meta.url), "utf8");

function rustConst(name: string): number {
  const match = rust.match(new RegExp(`pub const ${name}: f64 = ([0-9.]+);`));
  assert.ok(match, `traffic_lights.rs has no ${name}`);
  return Number(match[1]);
}

test("the library window's lights start where window-chrome.ts says", () => {
  assert.deepEqual({ x: rustConst("DEFAULT_X"), y: rustConst("DEFAULT_Y") }, MAIN_WINDOW_TRAFFIC_LIGHTS);
});

test("the config does not place the lights too, or tao would put them back on every redraw", () => {
  assert.equal(config.app.windows[0].trafficLightPosition, undefined);
});

test("the library window's top row zooms, but never below its 100% height", () => {
  const block = css.match(/:root\[data-window="main"\]\s*\{([^}]*)\}/);
  assert.ok(block, "index.css has no :root[data-window=\"main\"] block");
  const px = MAIN_WINDOW_TITLEBAR_PX;
  assert.match(
    block[1],
    new RegExp(`--spacing-titlebar:\\s*max\\(calc\\(${px}px\\s*/\\s*var\\(--app-zoom, 1\\)\\),\\s*${px}px\\)`),
    "a top row held at fixed screen px cuts the top off its buttons when the window zooms in",
  );
  assert.match(block[1], /--spacing-titlebar-slim:\s*max\(calc\(40px\s*\/\s*var\(--app-zoom, 1\)\),\s*40px\)/);
});

test("the top row's screen height follows the zoom above 100% and holds below it", () => {
  assert.equal(mainWindowTitlebarScreenPx(0.8), MAIN_WINDOW_TITLEBAR_PX);
  assert.equal(mainWindowTitlebarScreenPx(1), MAIN_WINDOW_TITLEBAR_PX);
  assert.equal(mainWindowTitlebarScreenPx(1.5), MAIN_WINDOW_TITLEBAR_PX * 1.5);
  assert.equal(mainWindowTitlebarScreenPx(2), MAIN_WINDOW_TITLEBAR_PX * 2);
  assert.equal(mainWindowTitlebarScreenPx(Number.NaN), MAIN_WINDOW_TITLEBAR_PX);
});

test("the lights stay level with the top row's middle at every zoom step", () => {
  assert.deepEqual(mainWindowTrafficLights(1), MAIN_WINDOW_TRAFFIC_LIGHTS);
  assert.deepEqual(mainWindowTrafficLights(0.8), MAIN_WINDOW_TRAFFIC_LIGHTS);
  const offset = MAIN_WINDOW_TRAFFIC_LIGHTS.y - MAIN_WINDOW_TITLEBAR_PX / 2;
  for (const percent of [80, 90, 100, 110, 125, 150, 175, 200]) {
    const zoom = percent / 100;
    const lights = mainWindowTrafficLights(zoom);
    assert.equal(lights.x, MAIN_WINDOW_TRAFFIC_LIGHTS.x, `x moved at ${percent}%`);
    const middle = mainWindowTitlebarScreenPx(zoom) / 2;
    assert.ok(Math.abs(lights.y - offset - middle) <= 0.5, `off the row's middle at ${percent}%`);
    assert.ok(lights.y <= 200, "beyond what the Rust command accepts");
  }
});

test("rail-less pages clear the traffic lights by the amount window-chrome.ts says", () => {
  const block = css.match(/:root\[data-window="main"\]\s*\{([^}]*)\}/);
  assert.ok(block, "index.css has no :root[data-window=\"main\"] block");
  assert.match(block[1], new RegExp(`--spacing-lights-clear:\\s*calc\\(${MAIN_WINDOW_LIGHTS_CLEARANCE_PX}px\\s*/`));
});
