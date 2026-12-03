#!/usr/bin/env node
// Condense run.sh output into one Markdown table of headline numbers.
//
//   node scripts/perf/summary.mjs <dir>                  one side
//   node scripts/perf/summary.mjs <before> <after>       before → after
//
// A side is one run's output directory, or a directory of runs (numbered
// subdirectories 1, 2, … as `run.sh compare` writes them). With several runs a
// side reports the median and the range; the change column compares medians.
//
// "slower?" marks a metric whose median got more than 5% worse AND by more than
// the before side's own spread (max − min across its runs). That is the
// project's rule for a suspected regression: re-run before concluding anything
// (scripts/perf/README.md). It needs at least two runs on the before side.
// Every metric here is lower-is-better.
//
// Reads only what the probes printed; a missing or failed probe shows as "—".
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const SLOWER_PCT = 5;

const read = (dir, name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
const jsonLines = (text) => text.split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const blocked = (text, label) => [...text.matchAll(new RegExp(`^${label}[^:]*: blocked=(\\d+)ms`, "gm"))].map((m) => Number(m[1]));
const num = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v));

// One run → Map(key → number). Repeated events inside a run (three lookups,
// two focuses) count as their median: one number per metric per run.
function metrics(dir) {
  const out = new Map();
  const add = (probe, metric, value) => { const n = num(value); if (n !== null) out.set(`${probe}|${metric}`, n); };

  for (const r of jsonLines(read(dir, "live-ranges.txt"))) {
    if (r.K !== 0 && r.K !== 10000) continue;
    add("live-ranges", `wrap 2,844 marks, ${r.K.toLocaleString("en")} live Ranges (ms)`, r.wrapMs);
    add("live-ranges", `unwrap 2,844 marks, ${r.K.toLocaleString("en")} live Ranges (ms)`, r.unwrapWithNormalizeMs);
  }
  const unit = (() => { try { return JSON.parse(read(dir, "mark-unit-costs.txt")); } catch { return null; } })();
  if (unit) {
    add("mark-unit-costs", "segment whole section (ms)", unit.segmentAllMs);
    add("mark-unit-costs", "getCFI per call (ms)", unit.getCFI_ms_per_call);
  }

  for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => /^marks-.*\.txt$/.test(f)).sort() : []) {
    const name = basename(file, ".txt");
    const text = read(dir, file);
    add(name, "one lookup saved, blocked (ms)", median(blocked(text, "one lookup saved")));
    add(name, "window focus, blocked (ms)", median(blocked(text, "window focus")));
    add(name, "chapter load, blocked (ms)", median(blocked(text, "chapter load")));
    add(name, "lookup of a new word, blocked (ms)", median(blocked(text, "lookup B")));
    add(name, "lookup of a new word, Ranges created", text.match(/^lookup B[^\n]* ranges=(\d+)/m)?.[1]);
    add(name, "lookup of a new word, layouts", text.match(/^lookup B[^\n]* layouts=(\d+)/m)?.[1]);
  }

  for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => /^shelf-.*\.txt$/.test(f)).sort() : []) {
    const s = jsonLines(read(dir, file))[0];
    if (!s) continue;
    const name = `${basename(file, ".txt")} (${s.N} books)`;
    add(name, "first covers on screen (ms)", s.firstCovers?.sinceNav);
    add(name, "list_books total (MB)", s.totalJsonMB);
    add(name, "renderer after scrolling to the end (MB)", s.rendererRssAfterAllMB);
    add(name, "long tasks, total (ms)", s.longTaskTotalMs);
  }

  const open = read(dir, "open.txt");
  add("open", "commands in the first ~3 s (startup)", open.match(/(\d+) IPC calls in first/)?.[1]);
  add("open", "shelf visible after navigation (ms)", open.match(/shelf visible (\d+)ms/)?.[1]);
  add("open", "click to reader ready (ms)", open.match(/\+\s*(\d+)ms reader\.open\.ready/)?.[1]);
  add("open", "page turn, same chapter: median paint (ms)", open.match(/same-chapter turns: n=\d+ median paint=(\d+)ms/)?.[1]);

  const cards = jsonLines(read(dir, "card.txt")).map((c) => c.cardShellMs).filter((v) => v != null);
  add("card", "click to card (ms, median of 5 words)", median(cards));
  const sw = jsonLines(read(dir, "switch.txt")).filter((x) => x.name);
  add("switch", "settings, first open (ms)", sw.find((x) => x.name.startsWith("settings.open(first"))?.ms);
  add("switch", "slowest other switch (ms)", sw.length > 1 ? Math.max(...sw.filter((x) => !x.name.startsWith("settings.open(first")).map((x) => x.ms)) : null);

  const backend = read(dir, "backend.txt");
  for (const m of backend.matchAll(/^PERF (.+) \/ foreground call latency: .* max=([\d.]+)ms/gm)) {
    add("backend", `foreground wait, worst (ms): ${m[1]}`, m[2]);
  }
  for (const m of backend.matchAll(/^PERF (.+): background took ([\d.]+)ms/gm)) {
    add("backend", `background took (ms): ${m[1]}`, m[2]);
  }
  return out;
}

