#!/usr/bin/env node
/**
 * The current docs say what the code does, and keep saying it.
 *
 * A doc that drifts from the code is worse than no doc: the next person (or
 * agent) follows it. Nothing builds docs, so nothing fails when they rot. This
 * is the part that fails. Each section below is one way docs have rotted in
 * this repo, and the fix it asks for:
 *
 *   links       a Markdown link points at a file that is not there
 *   code-refs   a comment in the code names a doc that has moved
 *   paths       a current doc names a repo path that does not exist
 *   indexes     a docs directory's README misses a file it holds
 *   map         docs/arch/map.md misses a directory, or lists a gone one
 *   generated   a table generated from code no longer matches the code
 *   facts       a number a rule states (type scale, control width) no longer
 *               matches the number in the code
 *   archive     a historical doc has lost its "do not change code from this" line
 *
 * "Current" docs are the ones that describe the code as it is now (listed in
 * CURRENT below and in docs/README.md). Plans, specs and archives describe what
 * was or will be, and only their links are checked.
 *
 *   node scripts/check-docs.mjs           check; exit 1 on any finding
 *   node scripts/check-docs.mjs --fix     also repair what is mechanical:
 *                                         repoint moved links and code refs,
 *                                         regenerate generated tables, add
 *                                         missing map rows (which still need
 *                                         a description, so still fail)
 *
 * Runs in seconds; no network, no build.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDocLinks, maskNonProse } from "./check-doc-links.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = process.argv.includes("--fix");

/** The banner every file under an `archive/` directory opens with. */
export const ARCHIVE_MARK = "历史记录，不要据此改代码";

// ── files ──────────────────────────────────────────────────────────────────

/** Tracked and new (not ignored) files, repo-relative with `/`. */
export function repoFiles(root = ROOT) {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split("\0").filter((f) => f && existsSync(join(root, f)));
  } catch {
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "target") continue;
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(rel);
        else found.push(rel);
      }
    };
    walk("");
    return found;
  }
}

const FILES = repoFiles();
const FILE_SET = new Set(FILES);
const DIR_SET = new Set();
for (const file of FILES) {
  let dir = posix.dirname(file);
  while (dir !== "." && !DIR_SET.has(dir)) {
    DIR_SET.add(dir);
    dir = posix.dirname(dir);
  }
}
const exists = (rel) => FILE_SET.has(rel) || DIR_SET.has(rel.replace(/\/$/, "")) || existsSync(join(ROOT, rel));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/**
 * Docs that describe the code as it is now. Their paths and facts are checked.
 * docs/README.md says the same in prose; keep the two together.
 */
export const CURRENT = [
  "AGENTS.md",
  "CLAUDE.md",
  "docs/README.md",
  /^docs\/arch\/[^/]+\.md$/,
  /^docs\/design\/[^/]+\.md$/,
  /^docs\/guide\/[^/]+\.md$/,
  "docs/releases/README.md",
  "harness/README.md",
  "scripts/perf/README.md",
  "public/foliate-js/LANTERN.md",
  /^\.agents\/skills\/[^/]+\/SKILL\.md$/,
];
const isCurrent = (file) => CURRENT.some((rule) => (typeof rule === "string" ? rule === file : rule.test(file)));

// ── findings ───────────────────────────────────────────────────────────────

const findings = [];
let repaired = 0;
function report(section, where, problem, fix) {
  findings.push({ section, where, problem, fix });
}

// ── links ──────────────────────────────────────────────────────────────────

async function checkLinks() {
  const { broken, fixed } = await checkDocLinks({ fix: FIX });
  repaired += fixed;
  for (const { where, label, target } of broken) {
    report("links", where, `[${label}](${target}) points at nothing`,
      "Repoint it to where the file lives now, or drop the link. `--fix` repoints a file that moved into archive/.");
  }
}

// ── code-refs ──────────────────────────────────────────────────────────────

const CODE_REF = /\bdocs\/[A-Za-z0-9_.\/-]+?\.(?:md|html)\b/g;
const CODE_ROOTS = /^(?:src|src-tauri\/src|src-tauri\/tests|scripts|harness|tests|\.github|\.agents|\.claude)\//;
const DOC_FILES = FILES.filter((f) => f.startsWith("docs/"));

