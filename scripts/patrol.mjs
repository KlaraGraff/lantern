#!/usr/bin/env node
/**
 * Pre-release patrol: run every check, then photograph every page, settings pane and dialog.
 *
 * 发版前跑一次，给 maple 扫一眼：
 *   1. 依次跑完全部检查（打包、规范与代码风格、文档、单元测试、浏览器冒烟、后端测试），
 *      每项一行结果，没过的打印日志最后几行；
 *   2. 在浏览器测试环境（`npm run smoke`：真实前端，假的 Tauri 后端）里打开每个页面、
 *      每个设置分页、每个弹窗，浅色 / 深色 × 电脑 / 手机各拍一张，拼成一张总览图。
 *
 *   npm run patrol                       全部
 *   npm run patrol -- --no-rust          不跑 cargo test（最慢的一项，CI 每次都跑）
 *   npm run patrol -- --checks-only      只跑检查
 *   npm run patrol -- --shots-only       只拍图
 *   npm run patrol -- --only=home,palette  只拍这几张（编号见总览图）
 *   npm run patrol -- --lang=en          英文界面（默认中文）
 *
 * 输出在 dist/patrol/：overview.jpg（总览图）、index.html（点开看大图）、
 * shots/（每张原图）、logs/（每项检查的完整输出）、report.md（结论）。
 *
 * 图库必须覆盖全部：`coverage()` 对照 App.tsx 的路由、设置的分页和
 * src/components 下每个 *Dialog / *Modal / *Palette，漏了哪个
 * `tests/patrol-coverage.test.ts` 就报红。新加弹窗时，在 VIEWS 里加一张图，
 * 或者在 NOT_SHOT 里写明为什么拍不到。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 1440;
const ORIGIN = `http://localhost:${PORT}`;
const OUT = join(ROOT, "dist", "patrol");

// ── what runs ──────────────────────────────────────────────────────────────

/** Every check, cheapest first. `cwd` is relative to the repo. */
export const CHECKS = [
  { id: "build", name: "打包（含类型检查、阅读器兼容）", cmd: "npm", args: ["run", "build"] },
  { id: "types-tests", name: "测试代码类型", cmd: "npm", args: ["run", "typecheck:tests"] },
  { id: "lint", name: "规范和代码风格（字号、配色、设置页、设计规范…）", cmd: "npm", args: ["run", "lint"] },
  { id: "docs", name: "文档和代码一致", cmd: "npm", args: ["run", "check:docs"] },
  { id: "doc-drift", name: "改了代码也改了文档", cmd: "node", args: ["scripts/check-doc-drift.mjs"] },
  { id: "unit", name: "单元测试", cmd: "npm", args: ["run", "test:unit"] },
  { id: "smoke", name: "浏览器冒烟（每页点一遍、对比度、设置提示一行）", cmd: "npm", args: ["run", "smoke:ci"] },
  { id: "rust", name: "后端测试（cargo test）", cmd: "cargo", args: ["test", "--all-features"], cwd: "src-tauri", slow: true },
];

// ── what gets photographed ─────────────────────────────────────────────────

const EPUB = "book-epub-reading";
/**
 * Labels are i18n keys (`t:`), so a renamed button does not break the gallery.
 * Steps: ["click", label, within?] · ["rclick", label] · ["key", key, modifiers]
 * · ["settings", section | { section, view }] · ["wait", ms]. `covers` names the dialog components
 * the shot shows; `expect` is a selector that must be on screen.
 */