// A side: its runs (numbered subdirectories) or the directory itself.
function side(dir) {
  const runs = existsSync(dir)
    ? readdirSync(dir).filter((d) => /^\d+$/.test(d) && statSync(join(dir, d)).isDirectory()).sort((a, b) => a - b).map((d) => join(dir, d))
    : [];
  const dirs = runs.length ? runs : [dir];
  const perRun = dirs.map(metrics);
  const keys = [...new Set(perRun.flatMap((m) => [...m.keys()]))];
  const stats = new Map();
  for (const key of keys) {
    const values = perRun.map((m) => m.get(key)).filter((v) => v !== undefined);
    stats.set(key, { median: median(values), min: Math.min(...values), max: Math.max(...values), n: values.length });
  }
  const env = read(dirs[0], "environment.txt");
  return { stats, keys, runs: dirs.length, label: env.match(/^commit: (.*)$/m)?.[1] ?? basename(dir), browser: env.match(/^browser: (.*)$/m)?.[1] };
}

const fmt = (v) => (v === null || v === undefined ? "—" : Math.abs(v) >= 100 ? String(Math.round(v)) : String(+v.toFixed(v >= 10 ? 1 : 3)));
const cell = (s) => (!s ? "—" : s.n > 1 ? `${fmt(s.median)} (${fmt(s.min)}–${fmt(s.max)})` : fmt(s.median));

const [a, b] = process.argv.slice(2);
if (!a) {
  console.error("usage: node scripts/perf/summary.mjs <dir> [<after-dir>]");
  process.exit(2);
}
const left = side(a);
const right = b ? side(b) : null;

if (!right) {
  console.log(`| Probe | Metric | ${left.label}${left.runs > 1 ? ` (median of ${left.runs})` : ""} |\n| --- | --- | --- |`);
  for (const key of left.keys) {
    const [probe, metric] = key.split("|");
    console.log(`| ${probe} | ${metric} | ${cell(left.stats.get(key))} |`);
  }
} else {
  console.log(`| Probe | Metric | before: ${left.label} (${left.runs} run${left.runs > 1 ? "s" : ""}) | after: ${right.label} (${right.runs} run${right.runs > 1 ? "s" : ""}) | change | |`);
  console.log("| --- | --- | --- | --- | --- | --- |");
  const keys = [...new Set([...left.keys, ...right.keys])];
  let flagged = 0;
  for (const key of keys) {
    const [probe, metric] = key.split("|");
    const l = left.stats.get(key);
    const r = right.stats.get(key);
    let change = "—";
    let flag = "";
    if (l && r && l.median !== null && r.median !== null) {
      if (l.median === 0) change = r.median === 0 ? "0%" : "from 0";
      else {
        const pct = ((r.median - l.median) / l.median) * 100;
        change = `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
        const spread = l.max - l.min;
        if (l.n >= 2 && pct > SLOWER_PCT && r.median - l.median > spread) { flag = "slower?"; flagged++; }
      }
    }
    console.log(`| ${probe} | ${metric} | ${cell(l)} | ${cell(r)} | ${change} | ${flag} |`);
  }
  console.log(
    `\n${flagged ? `${flagged} metric(s) marked "slower?": median more than ${SLOWER_PCT}% worse and beyond the before side's own spread. Re-run before concluding.` : "Nothing marked slower."}` +
      (left.runs < 2 ? " (The before side has one run, so no spread to compare against: nothing can be marked.)" : ""),
  );
}
const browsers = [left.browser, right?.browser].filter(Boolean);
if (browsers.length) console.log(`\n${[...new Set(browsers)].join(" · ")}`);
