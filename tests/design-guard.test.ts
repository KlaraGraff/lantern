import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { cjkSpacing, handWrittenSettingsPaths, hardcodedText, maskComments, retiredTerms, RULES, scanFile, settingsLabels } from "../scripts/check-design.mjs";

const rulesHit = (file: string, text: string) => Object.keys(scanFile(file, text)).sort();

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to dashes. */
const anchors = (markdown: string) =>
  new Set([...markdown.matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-")));

test("every rule points at a section of the spec that exists", () => {
  for (const rule of RULES) {
    const [file, anchor] = rule.spec.split("#");
    const headings = anchors(readFileSync(file, "utf8"));
    assert.ok(headings.has(anchor), `${rule.id}: ${rule.spec} has no such heading`);
  }
});

test("colours: Tailwind's palette and hand-written colours are hits, tokens are not", () => {
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="bg-gray-100 text-white" />`), ["color-palette"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="bg-[#fff]" />`), ["color-literal"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="bg-bg-surface text-text-primary border-border" />`), []);
  // A mask reads only opacity, so its #000 is not a colour; the same value as a fill is.
  assert.deepEqual(rulesHit("src/x.css", `.a { mask-image: linear-gradient(#000 45%, transparent); -webkit-mask-image: linear-gradient(#000, transparent); }`), []);
  assert.deepEqual(rulesHit("src/x.css", `.a { background-image: linear-gradient(#000 45%, transparent); }`), ["color-literal"]);
});

test("radius, shadow, spacing: the ladder passes, the old steps and pixels do not", () => {
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="rounded-card p-3 shadow-card" />`), []);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="rounded-lg" />`), ["radius"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="rounded-[13px]" />`), ["radius"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="shadow-lg" />`), ["shadow"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="shadow-[var(--toolbar-shadow)]" />`), []);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="shadow-[var(--my-shadow)]" />`), ["shadow"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="p-[13px]" />`), ["spacing"]);
});

test("motion: literal durations and curves are hits, tokens are not", () => {
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="transition duration-300" />`), ["motion-duration"]);
  assert.deepEqual(rulesHit("src/x.css", `.a { transition: opacity 200ms ease-in-out; }`), ["motion-duration", "motion-easing"]);
  assert.deepEqual(rulesHit("src/x.css", `.a { transition: opacity var(--motion-fast) var(--ease-exit); }`), []);
  assert.deepEqual(rulesHit("src/x.css", `:root { --page-turn: 340ms; }`), []);
});

test("shared pieces and the skeleton: bypassing them is a hit, inside them it is not", () => {
  const button = `<button className="bg-accent text-on-accent" />`;
  assert.deepEqual(rulesHit("src/pages/X.tsx", button), ["component-accent-button"]);
  assert.deepEqual(rulesHit("src/components/ui/Button.tsx", button), []);
  assert.deepEqual(rulesHit("src/pages/X.tsx", `<select value={v} />`), ["component-select"]);
  assert.deepEqual(rulesHit("src/pages/X.tsx", `createPortal(node, document.body)`), ["arch-portal"]);
  assert.deepEqual(rulesHit("src/pages/X.tsx", `invoke("set_setting", { key, value })`), ["arch-settings"]);
  assert.deepEqual(rulesHit("src/hooks/useSettings.ts", `invoke("set_setting", { key, value })`), []);
});

test("icon sizes: the six steps pass, anything between them does not", async () => {
  assert.deepEqual(rulesHit("src/x.tsx", `<Check size={14} /><Copy size={20} className="a" />`), []);
  assert.deepEqual(rulesHit("src/x.tsx", `<Check\n  className="a"\n  size={13}\n/>`), ["icon-size"]);
  assert.deepEqual(rulesHit("src/x.tsx", `<Icon size={open ? 16 : 18} />`), ["icon-size"]);
  assert.deepEqual(rulesHit("src/x.ts", `h(Info, { size: 15, className: "x" })`), ["icon-size"]);
  assert.deepEqual(rulesHit("src/x.tsx", `{/* design-exempt: the app's logo */}\n<LanternLogo size={56} />`), []);
  // A shared component's named size is not a pixel count.
  assert.deepEqual(rulesHit("src/x.tsx", `<Spinner size="sm" /><Button size="md" />`), []);
  // The ladder is written in three places; they agree.
  const { ICON_SIZES } = await import("../src/components/icons.ts");
  const { LADDER, onLadder } = await import("../scripts/codemods/icon-ladder.mjs");
  assert.deepEqual([...ICON_SIZES], LADDER);
  assert.deepEqual([9, 13, 15, 17, 18, 21, 22, 28, 34, 56].map(onLadder), [12, 14, 16, 16, 20, 20, 24, 24, 32, 32]);
});

test("design-exempt on the line or the line above lets one place through", () => {
  assert.deepEqual(rulesHit("src/x.tsx", `<div className="p-[13px]" /> {/* design-exempt: measured hit area */}`), []);
  assert.deepEqual(rulesHit("src/x.tsx", `// design-exempt: the cover's own colour\n<div className="bg-[#123456]" />`), []);
});

test("comments are masked, so a rule explained in a comment is not a hit", () => {
  const masked = maskComments(`/* rounded-lg */ a // shadow-lg\n`, "src/x.ts");
  assert.ok(!masked.includes("rounded-lg") && !masked.includes("shadow-lg"));
  assert.equal(masked.length, `/* rounded-lg */ a // shadow-lg\n`.length);
});

test("copy: text on screen goes through t()", () => {
  assert.equal(hardcodedText(`const a = <p>Open book</p>;`).length, 1);
  assert.equal(hardcodedText(`const a = <button aria-label="关闭" />;`).length, 1);
  assert.equal(hardcodedText(`const a = <p>{t("library.open")}</p>;`).length, 0);
  assert.equal(hardcodedText(`const a = <span>&ldquo;{quote}&rdquo; · 3</span>;`).length, 0);
});

test("copy: Chinese and Latin or digits take a space; a name placeholder does not count", () => {
  // The locale files are read line by line, as they are stored: pretty-printed.
  const zh = (value: string) => JSON.stringify({ a: { b: value } }, null, 2);
  assert.equal(cjkSpacing(zh("2列")).length, 1);
  assert.equal(cjkSpacing(zh("{{count}}分钟前")).length, 1);
  assert.equal(cjkSpacing(zh("2 列")).length, 0);
  assert.equal(cjkSpacing(zh("{{count}} 分钟前")).length, 0);
  assert.equal(cjkSpacing(zh("前往{{name}}")).length, 0);
  assert.equal(cjkSpacing(zh("（AI）设置")).length, 0);
});

test("copy: a retired name fails in its own language only", () => {
  const glossary = [{ zh: "生词本", en: "Vocabulary", what: "", retired: { zh: ["生词表"], en: ["Word list"] } }];
  assert.equal(retiredTerms(JSON.stringify({ a: "打开生词表" }, null, 2), "src/i18n/zh.json", glossary).length, 1);
  assert.equal(retiredTerms(JSON.stringify({ a: "打开生词本" }, null, 2), "src/i18n/zh.json", glossary).length, 0);
  assert.equal(retiredTerms(JSON.stringify({ a: "Open the Word list" }, null, 2), "src/i18n/en.json", glossary).length, 1);
  assert.equal(retiredTerms(JSON.stringify({ a: "生词表" }, null, 2), "src/i18n/en.json", glossary).length, 0);
});

test("copy: a settings path spelled by hand fails; the nested generated one passes", () => {
  const locale = (value: string) => JSON.stringify({ a: value }, null, 2);
  const zh = ["阅读", "排版", "学习", "查词", "高级", "卡片设计", "AI"];
  const en = ["Reading", "Typography", "Advanced", "Card Design", "AI"];
  const hits = (value: string, labels: string[], file = "src/i18n/zh.json") => handWrittenSettingsPaths(locale(value), file, labels).length;
  // The four separators the 12-05 audit found, with and without 设置 in front.
  assert.equal(hits("随时能在「设置 → 服务」里补上", zh), 1);
  assert.equal(hits("去「设置 · AI」添一个", zh), 1);
  assert.equal(hits("在「阅读 › 排版」导入字体后", zh), 1);
  assert.equal(hits("高级 · 卡片设计", zh), 1);
  assert.equal(hits("Pick one under Settings → Services.", en, "src/i18n/en.json"), 1);
  assert.equal(hits("Open settings › {{section}}", en, "src/i18n/en.json"), 1);
  assert.equal(hits("Advanced · Card design", en, "src/i18n/en.json"), 1);
  // What a path looks like now, and the arrows and dots that are not paths.
  assert.equal(hits("去「$t(settingsPath.services.models)」添一个", zh), 0);
  assert.equal(hits("打开{{path}}", zh), 0);
  assert.equal(hits("在坚果云网页「账户信息 → 安全选项 → 第三方应用管理」生成", zh), 0);
  assert.equal(hits("已记下：「{{phrase}}」→「{{canonical}}」", zh), 0);
  assert.equal(hits("EPUB · PDF · TXT", zh), 0);
  assert.equal(hits("去配置 ›", zh), 0);
  assert.equal(hits("在设置里修改水平", zh), 0);
  assert.equal(hits("EMAIL · Reading", en, "src/i18n/en.json"), 0);
});

test("copy: the settings labels come from the settings window itself", () => {
  const zh = JSON.parse(readFileSync("src/i18n/zh.json", "utf8")) as Record<string, string>;
  const labels = settingsLabels(zh);
  for (const name of ["阅读", "排版", "AI", "模型", "讨论", "高级", "自动分析", "卡片设计"]) assert.ok(labels.includes(name), name);
  // Subtitles are not labels: a sentence is never half of a path.
  assert.ok(labels.every((name: string) => !/[。，]/.test(name)), labels.join(" | "));
});