export const VIEWS = [
  { id: "home", name: "首页", path: "/" },
  { id: "vocab", name: "生词本", path: "/", steps: [["click", "t:nav.learn", "nav"]] },
  { id: "notes", name: "笔记", path: "/", steps: [["click", "t:sidebar.notes", "nav"]] },
  { id: "qa", name: "问 AI", path: "/", steps: [["click", "t:sidebar.qa", "nav"]] },
  { id: "stats", name: "阅读记录", path: "/", steps: [["click", "t:nav.stats", "nav"]] },
  { id: "book", name: "书的主页", path: `/book/${EPUB}` },
  { id: "reader", name: "阅读页", path: `/reader/${EPUB}`, settle: 5000 },
  { id: "flashcards", name: "复习卡片", path: "/flashcards" },
  { id: "empty", name: "空书库", path: "/", query: "&empty=1" },
  { id: "onboarding", name: "新手引导", path: "/", query: "&onboarding=1", covers: ["OnboardingCard"] },
  ...[
    ["general", "通用"], ["personal", "我的水平"], ["reading", "阅读"], ["learning", "学习"],
    ["services", "AI 服务"], ["autoAnalysis", "自动分析"], ["tools", "阅读工具"], ["library", "书库与同步"],
    ["mcp", "MCP"], ["advanced", "高级"], ["about", "关于"],
  ].map(([section, name]) => ({
    id: `settings-${section}`, name: `设置 · ${name}`, path: "/", steps: [["settings", section]],
    covers: ["SettingsModal"], expect: "[role=dialog]",
  })),
  // 模型页（审查第二批 H1b）：两个服务、三个模型，一个余额不足。
  { id: "settings-models", name: "设置 · AI · 模型", path: "/", query: "&aimodels=demo", steps: [["settings", { section: "services", view: "models" }]], covers: ["SettingsModal"], expect: "[data-ai-service]" },
  { id: "add-model", name: "添加模型", path: "/", query: "&aimodels=demo", steps: [["settings", { section: "services", view: "models" }], ["click", "t:settings.models.add"]], covers: ["AddModelDialog"], expect: "[role=dialog] [role=dialog],[data-dialog-size=md]" },
  { id: "settings-discussion", name: "设置 · AI · 讨论", path: "/", steps: [["settings", { section: "services", view: "discussion" }]], covers: ["SettingsModal"], expect: "[role=dialog]" },
  { id: "palette", name: "命令面板 ⌘K", path: "/", steps: [["key", "k", ["Meta"]]], covers: ["CommandPalette"], expect: "[role=dialog]", desktopOnly: true },
  { id: "chapters", name: "章节跳转 ⌘K（阅读页）", path: `/reader/${EPUB}`, settle: 5000, steps: [["key", "k", ["Meta"]]], covers: ["ReaderChapterPalette"], expect: "[role=dialog]", desktopOnly: true },
  { id: "delete-book", name: "删除书籍", path: "/", steps: [["rclick", "Meditations"], ["click", "t:bookMenu.deleteBook"]], covers: ["DeleteBookDialog"], expect: "[role=dialog],[role=alertdialog]", desktopOnly: true },
  { id: "edit-info", name: "编辑信息", path: "/", steps: [["rclick", "Meditations"], ["click", "t:bookMenu.editInfo"]], covers: ["EditMetadataModal"], expect: "[role=dialog],.surface-dialog", desktopOnly: true },
  { id: "ai-index", name: "AI 索引", path: "/", steps: [["rclick", "Meditations"], ["click", "AI"]], covers: ["IndexManagerModal"], expect: "[role=dialog]", desktopOnly: true },
  { id: "reset", name: "重置全部数据", path: "/", steps: [["settings", "general"], ["click", "t:settings.reset.button"]], covers: ["ResetDataDialog", "ConfirmDialog"], expect: "[role=alertdialog],[role=dialog]", desktopOnly: true },
  { id: "clear-profile", name: "清除水平记录", path: "/", steps: [["settings", "learning"], ["click", "t:settings.coverage.clearProfileButton"]], covers: ["ClearVocabProfileDialog"], expect: "[role=dialog],[role=alertdialog]" },
  { id: "density-help", name: "内容密度说明", path: "/", steps: [["settings", { section: "tools", view: "cards" }], ["click", "t:settings.tools.densityHelp.open"]], covers: ["DensityHelpDialog"], expect: "[role=dialog]" },
  { id: "book-open", name: "开书卡", path: "/", query: "&shot=bookOpen", covers: ["BookOpenCard"], settle: 4000 },
];

