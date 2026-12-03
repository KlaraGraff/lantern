#!/usr/bin/env node
// Limits on the counts the frontend probes print: numbers that do not jitter
// (backend commands, Range objects created), so a single run decides. Time is
// never a limit here (scripts/perf/README.md).
//
//   node scripts/perf/budgets.mjs <run-dir>
//
// Exits 1 when a limit is exceeded; run.sh frontend fails with it. A probe that
// did not run is skipped, so PERF_PROBES subsets work.
//
// Reported but not a limit:
//   - marks-equivalence differences beyond screen boundaries (gating once the
//     gloss underline after a whole reinstall is fixed, package 5);
//   - forced layouts of one lookup on WebKit (1 on the Mac; counted only with
//     PERF_BROWSER=webkit, see the Mac handoff).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

// The four lists a reader reloads when it cannot tell what changed.
const MARK_LISTS = ["list_vocab_words", "list_word_marks", "list_word_mark_exceptions", "list_lookup_occurrence_marks"];
const PAGE_TURN_RANGES = 2;
const LOOKUP_RANGES = 10;
// Same scenario on an ordinary and a huge chapter: a lookup must cost the same.
const SAME_LOOKUP = ["marks-ordinary-300", "marks-huge-300"];

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/perf/budgets.mjs <run-dir>");
  process.exit(2);
}

const lines = (text, label) => text.split("\n").filter((l) => l.startsWith(label));
const ipc = (line) => Object.fromEntries((line.split(" :: ")[1] ?? "").split(", ").filter(Boolean).map((e) => {
  const [name, n] = e.split("×");
  return [name, Number(n)];
}));
const ranges = (line) => Number(/ ranges=(\d+)/.exec(line)?.[1] ?? NaN);

const results = [];
const check = (probe, what, ok, detail) => results.push({ probe, what, ok, detail });

const lookupRanges = new Map();
for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => /^marks-(?!equivalence).*\.txt$/.test(f)).sort() : []) {
  const probe = basename(file, ".txt");
  const text = readFileSync(join(dir, file), "utf8");

  const a = lines(text, "lookup A");
  if (a.length) {
    const listed = a.flatMap((l) => MARK_LISTS.filter((c) => ipc(l)[c]).map((c) => `${c}×${ipc(l)[c]}`));
    check(probe, "looking up a marked word reloads none of the four mark lists", listed.length === 0, listed.join(", ") || `${a.length} lookups, 0 list calls`);
  }

  const focus = lines(text, "window focus");
  if (focus.length) {
    const listed = focus.flatMap((l) => Object.entries(ipc(l)).filter(([c]) => c.startsWith("list_")).map(([c, n]) => `${c}×${n}`));
    check(probe, "window focus with nothing changed lists nothing", listed.length === 0, listed.join(", ") || `${focus.length} focuses, 0 list calls`);
  }

  const turns = lines(text, "page turn").map(ranges).filter((n) => !Number.isNaN(n));
  if (turns.length) {
    const worst = Math.max(...turns);
    check(probe, `a page turn creates at most ${PAGE_TURN_RANGES} Ranges`, worst <= PAGE_TURN_RANGES, `worst ${worst}`);
  }

  const b = lines(text, "lookup B").map(ranges).filter((n) => !Number.isNaN(n));
  if (b.length) {
    lookupRanges.set(probe, b[0]);
    check(probe, `a lookup creates at most ${LOOKUP_RANGES} Ranges`, b[0] <= LOOKUP_RANGES, `${b[0]}`);
  }
}
if (SAME_LOOKUP.every((p) => lookupRanges.has(p))) {
  const [x, y] = SAME_LOOKUP.map((p) => lookupRanges.get(p));
  check(SAME_LOOKUP.join(" / "), "a lookup creates as many Ranges in a huge chapter as in an ordinary one", x === y, `${x} / ${y}`);
}

for (const r of results) console.log(`${r.ok ? "ok  " : "OVER"} ${r.probe}: ${r.what} (${r.detail})`);

const notes = [];
const eq = join(dir, "marks-equivalence.txt");
if (existsSync(eq)) {
  const last = /compared (\d+) times over \d+ steps: (\d+) different beyond screen boundaries/.exec(readFileSync(eq, "utf8"));
  notes.push(last ? `marks-equivalence: ${last[2]} of ${last[1]} comparisons differ beyond screen boundaries (reported, not a limit yet)` : "marks-equivalence: no result line (did it finish?)");
}
for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => /^marks-(?!equivalence).*\.txt$/.test(f)) : []) {
  const env = existsSync(join(dir, "environment.txt")) ? readFileSync(join(dir, "environment.txt"), "utf8") : "";
  if (!/^browser: webkit/m.test(env)) break;
  const line = lines(readFileSync(join(dir, file), "utf8"), "lookup B")[0];
  const n = /layouts=(\d+)/.exec(line ?? "")?.[1];
  if (n !== undefined) notes.push(`${basename(file, ".txt")}: lookup B forced ${n} layout(s) on WebKit (expected 1 on the Mac)`);
}
for (const n of notes) console.log(`info ${n}`);

const over = results.filter((r) => !r.ok).length;
console.log(results.length ? `${results.length - over} of ${results.length} budgets met.` : "No probe output with budgets in it.");
process.exit(over ? 1 : 0);
