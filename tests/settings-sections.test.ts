import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import {
  SETTINGS_HOME_GROUPS,
  SETTINGS_HOMES,
  SETTINGS_SECTION_ORDER,
  SETTINGS_SECTIONS,
  availableHomes,
  homeEntry,
  homeOf,
  paneOf,
  type SettingsPane,
} from "../src/components/settings/settings-sections.ts";

/**
 * Which entries Settings opens on, in which order, and where each old page now
 * lives, is a product decision rather than a layout one (11-27 audit, 「做减法」:
 * ten sections down to five plus 高级). Asserting it here keeps a refactor of
 * the modal from quietly reordering, dropping or hiding a page.
 */

const ids = (homes: readonly { id: string }[]) => homes.map((home) => home.id);
const paneKey = (pane: SettingsPane) => (pane.view ? `${pane.section}/${pane.view}` : pane.section);

/** What a phone has: no MCP, no OCR runtime, no embedding index. */
const availableOnPhone = (pane: SettingsPane) =>
  pane.section !== "mcp" && pane.view !== "ocr" && pane.view !== "embedding";

test("seven entries: the five everyday ones, then 高级 and 关于", () => {
  assert.deepEqual(ids(SETTINGS_HOMES), ["general", "reading", "learning", "ai", "library", "advanced", "about"]);
  assert.deepEqual(SETTINGS_HOME_GROUPS, [
    ["general", "reading", "learning", "ai", "library"],
    ["advanced", "about"],
  ]);
  assert.deepEqual(SETTINGS_HOME_GROUPS.flat().sort(), ids(SETTINGS_HOMES).sort());
});

test("where every old page went", () => {
  const panes = Object.fromEntries(SETTINGS_HOMES.map((home) => [home.id, home.panes.map(paneKey)]));
  assert.deepEqual(panes, {
    general: ["general"],
    reading: ["reading/typography", "reading/paging", "reading/aids"],
    learning: ["learning", "tools/interaction"],
    ai: ["services/models", "services/discussion", "services/speech", "personal"],
    library: ["library"],
    advanced: [
      "autoAnalysis",
      "tools/menu",
      "tools/cards",
      "tools/bindings",
      "tools/markers",
      "services/embedding",
      "services/ocr",
      "mcp",
    ],
    about: ["about"],
  });
});

test("nothing was removed: every page and view that had a home still has one", () => {
  const placed = new Set(SETTINGS_HOMES.flatMap((home) => home.panes.map(paneKey)));
  for (const page of [
    "general", "personal", "reading/typography", "learning", "autoAnalysis", "library", "mcp", "about",
    "services/models", "services/discussion", "services/embedding", "services/speech", "services/ocr",
    "tools/interaction", "tools/cards", "tools/menu", "tools/bindings", "tools/markers",
  ]) {
    assert.ok(placed.has(page), `${page} has no home`);
  }
});

test("old deep links land in the right home", () => {
  assert.equal(homeOf("services").id, "ai");
  assert.equal(homeOf("services", "ocr").id, "advanced");
  assert.equal(homeOf("tools").id, "learning");
  assert.equal(homeOf("tools", "cards").id, "advanced");
  assert.equal(homeOf("personal").id, "ai");
  assert.equal(homeOf("autoAnalysis").id, "advanced");
  assert.equal(homeOf("reading", "passiveVocab").id, "reading");
  assert.equal(homeOf("reading").id, "reading");
  // 阅读 opens on 排版; 生词辅助's sub-page keeps 阅读辅助 lit.
  assert.equal(paneOf("reading")?.view, "typography");
  assert.equal(paneOf("reading", "passiveVocab")?.view, "aids");
  assert.equal(homeOf("advanced").id, "advanced");
  assert.equal(paneOf("tools")?.view, "interaction");
  assert.equal(paneOf("services")?.view, "models");
});

test("a home opens on its first pane; 高级 opens on its list", () => {
  assert.deepEqual(homeEntry(SETTINGS_HOMES.find((home) => home.id === "ai")!), { section: "services", view: "models" });
  assert.deepEqual(homeEntry(SETTINGS_HOMES.find((home) => home.id === "advanced")!), { section: "advanced" });
});

test("a pane the platform lacks drops out, and its home only when nothing is left", () => {
  const phone = availableHomes(availableOnPhone);
  assert.deepEqual(ids(phone), ids(SETTINGS_HOMES));
  const advanced = phone.find((home) => home.id === "advanced");
  assert.deepEqual(advanced?.panes.map(paneKey), ["autoAnalysis", "tools/menu", "tools/cards", "tools/bindings", "tools/markers"]);
  assert.equal(availableHomes(() => false).length, 0);
});

test("tabbed homes stay small enough to read as tabs", () => {
  for (const home of SETTINGS_HOMES) {
    // AI has four (模型 | 讨论 | 语音 | 用户画像, second batch H1, 12-06); a fifth would not read as tabs.
    if (home.layout === "tabs") assert.ok(home.panes.length >= 2 && home.panes.length <= 4, home.id);
    if (home.layout === "single") assert.equal(home.panes.length, 1, home.id);
  }
});

test("the palette order names every described page, each exactly once", () => {
  const described = Object.keys(SETTINGS_SECTIONS).sort();
  assert.deepEqual([...SETTINGS_SECTION_ORDER].sort(), described);
  assert.equal(new Set(SETTINGS_SECTION_ORDER).size, SETTINGS_SECTION_ORDER.length);
});

test("library navigation and pane copy match the platform's actual sync capability", async () => {
  for (const syncMethod of ["none", "icloud"]) {
    const hasSync = syncMethod === "icloud";
    const result = await build({
      entryPoints: ["src/components/settings/settings-sections.ts"],
      bundle: true, write: false, format: "cjs", platform: "node",
      plugins: [{ name: "platform-capability", setup(builder) {
        builder.onResolve({ filter: /services\/platform\.ts$/ }, () => ({ path: "platform", namespace: "mock" }));
        // The icons are not under test; left external they resolve to the stub `require` below.
        builder.onResolve({ filter: /\/icons\.ts$/ }, () => ({ path: "icons", external: true }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `export const platform = { syncMethod: "${syncMethod}" };` }));
      } }],
    });
    const module = { exports: {} as typeof import("../src/components/settings/settings-sections.ts") };
    runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: () => ({}) });
    const library = module.exports.SETTINGS_SECTIONS.library;
    const home = module.exports.SETTINGS_HOMES.find((entry) => entry.id === "library");
    assert.equal(home?.labelKey, library.labelKey);
    assert.equal(library.labelKey, hasSync ? "settings.library.title" : "settings.library.titleNoSync");
    assert.equal(library.subtitleKey, hasSync ? "settings.library.subtitle" : "settings.library.subtitleNoSync");
  }
});