/** Dialogs the gallery cannot reach from a clean fixture, and why. */
export const NOT_SHOT = {
  McpApprovalDialog: "只在外部 MCP 客户端发来请求时出现，测试环境里没有这个请求",
  ReaderExportDialog: "从阅读页笔记面板导出时出现，要先选中笔记，步骤太深；发版前手动点一次",
  RestoreBackupDialog: "要先选一个备份文件（系统文件选择框），浏览器测试环境打不开",
  TransferImportDialog: "要先选一个迁移文件（系统文件选择框），浏览器测试环境打不开",
  HardLimitDialog: "画像超过硬上限才出现，测试数据里没有这么大的画像",
  DeleteAllDialog: "在画像编辑器里，测试数据没有可删的画像卡",
  DeleteCardDialog: "在画像编辑器里，测试数据没有可删的画像卡",
};

const VARIANTS = [
  { id: "desk-light", name: "电脑 · 浅色", size: [1280, 800], scale: 1, scheme: "light" },
  { id: "desk-dark", name: "电脑 · 深色", size: [1280, 800], scale: 1, scheme: "dark" },
  { id: "phone-light", name: "手机 · 浅色", size: [390, 844], scale: 2, scheme: "light", phone: true },
  { id: "phone-dark", name: "手机 · 深色", size: [390, 844], scale: 2, scheme: "dark", phone: true },
];

// ── coverage: the gallery keeps up with the app ────────────────────────────

const read = (path) => readFileSync(join(ROOT, path), "utf8");

function* files(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* files(path);
    else yield path;
  }
}

/** Routes, settings sections and dialog components with no shot and no reason. */
export function coverage(views = VIEWS, notShot = NOT_SHOT) {
  const routes = [...read("src/App.tsx").matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== "*");
  const missingRoutes = routes.filter((route) => {
    const pattern = new RegExp(`^${route.replace(/:[^/]+/g, "[^/]+")}$`);
    return !views.some((v) => pattern.test(v.path));
  });
  const sectionBlock = /const SECTIONS = new Set<SettingsSection>\(\[([\s\S]*?)\]\)/.exec(read("src/components/settings-destination.ts"))?.[1] ?? "";
  const sections = [...sectionBlock.matchAll(/"(\w+)"/g)].map((m) => m[1]);
  const shotSections = new Set(views.flatMap((v) => (v.steps ?? []).filter((s) => s[0] === "settings").map((s) => (typeof s[1] === "string" ? s[1] : s[1].section))));
  const missingSections = sections.filter((s) => !shotSections.has(s));
  // ui/ holds the shared shells (a future ui/Dialog.tsx), not dialogs of their own.
  const dialogs = [...files("src/components")]
    .filter((f) => !f.startsWith("src/components/ui/"))
    .map((f) => /\/([A-Z]\w*(?:Dialog|Modal|Palette))\.tsx$/.exec(f)?.[1])
    .filter(Boolean);
  const covered = new Set(views.flatMap((v) => v.covers ?? []));
  const missingDialogs = dialogs.filter((d) => !covered.has(d) && !notShot[d]);
  const staleNotShot = Object.keys(notShot).filter((d) => !dialogs.includes(d));
  return { routes, sections, dialogs, missingRoutes, missingSections, missingDialogs, staleNotShot };
}

// ── small helpers ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (ms) => `${Math.round(ms / 1000)} 秒`;

function run(check, logFile) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(check.cmd, check.args, {
      cwd: join(ROOT, check.cwd ?? ""),
      env: { ...process.env, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (error) => (out += `\n${error.message}`));
    child.on("close", (code) => {
      // `npm run build` empties dist/, logs folder included: make it again.
      mkdirSync(dirname(logFile), { recursive: true });
      writeFileSync(logFile, out);
      done({ ok: code === 0, ms: Date.now() - started, out });
    });
  });
}

function findChrome() {
  const found = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ].find((p) => p && existsSync(p));
  if (!found) throw new Error("找不到 Chrome。设 CHROME_BIN 指向 Chrome 可执行文件再跑。");
  return found;
}