/** Where a doc named by a stale path most likely went: the one doc with that name. */
function relocate(path) {
  const name = posix.basename(path);
  // Numbered plans inherited from Quill gained a `q` prefix (30-… → q30-…).
  const names = /^\d/.test(name) ? [name, `q${name}`] : [name];
  const hits = DOC_FILES.filter((f) => names.includes(posix.basename(f)));
  const pick = (list) => (list.length === 1 ? list[0] : null);
  const section = path.split("/").slice(0, 2).join("/");
  return pick(hits)
    ?? pick(hits.filter((f) => f.startsWith(`${section}/`)))
    ?? pick(hits.filter((f) => f.startsWith(`${section}/`) && f.includes("/archive/")));
}

function checkCodeRefs() {
  for (const file of FILES) {
    if (!CODE_ROOTS.test(file) || !/\.(?:ts|tsx|mjs|cjs|js|rs|css|ya?ml|sh|py|md|json|swift|kt)$/.test(file)) continue;
    if (file === "scripts/check-docs.mjs") continue;
    const text = read(file);
    let next = text;
    for (const match of text.matchAll(CODE_REF)) {
      const path = match[0];
      if (exists(path)) continue;
      const moved = relocate(path);
      if (FIX && moved) {
        next = next.split(path).join(moved);
        repaired += 1;
        continue;
      }
      report("code-refs", `${file}:${lineOf(text, match.index)}`, `names ${path}, which does not exist`,
        moved ? `It moved to ${moved}. \`--fix\` rewrites it.` : "Point it at the doc that covers this now, or drop the reference.");
    }
    if (next !== text) writeFileSync(join(ROOT, file), next);
  }
}

// ── paths ──────────────────────────────────────────────────────────────────

const KNOWN_ROOTS = /^(?:src|src-tauri|docs|scripts|harness|public|tests|assets|design|\.github|\.agents|\.claude)\//;
/** Where a short path in a doc is usually rooted: `commands/settings.rs` means src-tauri/src/commands/. */
const SEARCH_ROOTS = ["", "src", "src/components", "src/pages", "src-tauri", "src-tauri/src", "public", "public/foliate-js", "scripts", ".github/workflows", "harness"];

function looksLikePath(token) {
  if (!token.includes("/") || /\s/.test(token)) return false;
  if (/:\/\/|^@|^\/\/|[<>{}$|…]|\.\.\.|^~|^\/(?:Users|tmp|mnt|home|var|opt|Applications|System|Library)\b/.test(token)) return false;
  if (KNOWN_ROOTS.test(token)) return true;
  // A short path: needs a file extension the repo actually uses.
  return /\.(?:ts|tsx|mjs|cjs|js|rs|css|json|ya?ml|md|html|sql|sh|py|toml|plist|swift|kt)$/.test(token);
}

