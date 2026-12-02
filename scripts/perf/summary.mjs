#!/usr/bin/env node
// Condense a run.sh output directory into one Markdown table of headline numbers.
// With a second directory, prints both side by side (before → after).
//
//   node scripts/perf/summary.mjs <out-dir> [<other-out-dir>]
//
// Reads only what the probes printed; a missing or failed probe shows as "—".
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const read = (dir, name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
const jsonLines = (text) => text.split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const range = (values) => (values.length ? (Math.min(...values) === Math.max(...values) ? `${values[0]}` : `${Math.min(...values)}–${Math.max(...values)}`) : "—");
const blocked = (text, label) => [...text.matchAll(new RegExp(`^${label}[^:]*: blocked=(\\d+)ms`, "gm"))].map((m) => Number(m[1]));

function metrics(dir) {
  const rows = [];
  const add = (probe, metric, value) => rows.push([probe, metric, value ?? "—"]);

  const live = jsonLines(read(dir, "live-ranges.txt"));
  for (const k of [0, 10000]) {
    const r = live.find((x) => x.K === k);
    add("live-ranges", `wrap / unwrap 2,844 marks with ${k.toLocaleString("en")} live Ranges (ms)`, r ? `${r.wrapMs} / ${r.unwrapWithNormalizeMs}` : null);
  }
  const unit = (() => { try { return JSON.parse(read(dir, "mark-unit-costs.txt")); } catch { return null; } })();
  add("mark-unit-costs", "segment whole section (ms) · getCFI per call (ms)", unit ? `${unit.segmentAllMs} · ${unit.getCFI_ms_per_call}` : null);

  for (const name of ["ordinary-300", "huge-none", "huge-vocab", "huge-300", "huge-1000"]) {
    const text = read(dir, `marks-${name}.txt`);
    add(`marks-${name}`, "one lookup saved, blocked (ms, 3 runs)", text ? range(blocked(text, "one lookup saved")) : null);
    add(`marks-${name}`, "window focus, blocked (ms, 2 runs)", text ? range(blocked(text, "window focus")) : null);
    add(`marks-${name}`, "chapter load, blocked (ms)", text ? range(blocked(text, "chapter load")) : null);
  }

  for (const label of ["full", "thumb"]) {
    const s = jsonLines(read(dir, `shelf-${label}.txt`))[0];
    add(`shelf-${label}`, "300 books: list_books total (MB) · renderer after scroll (MB) · long tasks (ms)", s ? `${s.totalJsonMB} · ${s.rendererRssAfterAllMB} · ${s.longTaskTotalMs}` : null);
  }

  const open = read(dir, "open.txt");
  add("open", "commands in the first ~3 s (startup)", open.match(/(\d+) IPC calls in first/)?.[1]);
  add("open", "shelf visible after navigation (ms)", open.match(/shelf visible (\d+)ms/)?.[1]);
  const ready = open.match(/\+\s*(\d+)ms reader\.open\.ready/);
  add("open", "click to reader ready (ms)", ready?.[1]);
  add("open", "page turn, same chapter: median paint (ms)", open.match(/same-chapter turns: n=\d+ median paint=(\d+)ms/)?.[1]);

  const cards = jsonLines(read(dir, "card.txt"));
  add("card", "click to card (ms, 5 words)", cards.length ? range(cards.map((c) => c.cardShellMs).filter((v) => v != null)) : null);
  const sw = jsonLines(read(dir, "switch.txt")).filter((x) => x.name);
  add("switch", "settings + home switches: slowest (ms)", sw.length ? String(Math.max(...sw.map((x) => x.ms))) : null);

  const backend = read(dir, "backend.txt");
  for (const m of backend.matchAll(/^PERF (.+) \/ foreground call latency: .* max=([\d.]+)ms/gm)) {
    add("backend", `foreground write wait, worst (ms): ${m[1]}`, String(Math.round(Number(m[2]))));
  }
  return rows;
}

const [a, b] = process.argv.slice(2);
if (!a) {
  console.error("usage: node scripts/perf/summary.mjs <out-dir> [<other-out-dir>]");
  process.exit(2);
}
const left = metrics(a);
const right = b ? new Map(metrics(b).map(([probe, metric, value]) => [`${probe}|${metric}`, value])) : null;
const env = (dir) => read(dir, "environment.txt").match(/^browser: (.*)$/m)?.[1] ?? read(dir, "environment.txt").match(/^commit: (.*)$/m)?.[1] ?? "";
console.log(right ? `| Probe | Metric | ${a} | ${b} |\n| --- | --- | --- | --- |` : `| Probe | Metric | Value |\n| --- | --- | --- |`);
for (const [probe, metric, value] of left) {
  const other = right?.get(`${probe}|${metric}`) ?? "—";
  if (value === "—" && other === "—") continue;
  console.log(right ? `| ${probe} | ${metric} | ${value} | ${other} |` : `| ${probe} | ${metric} | ${value} |`);
}
console.log(`\n${env(a)}${right ? ` · ${env(b)}` : ""}`);