async function isUp() {
  try {
    return (await fetch(ORIGIN, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

async function ensureHarness() {
  if (await isUp()) return null;
  const child = spawn("npm", ["run", "smoke"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  for (const until = Date.now() + 60_000; Date.now() < until; await sleep(400)) {
    if (await isUp()) return child;
  }
  child.kill("SIGTERM");
  throw new Error(`浏览器测试环境 60 秒内没起来（${ORIGIN}）`);
}

async function launchChrome() {
  const profile = await mkdtemp(join(tmpdir(), "lantern-patrol-"));
  const child = spawn(findChrome(), [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--no-sandbox",
    "--disable-background-timer-throttling", "--allow-file-access-from-files", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const portFile = join(profile, "DevToolsActivePort");
  for (const until = Date.now() + 20_000; Date.now() < until; await sleep(100)) {
    if (existsSync(portFile)) {
      const port = Number(readFileSync(portFile, "utf8").split("\n")[0].trim());
      if (port) return { child, profile, port };
    }
  }
  child.kill("SIGKILL");
  throw new Error("Chrome 没有报出调试端口");
}

/** A minimal DevTools client: requests, plus the page errors it reports. */
async function connect(port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", () => bad(new Error("连不上 Chrome 调试端口")), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === "Runtime.exceptionThrown") {
      errors.push(msg.params.exceptionDetails?.exception?.description?.split("\n")[0] ?? msg.params.exceptionDetails?.text);
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.bad(new Error(`${msg.error.message} (${waiter.method})`));
    else waiter.ok(msg.result);
  });
  const send = (method, params = {}) => new Promise((ok, bad) => {
    const id = ++seq;
    pending.set(id, { ok, bad, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send("Runtime.enable");
  await send("Page.enable");
  return { send, errors, close: () => ws.close() };
}

const evaluate = async (cdp, expression) =>
  (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;

/** Injected once per page: find a visible control by its name and say where it is. */
const FINDER = `window.__patrolFind = (text, within) => {
  const root = (within && document.querySelector(within)) || document;
  const els = [...root.querySelectorAll('button,a,[role=button],[role=menuitem],[role=tab],[role=option],[role=link],summary,label,[tabindex]')];
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden'; };
  const name = (el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const visible = els.filter(shown);
  const el = visible.find((e) => name(e) === text) || visible.find((e) => name(e).startsWith(text));
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};`;

const FREEZE = `*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}`;

const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

async function mouse(cdp, at, button) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button, clickCount: 1 });
}

async function step(cdp, [kind, ...args], label) {
  if (kind === "wait") return sleep(args[0]);
  if (kind === "settings") {
    await evaluate(cdp, `window.dispatchEvent(new CustomEvent("open-settings", { detail: ${JSON.stringify(args[0])} }))`);
    return sleep(900);
  }
  if (kind === "key") {
    const [key, mods = []] = args;
    const modifiers = mods.reduce((sum, m) => sum + MODIFIERS[m], 0);
    const code = `Key${key.toUpperCase()}`;
    const keyCode = key.toUpperCase().charCodeAt(0);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, modifiers, windowsVirtualKeyCode: keyCode });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: keyCode });
    return sleep(700);
  }
  const text = label(args[0]);
  const at = await evaluate(cdp, `window.__patrolFind(${JSON.stringify(text)}, ${JSON.stringify(args[1] ?? null)})`);
  if (!at) throw new Error(`找不到「${text}」`);
  await mouse(cdp, at, kind === "rclick" ? "right" : "left");
  return sleep(700);
}

async function shoot(cdp, view, variant, lang, labelOf) {
  const [width, height] = variant.size;
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: variant.scale, mobile: Boolean(variant.phone) });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: Boolean(variant.phone) });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: variant.scheme }] });
  const query = `?lang=${lang}${variant.phone ? "&platform=ios" : ""}${view.query ?? ""}`;
  cdp.errors.length = 0;
  // Every shot starts from a first visit: the app remembers the last tab, the
  // library layout and more in storage, and one shot must not set up the next.
  await cdp.send("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "local_storage,session_storage" });
  await cdp.send("Page.navigate", { url: `${ORIGIN}${view.path}${query}` });
  for (const until = Date.now() + 15_000; Date.now() < until; await sleep(150)) {
    if (await evaluate(cdp, "document.readyState === 'complete' && !!document.querySelector('#root > *')")) break;
  }
  await evaluate(cdp, `${FINDER}; const s = document.createElement('style'); s.textContent = ${JSON.stringify(FREEZE)}; document.head.append(s); true`);
  await sleep(view.settle ?? 1500);
  let problem = null;
  try {
    for (const s of view.steps ?? []) await step(cdp, s, labelOf);
    await sleep(500);
    if (view.expect && !(await evaluate(cdp, `[...document.querySelectorAll(${JSON.stringify(view.expect)})].some((e) => e.getBoundingClientRect().width > 0)`))) {
      problem = "该打开的弹窗没出现";
    }
  } catch (error) {
    problem = error.message;
  }
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  if (cdp.errors.length) problem = [problem, `页面报错：${cdp.errors[0]}`].filter(Boolean).join("；");
  return { data, problem };
}