/** `src/foo.ts:12`, `src/foo.ts#L3`, trailing punctuation: the path alone. */
function cleanPath(token) {
  return token.replace(/[),.;:'"]+$/, "").replace(/#.*$/, "").replace(/:\d+(?:-\d+)?$/, "");
}

/** Build output and caches are named in docs on purpose and never committed. */
function gitIgnored(path) {
  try {
    execFileSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function resolvesFrom(docDir, path) {
  const literal = path.includes("*") ? path.slice(0, path.indexOf("*")).replace(/[^/]*$/, "") : path;
  if (!literal) return true;
  const target = literal.replace(/\/$/, "");
  const bases = [docDir, ...SEARCH_ROOTS];
  for (const base of bases) {
    const candidate = posix.normalize(base ? `${base}/${target}` : target);
    if (candidate.startsWith("..")) continue;
    if (exists(candidate)) return true;
  }
  return bases.some((base) => gitIgnored(posix.normalize(base ? `${base}/${target}` : target)));
}

function checkPaths() {
  for (const file of FILES.filter(isCurrent)) {
    const text = read(file);
    // Code fences and HTML comments are examples and placeholders; inline code
    // and prose are claims about the repo.
    const prose = text
      .replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/~~~[\s\S]*?(?:~~~|$)/g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => m.replace(/[^\n]/g, " "));
    const docDir = posix.dirname(file) === "." ? "" : posix.dirname(file);
    const seen = new Set();
    let next = text;
    const consider = (token, index) => {
      const path = cleanPath(token);
      if (!looksLikePath(path) || seen.has(path)) return;
      seen.add(path);
      if (resolvesFrom(docDir, path)) return;
      // A doc that moved (into `archive/`, usually) is followed, like a link.
      const moved = FIX && /^docs\/.+\.(?:md|html)$/.test(path) ? relocate(path) : null;
      if (moved) {
        next = next.split(path).join(moved);
        repaired += 1;
        return;
      }
      report("paths", `${file}:${lineOf(text, index)}`, `names \`${path}\`, which is not in the repo`,
        "Update it to the file's current path, or remove the mention if the file is gone.");
    };
    for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
      for (const token of match[1].split(/\s+/)) consider(token, match.index);
    }
    const bare = prose.replace(/`[^`\n]*`/g, (m) => m.replace(/[^\n]/g, " ")).replace(/\]\([^)]*\)/g, "]");
    for (const match of bare.matchAll(/(?<![\w./-])(?:src|src-tauri|docs|scripts|harness|public|tests|\.github)\/[A-Za-z0-9_.\/*-]+/g)) {
      consider(match[0], match.index);
    }
    if (next !== text) writeFileSync(join(ROOT, file), next);
  }
}

// ── indexes ────────────────────────────────────────────────────────────────

/** Directories whose README promises to list every file in them. */
const INDEXED = ["docs/impls", "docs/guide", "docs/features", "docs/roadmap", "docs/releases"];

function checkIndexes() {
  for (const dir of INDEXED) {
    const readme = `${dir}/README.md`;
    if (!exists(readme)) continue;
    const text = read(readme);
    const listed = new Set([...text.matchAll(/\]\(([^)\s#]+)/g)].map((m) => posix.normalize(posix.join(dir, m[1]))));
    for (const file of FILES) {
      if (posix.dirname(file) !== dir || file === readme || /\/TEMPLATE\.md$/.test(file)) continue;
      if (/^v\d/.test(posix.basename(file))) continue; // release notes are listed by release.yml, not by hand
      if (listed.has(file)) continue;
      report("indexes", readme, `does not list ${posix.basename(file)}`,
        `Add a line for it in ${readme} (what it is, whether it still owes work), or move it to ${dir}/archive/ if it is history.`);
    }
  }
}

// ── map ────────────────────────────────────────────────────────────────────

const MAP = "docs/arch/map.md";
const MAP_BLOCK = /<!-- map: (\S+)(?: \(([^)]*)\))? -->\n([\s\S]*?)<!-- \/map -->/g;

/** What a `<!-- map: path (dirs, *.rs) -->` block must list, from the repo. */
export function mapEntries(path, options, dirs = DIR_SET, files = FILES) {
  const base = path === "." ? "" : `${path}/`;
  const wanted = new Set();
  const opts = (options ?? "dirs").split(",").map((s) => s.trim()).filter(Boolean);
  for (const opt of opts) {
    if (opt.startsWith("classes:")) {
      // `<!-- map: src/index.css (classes:motion-) -->`: every `.motion-…` class the stylesheet defines.
      const prefix = opt.slice("classes:".length);
      const css = readFileSync(join(ROOT, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(new RegExp(`\\.(${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\w-]*)`, "g"))) wanted.add(`.${m[1]}`);
    } else if (opt === "dirs") {
      for (const dir of dirs) {
        if (!dir.startsWith(base)) continue;
        const rest = dir.slice(base.length);
        if (rest && !rest.includes("/")) wanted.add(`${rest}/`);
      }
    } else {
      const pattern = new RegExp(`^${opt.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
      for (const file of files) {
        if (!file.startsWith(base)) continue;
        const rest = file.slice(base.length);
        if (!rest.includes("/") && pattern.test(rest)) wanted.add(rest);
      }
    }
  }
  return wanted;
}

/** `| \`name/\` | what it owns |` rows → name → description. */
export function mapRows(body) {
  const rows = new Map();
  for (const line of body.split("\n")) {
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 2) continue;
    const name = /^`([^`]+)`$/.exec(cells[0])?.[1];
    if (name) rows.set(name, cells.slice(1).join(" | "));
  }
  return rows;
}

function checkMap() {
  if (!exists(MAP)) {
    report("map", MAP, "is missing", "Restore docs/arch/map.md: it is the directory map every agent reads first.");
    return;
  }
  const text = read(MAP);
  let next = text;
  for (const match of text.matchAll(MAP_BLOCK)) {
    const [block, path, options, body] = match;
    const where = `${MAP}:${lineOf(text, match.index)}`;
    if (!DIR_SET.has(path) && path !== "." && !FILE_SET.has(path)) {
      report("map", where, `maps ${path}/, which no longer exists`, "Remove the block, or point it at where that code went.");
      continue;
    }
    const wanted = mapEntries(path, options);
    const rows = mapRows(body);
    const missing = [...wanted].filter((name) => !rows.has(name)).sort();
    const gone = [...rows.keys()].filter((name) => !wanted.has(name));
    for (const name of missing) {
      report("map", where, `${path}/${name} is not on the map`,
        "Add a row saying what it owns and when to change it. `--fix` adds the row; you write the description.");
    }
    for (const name of gone) {
      report("map", where, `lists ${path}/${name}, which no longer exists`, "Delete the row (`--fix` does).");
    }
    for (const [name, description] of rows) {
      if (wanted.has(name) && (!description || /^TODO\b/.test(description))) {
        report("map", where, `${path}/${name} has no description`, "Say in one line what it owns and when you would change it.");
      }
    }
    if (FIX && (missing.length || gone.length)) {
      const lines = body.split("\n");
      const kept = lines.filter((line) => {
        const name = /^\|\s*`([^`]+)`/.exec(line)?.[1];
        return !name || !gone.includes(name);
      });
      const insertAt = kept.length && kept[kept.length - 1] === "" ? kept.length - 1 : kept.length;
      kept.splice(insertAt, 0, ...missing.map((name) => `| \`${name}\` | TODO: say what it owns |`));
      next = next.replace(block, block.replace(body, kept.join("\n")));
      repaired += missing.length + gone.length;
    }
  }
  if (next !== text) writeFileSync(join(ROOT, MAP), next);
}

