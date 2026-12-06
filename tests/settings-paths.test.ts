import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createInstance } from "i18next";

import {
  SETTINGS_PATH_SEPARATOR,
  settingsPath,
  settingsPathEntries,
  settingsPathKey,
  spellSettingsPath,
  withSettingsPaths,
} from "../src/components/settings/settings-paths.ts";
import { SETTINGS_HOMES, SETTINGS_SECTION_ORDER } from "../src/components/settings/settings-sections.ts";

/**
 * Copy that sends the reader somewhere in Settings nests a generated path
 * (`$t(settingsPath.services.models)`) instead of spelling one by hand. The
 * 12-05 audit (item 9) found sixteen hand-written paths with three separators,
 * two of them pointing at a 「设置 → 服务」 that no longer exists. These tests
 * hold the generated paths to the settings window's own labels, and every
 * nested key in the locale files to a key that resolves.
 */

const table = (lang: "zh" | "en") =>
  JSON.parse(readFileSync(new URL(`../src/i18n/${lang}.json`, import.meta.url), "utf8")) as Record<string, string>;
const zh = table("zh");
const en = table("en");
const label = (t: Record<string, string>) => (key: string) => t[key] ?? key;

test("a path is the window's own labels: Settings, the sidebar entry, then the tab or row", () => {
  assert.equal(spellSettingsPath(label(zh), "services", "models"), "设置 › AI › 对话模型");
  assert.equal(spellSettingsPath(label(zh), "autoAnalysis"), "设置 › 高级 › 自动分析");
  assert.equal(spellSettingsPath(label(zh), "tools", "interaction"), "设置 › 学习 › 查词");
  assert.equal(spellSettingsPath(label(zh), "tools", "cards"), "设置 › 高级 › 卡片设计");
  assert.equal(spellSettingsPath(label(zh), "reading", "aids"), "设置 › 阅读 › 阅读辅助");
  assert.equal(spellSettingsPath(label(en), "services", "models"), "Settings › AI › Chat models");
  // A single-page entry stops at the entry: there is no tab to name.
  assert.equal(spellSettingsPath(label(zh), "general"), "设置 › 通用");
  assert.equal(spellSettingsPath(label(en), "about"), "Settings › About");
});

test("every pane the window can open has a path key, and only those", () => {
  const entries = settingsPathEntries(label(zh));
  for (const home of SETTINGS_HOMES) {
    for (const pane of home.panes) {
      const key = settingsPathKey(pane.section, pane.view);
      assert.ok(entries[key]?.startsWith(`设置${SETTINGS_PATH_SEPARATOR}`), `${key} has no path`);
    }
  }
  assert.equal(entries[settingsPathKey("advanced")], "设置 › 高级");
  for (const key of Object.keys(entries)) assert.match(key, /^settingsPath\.[a-zA-Z]+(?:\.[a-zA-Z]+)?$/);
  // The command palette names every section by the pane it opens on.
  const loaded = withSettingsPaths(zh);
  for (const section of SETTINGS_SECTION_ORDER) {
    const path = settingsPath(label(loaded), section);
    assert.ok(path.startsWith("设置 › "), `${section}: ${path}`);
  }
});

test("the locale files never declare a path themselves; it is generated as each one loads", () => {
  for (const [lang, t] of [["zh", zh], ["en", en]] as const) {
    assert.deepEqual(Object.keys(t).filter((key) => key.startsWith("settingsPath.")), [], lang);
    const loaded = withSettingsPaths(t);
    assert.equal(loaded["settings.title"], t["settings.title"], `${lang} keeps its own strings`);
    assert.equal(loaded["settingsPath.services.models"], spellSettingsPath(label(t), "services", "models"));
  }
});

test("every key a locale string nests with $t(…) resolves, settings paths included", () => {
  for (const [lang, t] of [["zh", zh], ["en", en]] as const) {
    const loaded = withSettingsPaths(t);
    const dangling: string[] = [];
    for (const [key, value] of Object.entries(t)) {
      for (const m of value.matchAll(/\$t\(([^),]+)/g)) if (!(m[1] in loaded)) dangling.push(`${key} → ${m[1]}`);
    }
    assert.deepEqual(dangling, [], `${lang}: nested keys that resolve to nothing`);
  }
});

test("i18next renders a nested path in the sentence, in either language", async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: "zh",
    fallbackLng: false,
    interpolation: { escapeValue: false },
    resources: { zh: { translation: withSettingsPaths(zh) }, en: { translation: withSettingsPaths(en) } },
  });
  assert.equal(
    i18n.t("onboarding.step3.otherProvidersHint"),
    "在这里选一个，然后去「设置 › AI › 对话模型」里配置完整选项。",
  );
  assert.equal(i18n.t("palette.cmd.settings", { path: settingsPath(i18n.t, "tools") }), "打开设置 › 学习 › 查词");
  await i18n.changeLanguage("en");
  assert.equal(
    i18n.t("profile.footer.autoAnalysisHint"),
    "Triggers and usage live under Settings › Advanced › Automatic analysis, including a full off switch.",
  );
  // A section with tabs opens on its first one, and the palette says so.
  assert.equal(settingsPath(i18n.t, "services"), "Settings › AI › Chat models");
  assert.equal(settingsPath(i18n.t, "reading"), "Settings › Reading › Typography");
});