function galleryHtml(views, shots) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const rows = views.map((view, i) => {
    const cells = VARIANTS.map((variant) => {
      const shot = shots.get(`${view.id}-${variant.id}`);
      if (!shot) return `<td class="none">${view.desktopOnly && variant.phone ? "只有电脑版" : "—"}</td>`;
      return `<td class="${variant.phone ? "phone" : "desk"}"><a href="shots/${view.id}-${variant.id}.png"><img src="shots/${view.id}-${variant.id}.png" alt=""></a>${shot.problem ? `<div class="warn">⚠ ${esc(shot.problem)}</div>` : ""}</td>`;
    }).join("");
    return `<tr><th><span>${i + 1}</span>${esc(view.name)}<small>${esc(view.id)}</small></th>${cells}</tr>`;
  }).join("\n");
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Lantern 发版前巡检</title><style>
body{margin:0;padding:24px;background:#f5f1e8;color:#1f1b16;font:14px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif}
h1{font-size:22px;margin:0 0 4px}p{margin:0 0 16px;color:#6c6358}
table{border-collapse:separate;border-spacing:10px 12px}th{text-align:left;vertical-align:top;width:150px;font-weight:600}
th span{display:inline-block;min-width:26px;color:#a04c19}th small{display:block;color:#9a9084;font-weight:400}
thead th{font-weight:500;color:#6c6358}td{vertical-align:top}td img{display:block;border-radius:8px;box-shadow:0 0 0 .5px rgba(60,45,20,.25)}
td.desk img{width:336px}td.phone img{width:118px}td.none{color:#9a9084;font-size:12px;width:118px}
.warn{color:#b33a2e;font-size:12px;max-width:336px;margin-top:4px}
</style></head><body><h1>Lantern 发版前巡检 · 全部页面和弹窗</h1><p>${esc(new Date().toLocaleString("zh-CN"))} · 浏览器测试环境（真实前端，模拟后端）· 点图看原图</p>
<table><thead><tr><th></th>${VARIANTS.map((v) => `<th>${v.name}</th>`).join("")}</tr></thead><tbody>
${rows}
</tbody></table></body></html>`;
}

// ── main ───────────────────────────────────────────────────────────────────

async function runChecks(argv, lines) {
  const skipRust = argv.includes("--no-rust");
  const logs = join(OUT, "logs");
  mkdirSync(logs, { recursive: true });
  let failed = 0;
  console.log("\n一、检查\n");
  for (const check of CHECKS) {
    if (check.id === "rust" && skipRust) {
      console.log(`  – ${check.name}：跳过（--no-rust）`);
      lines.push(`- ${check.name}：跳过`);
      continue;
    }
    const tty = process.stdout.isTTY;
    if (tty) process.stdout.write(`  … ${check.name}`);
    const log = join(logs, `${check.id}.log`);
    const result = await run(check, log);
    if (tty) process.stdout.write("\r\x1b[2K");
    if (result.ok) {
      console.log(`  ✓ ${check.name}（${seconds(result.ms)}）`);
      lines.push(`- ✓ ${check.name}（${seconds(result.ms)}）`);
    } else {
      failed++;
      const tail = result.out.trimEnd().split("\n").slice(-12).map((l) => `      ${l}`).join("\n");
      console.log(`  ✗ ${check.name}（${seconds(result.ms)}）— 完整输出：${relative(ROOT, log)}\n${tail}`);
      lines.push(`- ✗ ${check.name} — 完整输出 \`${relative(ROOT, log).split(sep).join("/")}\``);
    }
  }
  return failed;
}

async function runGallery(argv, lines) {
  const lang = argv.find((a) => a.startsWith("--lang="))?.slice(7) ?? "zh";
  const only = argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
  const strings = JSON.parse(read(`src/i18n/${lang}.json`));
  const labelOf = (label) => (label.startsWith("t:") ? strings[label.slice(2)] ?? label.slice(2) : label);
  const views = only ? VIEWS.filter((v) => only.includes(v.id)) : VIEWS;
  const shotsDir = join(OUT, "shots");
  if (!only) rmSync(shotsDir, { recursive: true, force: true });
  mkdirSync(shotsDir, { recursive: true });

  console.log("\n二、拍全部页面和弹窗\n");
  const gaps = coverage();
  for (const d of gaps.missingDialogs) console.log(`  ⚠ ${d} 没有图，也没写为什么拍不到（scripts/patrol.mjs 的 VIEWS / NOT_SHOT）`);

  let harness = null;
  let chrome = null;
  const shots = new Map();
  let problems = 0;
  try {
    harness = await ensureHarness();
    chrome = await launchChrome();
    const cdp = await connect(chrome.port);
    for (const view of views) {
      for (const variant of VARIANTS) {
        if (view.desktopOnly && variant.phone) continue;
        const { data, problem } = await shoot(cdp, view, variant, lang, labelOf);
        writeFileSync(join(shotsDir, `${view.id}-${variant.id}.png`), Buffer.from(data, "base64"));
        shots.set(`${view.id}-${variant.id}`, { problem });
        if (problem) problems++;
      }
      const bad = VARIANTS.map((v) => shots.get(`${view.id}-${v.id}`)?.problem).filter(Boolean);
      console.log(`  ${bad.length ? "⚠" : "✓"} ${view.name}${bad.length ? `：${bad[0]}` : ""}`);
    }
    const html = galleryHtml(views, shots);
    writeFileSync(join(OUT, "index.html"), html);

    // The overview is the gallery page itself, photographed top to bottom.
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: pathToFileURL(join(OUT, "index.html")).href });
    for (const until = Date.now() + 20_000; Date.now() < until; await sleep(200)) {
      if (await evaluate(cdp, "document.readyState === 'complete' && [...document.images].every((i) => i.complete)")) break;
    }
    const size = await evaluate(cdp, "({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: size.w, height: size.h, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const { data } = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 82, captureBeyondViewport: true });
    writeFileSync(join(OUT, "overview.jpg"), Buffer.from(data, "base64"));
    cdp.close();
  } finally {
    if (chrome) {
      chrome.child.kill("SIGKILL");
      try {
        rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* the OS cleans tmpdir */
      }
    }
    if (harness) harness.kill("SIGTERM");
  }
  console.log(`\n  ${shots.size} 张图 → ${relative(ROOT, join(OUT, "overview.jpg"))}（总览），${relative(ROOT, join(OUT, "index.html"))}（点开看大图）`);
  lines.push(`- ${shots.size} 张图，${problems} 张有问题；总览 \`dist/patrol/overview.jpg\`，大图 \`dist/patrol/index.html\``);
  for (const [name, why] of Object.entries(NOT_SHOT)) lines.push(`  - 没拍：${name} — ${why}`);
  return problems;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const argv = process.argv.slice(2);
  mkdirSync(OUT, { recursive: true });
  const lines = [`# 发版前巡检 ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`, ""];
  let failed = 0;
  let problems = 0;
  if (!argv.includes("--shots-only")) {
    lines.push("## 检查", "");
    failed = await runChecks(argv, lines);
    lines.push("");
  }
  if (!argv.includes("--checks-only")) {
    lines.push("## 页面和弹窗", "");
    problems = await runGallery(argv, lines);
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "report.md"), `${lines.join("\n")}\n`);
  console.log(
    failed
      ? `\n结论：${failed} 项检查没过，先修再发版。结论写在 dist/patrol/report.md。`
      : `\n结论：检查全部通过${problems ? `；${problems} 张图有提示，看总览图里标 ⚠ 的格子` : ""}。把 dist/patrol/overview.jpg 给 maple 扫一眼。`,
  );
  process.exit(failed ? 1 : 0);
}