// ── generated ──────────────────────────────────────────────────────────────

/** Top-level keys of a YAML block that starts at a top-level `key:` line. */
function yamlTopBlock(text, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^(?:${key}|"${key}"|'${key}'|true)\\s*:`).test(l));
  if (start < 0) return [];
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length && !/^\S/.test(lines[i].replace(/^#.*/, "")) ; i++) out.push(lines[i]);
  return out;
}

function workflowTriggers(text) {
  const block = yamlTopBlock(text, "on");
  const head = block[0]?.replace(/^[^:]+:\s*/, "").replace(/#.*$/, "").trim() ?? "";
  const keys = [];
  if (head && head !== "") {
    for (const k of head.replace(/[[\]]/g, "").split(",")) if (k.trim()) keys.push(k.trim());
  }
  const body = block.slice(1).map((l) => l.replace(/\s+#.*$/, ""));
  for (const line of body) {
    const m = /^ {2}([a-z_]+)\s*:/.exec(line);
    if (m) keys.push(m[1]);
  }
  const has = (k) => keys.includes(k);
  const section = (k) => {
    const start = body.findIndex((l) => new RegExp(`^ {2}${k}\\s*:`).test(l));
    if (start < 0) return "";
    const out = [];
    for (let i = start + 1; i < body.length && /^ {4,}/.test(body[i]); i++) out.push(body[i]);
    return out.join("\n");
  };
  const words = [];
  if (has("pull_request") || has("pull_request_target")) words.push(/\bpaths\s*:/.test(section("pull_request")) ? "PR (some paths)" : "PR");
  if (has("push")) {
    const push = section("push");
    if (/\btags\s*:/.test(push)) words.push("tag push");
    else words.push(/\bpaths\s*:/.test(push) ? "push to main (some paths)" : "push to main");
  }
  if (has("schedule")) words.push("schedule");
  if (has("workflow_run")) words.push("after another workflow");
  if (has("workflow_call")) words.push("called by others");
  if (has("workflow_dispatch")) words.push("manual");
  if (has("release")) words.push("release");
  return words.join(", ") || "—";
}

const GENERATORS = {
  /** Every workflow, what starts it. */
  workflows() {
    const rows = FILES.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).sort().map((file) => {
      const text = read(file);
      const name = /^name:\s*(.+)$/m.exec(text)?.[1].trim().replace(/^["']|["']$/g, "") ?? posix.basename(file);
      return `| ${name} | \`${posix.basename(file)}\` | ${workflowTriggers(text)} |`;
    });
    return ["| Workflow | File | Starts on |", "| --- | --- | --- |", ...rows].join("\n");
  },
  /** Every npm script. */
  "npm-scripts"() {
    const scripts = JSON.parse(read("package.json")).scripts;
    const rows = Object.entries(scripts).map(([name, command]) =>
      `| \`npm run ${name}\` | \`${command.replace(/\|/g, "\\|")}\` |`);
    return ["| Command | Runs |", "| --- | --- |", ...rows].join("\n");
  },
  /** The router's pages, from src/App.tsx. */
  routes() {
    const text = read("src/App.tsx");
    const rows = [];
    for (const m of text.matchAll(/<Route\s+path="([^"]+)"\s+element=\{([\s\S]*?)\}\s*\/>/g)) {
      const components = [...m[2].matchAll(/<([A-Z]\w*)\s*\/>/g)].map((c) => c[1]);
      const page = components.at(-1) ?? "?";
      const file = FILES.find((f) => f === `src/pages/${page}.tsx`) ?? FILES.find((f) => f.endsWith(`/${page}.tsx`));
      rows.push(`| \`${m[1]}\` | \`${page}\` | ${file ? `\`${file}\`` : "—"} |`);
    }
    return ["| Path | Page | File |", "| --- | --- | --- |", ...rows].join("\n");
  },
  /** Every scripts/check-*.mjs, the first line of its header, and what runs it. */
  checks() {
    const pkg = JSON.parse(read("package.json")).scripts;
    const workflows = FILES.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).map((f) => [f, read(f)]);
    const rows = FILES.filter((f) => /^scripts\/check-[^/]+\.mjs$/.test(f)).sort().map((file) => {
      const header = /\/\*\*\s*\n\s*\*\s*([^\n]+)/.exec(read(file))?.[1].trim() ?? "";
      const name = posix.basename(file);
      const by = [
        ...Object.entries(pkg).filter(([, cmd]) => cmd.includes(name)).map(([k]) => `\`npm run ${k}\``),
        ...workflows.filter(([, text]) => text.includes(name)).map(([f]) => `\`${posix.basename(f)}\``),
      ];
      // A check that is a library of another runs wherever that one does.
      if (!by.length) {
        const host = FILES.filter((f) => /^scripts\/check-[^/]+\.mjs$/.test(f) && f !== file).find((f) => read(f).includes(`./${name}`));
        if (host) by.push(`imported by \`${posix.basename(host)}\``);
      }
      return `| \`${file}\` | ${header.replace(/\|/g, "\\|")} | ${by.join(", ") || "**nothing — wire it up**"} |`;
    });
    return ["| Script | What it holds | Run by |", "| --- | --- | --- |", ...rows].join("\n");
  },
};

