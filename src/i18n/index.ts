import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { getSetting } from "../hooks/useSettings";
import { withSettingsPaths } from "../components/settings/settings-paths";

export const SUPPORTED_LANGUAGES = ["en", "zh"];
const CACHE_KEY = "lantern-language";

/**
 * Detect the system language from the browser locale.
 * Matches "zh", "zh-CN", "zh-Hans", "zh-Hans-CN" etc. → "zh".
 * Traditional Chinese (zh-TW, zh-Hant) falls back to "en" for now.
 */
function detectSystemLanguage(): string {
  const locale = navigator.language || "";
  const primary = locale.split("-")[0].toLowerCase();
  if (primary === "zh") {
    const isTrad = /\b(TW|HK|Hant)\b/i.test(locale);
    return isTrad ? "en" : "zh";
  }
  return SUPPORTED_LANGUAGES.includes(primary) ? primary : "en";
}

// Resolve initial language synchronously from localStorage cache (or OS), so
// React can mount immediately without waiting on a Tauri IPC roundtrip.
function initialLanguage(): string {
  const cached = localStorage.getItem(CACHE_KEY);
  if (cached && SUPPORTED_LANGUAGES.includes(cached)) return cached;
  return detectSystemLanguage();
}

// Each locale is ~250 KB and only one is ever shown, so each is its own chunk,
// fetched when i18next first needs it (startup, or a switch in Settings —
// `changeLanguage` resolves only once the new table is in). No fallback
// language: tests/i18n-keys.test.ts holds both files to the same key set, so a
// fallback would only download the second table for nothing.
//
// Each table gains the settings paths as it loads (`settingsPath.*`, spelled
// from SETTINGS_HOMES in that language), so a string can nest
// `$t(settingsPath.autoAnalysis)` instead of writing 设置 › 高级 › 自动分析 by hand.
const localeBackend = {
  type: "backend" as const,
  init() {},
  read(lng: string, _ns: string, done: (err: unknown, data?: Record<string, string>) => void) {
    const load = lng === "zh" ? import("./zh.json") : import("./en.json");
    load.then((m) => done(null, withSettingsPaths(m.default)), (err) => done(err));
  },
};

/** Resolves once the startup language's strings are loaded; await before the first render. */
export const i18nReady = i18n
  .use(localeBackend)
  .use(initReactI18next)
  .init({
    lng: initialLanguage(),
    supportedLngs: SUPPORTED_LANGUAGES,
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });

// Reconcile with the persisted setting in the DB after mount. If the stored
// value differs from the cache, swap languages and update the cache. On first
// launch (no stored value), persist the detected language so the Rust backend
// (AI system prompts) can read it too.
export async function reconcileLanguage(): Promise<void> {
  try {
    const stored = await getSetting("language");
    if (stored && SUPPORTED_LANGUAGES.includes(stored)) {
      if (stored !== i18n.language) await i18n.changeLanguage(stored);
      localStorage.setItem(CACHE_KEY, stored);
      return;
    }
    const detected = detectSystemLanguage();
    await invoke("set_setting", { key: "language", value: detected }).catch(() => {});
    localStorage.setItem(CACHE_KEY, detected);
  } catch {
    // Best-effort — keep the synchronously-resolved language
  }
}

/**
 * The product default for a user who has never touched the explanation-mode
 * setting: Chinese interfaces default to a fully Chinese explanation, every
 * other interface language keeps the adaptive bilingual ladder.
 */
export function defaultExplanationMode(uiLanguage: string): "chinese" | "adaptive_bilingual" {
  return uiLanguage.startsWith("zh") ? "chinese" : "adaptive_bilingual";
}

export default i18n;
