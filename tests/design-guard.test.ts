import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { cjkSpacing, hardcodedText, maskComments, retiredTerms, RULES, scanFile } from "../scripts/check-design.mjs";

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