/** `--name: value;` declarations inside the blocks of src/index.css whose selector matches. */
function cssVars(selectorTest) {
  const css = read("src/index.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const vars = new Map();
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = block[1].trim().split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
    if (!selectorTest(selector)) continue;
    for (const d of block[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) if (!vars.has(d[1])) vars.set(d[1], d[2].replace(/\s+/g, " ").trim());
  }
  return vars;
}
const themeVars = () => cssVars((sel) => /^@theme\b/.test(sel) || sel === ":root");
const darkVars = () => cssVars((sel) => /^\.dark,? \.scheme-dark$/.test(sel.replace(/\s+/g, " ")));
const cell = (v) => `\`${v.replace(/\|/g, "\\|")}\``;

function tokenTable(prefix, { header, describe = (name) => name, dark = false }) {
  const light = themeVars();
  const night = dark ? darkVars() : new Map();
  const rows = [...light].filter(([name]) => name.startsWith(prefix) && !name.includes("--line-height"))
    .map(([name, value]) => {
      const cols = [cell(name), describe(name.slice(prefix.length), name), cell(value)];
      if (dark) cols.push(night.has(name) ? cell(night.get(name)) : "same");
      return `| ${cols.join(" | ")} |`;
    });
  const separator = `|${" --- |".repeat(header.split("|").length - 2)}`;
  return [header, separator, ...rows].join("\n");
}

Object.assign(GENERATORS, {
  "tokens-color"() {
    const use = (n) => (/^bg-|^overlay$|^progress-|^reader-.*-bg$/.test(n) ? [`bg-${n}`]
      : /^text-|^on-|-text$|^link/.test(n) ? [`text-${n}`]
      : /^border|-border$/.test(n) ? [`border-${n}`]
      : [`bg-${n}`, `text-${n}`, `border-${n}`]);
    return tokenTable("--color-", { header: "| Token | In a class | Light | Dark |", dark: true, describe: (n) => use(n).map((c) => `\`${c}\``).join(" / ") });
  },
  "tokens-type"() {
    const vars = themeVars();
    const rows = [...vars].filter(([n]) => /^--text-[a-z]+$/.test(n)).map(([n, v]) =>
      `| \`text-${n.slice(7)}\` | ${v} | ${vars.get(`${n}--line-height`) ?? "—"} |`);
    return ["| Class | Size | Line height |", "| --- | --- | --- |", ...rows].join("\n");
  },
  "tokens-radius"() {
    return tokenTable("--radius-", { header: "| Token | In a class | Value |", describe: (n) => `\`rounded-${n}\`` });
  },
  "tokens-shadow"() {
    return tokenTable("--shadow-", { header: "| Token | In a class | Value |", describe: (n) => `\`shadow-${n}\`` });
  },
  "tokens-spacing"() {
    return tokenTable("--spacing-", { header: "| Token | In a class | Value |", describe: (n) => `\`p-${n}\`, \`gap-${n}\`, \`h-${n}\` …` });
  },
  "tokens-layer"() {
    const css = read("src/index.css");
    const rows = [...css.matchAll(/^\s*(--layer-([\w-]+))\s*:\s*(\d+);\s*\/\*\s*(.*?)\s*\*\//gm)]
      .map((m) => `| ${cell(m[1])} | \`z-(${m[1]})\` | ${m[3]} | ${m[4].replace(/\|/g, "\\|")} |`);
    return ["| Token | In a class | Value | For |", "| --- | --- | --- | --- |", ...rows].join("\n");
  },
  "tokens-motion"() {
    const vars = cssVars((sel) => sel === ":root");
    const rows = [...vars].filter(([n]) => /^--(?:motion|ease|spring)-/.test(n)).map(([n, v]) => `| ${cell(n)} | ${cell(v.length > 48 ? `${v.slice(0, 45)}…` : v)} |`);
    return ["| Token | Value (springs: the fallback for engines without `linear()`) |", "| --- | --- |", ...rows].join("\n");
  },
  async "design-rules"() {
    const { RULES } = await import("./check-design.mjs");
    const rows = RULES.map((r) => `| \`${r.id}\` | ${r.title} | ${r.fix.replace(/\|/g, "\\|")} |`);
    return ["| Rule | Fails on | Do instead |", "| --- | --- | --- |", ...rows].join("\n");
  },
  terms() {
    const { terms } = JSON.parse(read("docs/design/terms.json"));
    const rows = terms.map((t) => {
      const retired = [...(t.retired?.zh ?? []), ...(t.retired?.en ?? [])];
      return `| ${t.zh} | ${t.en} | ${t.what} | ${retired.length ? retired.join("、") : "—"} |`;
    });
    return ["| 中文 | English | What it names | Retired names (the check rejects them) |", "| --- | --- | --- | --- |", ...rows].join("\n");
  },
});

const GENERATED_BLOCK = /<!-- generated: ([\w-]+) -->\n([\s\S]*?)\n?<!-- \/generated -->/g;

async function checkGenerated() {
  for (const file of FILES.filter((f) => f.endsWith(".md"))) {
    const text = read(file);
    if (!text.includes("<!-- generated: ")) continue;
    let next = text;
    for (const match of text.matchAll(GENERATED_BLOCK)) {
      const [block, name, body] = match;
      const generate = GENERATORS[name];
      const where = `${file}:${lineOf(text, match.index)}`;
      if (!generate) {
        report("generated", where, `asks for a generated table "${name}" that no generator makes`,
          `Use one of: ${Object.keys(GENERATORS).join(", ")}.`);
        continue;
      }
      const fresh = await generate();
      if (fresh.trim() === body.trim()) continue;
      if (FIX) {
        next = next.replace(block, `<!-- generated: ${name} -->\n${fresh}\n<!-- /generated -->`);
        repaired += 1;
      } else {
        report("generated", where, `the "${name}" table no longer matches the code`,
          "Do not edit it by hand: run `npm run check:docs -- --fix` to regenerate it.");
      }
    }
    if (next !== text) writeFileSync(join(ROOT, file), next);
  }
}

// ── facts ──────────────────────────────────────────────────────────────────

/**
 * Numbers that rules state in prose. The rule's words are not changed here;
 * the check only says when the code and the words disagree, so whoever moved
 * the number decides which side is right.
 */
const FACTS = [
  {
    doc: "CLAUDE.md",
    what: "the type scale",
    fromDoc: (text) => Object.fromEntries([...text.matchAll(/`text-([a-z]+)` (\d+)/g)].map((m) => [m[1], m[2]])),
    fromCode: () => Object.fromEntries([...read("src/index.css").matchAll(/^\s*--text-([a-z]+):\s*(\d+)px;/gm)].map((m) => [m[1], m[2]])),
    code: "src/index.css",
  },
  {
    doc: "CLAUDE.md",
    what: "ROW_CONTROL_WIDTH",
    fromDoc: (text) => ({ ROW_CONTROL_WIDTH: /`ROW_CONTROL_WIDTH` \((\d+)\)/.exec(text)?.[1] }),
    fromCode: () => ({ ROW_CONTROL_WIDTH: /export const ROW_CONTROL_WIDTH\s*=\s*"[^"]*\bw-\[(\d+)px\]/.exec(read("src/components/settings/types.ts"))?.[1] }),
    code: "src/components/settings/types.ts",
  },
];

/** Backticked names in the first column of the table under a heading that matches. */
function tableNamesUnder(text, heading) {
  const at = text.search(heading);
  if (at < 0) return [];
  const rest = text.slice(at).split("\n").slice(1);
  const names = [];
  let inTable = false;
  for (const line of rest) {
    if (/^#/.test(line)) break;
    if (!line.startsWith("|")) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const first = line.split("|")[1] ?? "";
    for (const m of first.matchAll(/`([^`]+)`/g)) names.push(m[1]);
  }
  return names;
}

function cargoDependencies() {
  const names = new Set();
  let inDeps = false;
  for (const line of read("src-tauri/Cargo.toml").split("\n")) {
    const section = /^\s*\[([^\]]+)\]/.exec(line)?.[1];
    if (section) {
      inDeps = /dependencies$/.test(section);
      continue;
    }
    const name = inDeps && /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
    if (name) names.add(name);
  }
  return names;
}

/** A dependency a current doc describes is one the manifest still has. */
const DEPENDENCY_TABLES = [
  { doc: "docs/arch/overview.md", heading: /^#+ .*`package\.json`/m, manifest: "package.json",
    names: () => { const p = JSON.parse(read("package.json")); return new Set([...Object.keys(p.dependencies ?? {}), ...Object.keys(p.devDependencies ?? {})]); } },
  { doc: "docs/arch/overview.md", heading: /^#+ .*`Cargo\.toml`/m, manifest: "src-tauri/Cargo.toml", names: cargoDependencies },
];

function checkFacts() {
  for (const table of DEPENDENCY_TABLES) {
    if (!exists(table.doc)) continue;
    const have = table.names();
    for (const name of tableNamesUnder(read(table.doc), table.heading)) {
      if (have.has(name)) continue;
      report("facts", table.doc, `describes the dependency \`${name}\`, which ${table.manifest} does not have`,
        "Update the row to the package actually used, or remove it.");
    }
  }
  for (const fact of FACTS) {
    if (!exists(fact.doc) || !exists(fact.code)) continue;
    const said = fact.fromDoc(read(fact.doc));
    const is = fact.fromCode();
    for (const [key, value] of Object.entries(said)) {
      if (value === undefined) continue;
      if (is[key] === undefined) {
        report("facts", fact.doc, `states ${fact.what} \`${key}\` = ${value}, but ${fact.code} no longer has it`,
          "Either the code lost it by mistake, or the rule needs updating — ask maple before changing a rule's words.");
      } else if (is[key] !== value) {
        report("facts", fact.doc, `states ${fact.what} \`${key}\` = ${value}; ${fact.code} says ${is[key]}`,
          "Bring the code back in line, or (if the change was decided) ask maple to update the rule.");
      }
    }
  }
}

// ── archive ────────────────────────────────────────────────────────────────

/** The text with the archive banner on top; unchanged if it already has one. */
export function withArchiveBanner(text, file) {
  if (text.slice(0, 800).includes(ARCHIVE_MARK)) return text;
  if (file.endsWith(".html")) {
    const line = `<!-- ${ARCHIVE_MARK}。Historical record: do not change code based on this file. Current docs: docs/README.md -->`;
    const doctype = /^\s*<!doctype[^>]*>\s*\n?/i.exec(text);
    return doctype ? `${doctype[0].replace(/\n?$/, "\n")}${line}\n${text.slice(doctype[0].length)}` : `${line}\n${text}`;
  }
  return `> **${ARCHIVE_MARK}。** Historical record: do not change code based on this file. The current docs are listed in \`docs/README.md\`.\n\n${text}`;
}

export const isArchived = (file) => file.startsWith("docs/") && /(^|\/)archive\//.test(file)
  && /\.(?:md|html)$/.test(file) && posix.basename(file) !== "README.md";

function checkArchive() {
  for (const file of FILES.filter(isArchived)) {
    const text = read(file);
    if (text.slice(0, 800).includes(ARCHIVE_MARK)) continue;
    if (FIX) {
      writeFileSync(join(ROOT, file), withArchiveBanner(text, file));
      repaired += 1;
      continue;
    }
    report("archive", file, "is archived but does not say it is history",
      "Archive with `node scripts/archive-doc.mjs <file>`, which adds the banner (`--fix` here adds it too).");
  }
}

// ── run ────────────────────────────────────────────────────────────────────

const SECTIONS = { links: checkLinks, "code-refs": checkCodeRefs, paths: checkPaths, indexes: checkIndexes, map: checkMap, generated: checkGenerated, facts: checkFacts, archive: checkArchive };

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const started = Date.now();
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
  for (const [name, run] of Object.entries(SECTIONS)) {
    if (only && !only.includes(name)) continue;
    await run();
  }
  const ms = Date.now() - started;
  if (repaired) console.log(`docs: repaired ${repaired} thing${repaired === 1 ? "" : "s"} (review the diff).`);
  if (findings.length) {
    console.error(`\ndocs: ${findings.length} problem${findings.length === 1 ? "" : "s"} — the docs no longer match the repo.\n`);
    let section = "";
    for (const f of findings) {
      if (f.section !== section) {
        section = f.section;
        console.error(`[${section}]`);
      }
      console.error(`  ${f.where}  ${f.problem}`);
      console.error(`      → ${f.fix}`);
    }
    console.error(`\nWhat each section means: docs/guide/checks.md. ${FIX ? "" : "`npm run check:docs -- --fix` repairs the mechanical ones."}`);
    process.exitCode = 1;
  } else {
    console.log(`docs: current docs match the repo (${ms} ms).`);
  }
}
