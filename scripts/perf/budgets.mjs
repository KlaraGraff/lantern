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
// Opening a book (open.cjs, until 3 s after the reader is ready, diagnostics
// excluded). Every command an open issues has an owner: the base, or one
// feature below. The base was 22 before the reader's panels and its first
// section followed the mark store (2026-12-03), 18 after; it may only go down.
// A command no feature lists is the base's, so a new command either fits in the
// 18 or gets a line here with its own limit.
const OPEN_BASE = 18;
// Per feature: the setting that switches it off (open.cjs's "off" run sets
// each to "false"; keep the two lists in step) and, per command, the most one
// open may issue with the feature on. Off, a feature issues none. The AI aids
// each load the first chapter as section-aids.ts does: one cache read, one
// fill, one fill of the next chapter.
const OPEN_FEATURES = [
  { feature: "pregloss", setting: "auto_analysis_enabled_pregloss", commands: { pregloss_visible: 1, pregloss_section: 2 } },
  { feature: "sentence translations", setting: "auto_analysis_enabled_sentence_gloss", commands: { sentence_gloss_visible: 1, sentence_gloss_section: 2 } },
  { feature: "weave", setting: "auto_analysis_enabled_weave", commands: { weave_visible: 1, weave_section: 2 } },
  // Drawn from the vocabulary the base already reads: no command of its own.
  { feature: "saved-word glosses", setting: "passive_vocab_enabled", commands: {} },
  // Shows instead of the reader for a never-opened book, so its commands are
  // never part of an open: open.cjs counts them on their own (FIRST_OPEN_CARD).
  { feature: "first-open card", setting: "book_open_card_enabled", commands: {} },
  // No switch: the reader's discussion panel loads the book's latest discussion
  // on every open. Before reading its transcript it asks whether an answer is
  // still being written (F1, #323): a live answer is stored before it stops
  // being live, so reading it first means an answer that ends between the two
  // reads is in one of them, never in neither. `setting: null` = always on, so
  // the "off" run holds it to the same limit instead of to none.
  { feature: "discussion answer resume", setting: null, commands: { ai_chat_answer_snapshot: 1 } },
];
// The first-open card, from the click on a never-opened book until 3 s later:
// its difficulty, the pass rates, the chapter difficulties, the reading pace,
// and a reference book (one page of the shelf and its difficulty).
const FIRST_OPEN_CARD = { get_book_difficulty: 2, get_vocab_pass_rates: 1, get_book_difficulty_sections: 1, get_reading_pace: 1, list_books: 1 };
// The lists the mark store reads for the whole reader: once per open.
const OPEN_ONCE = ["list_highlights", "list_vocab_words", "list_word_marks", "list_word_mark_exceptions", "list_lookup_occurrence_marks", "list_notes"];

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

// "name×n, name×n" after a label, as a map.
const tallyAfter = (text, label) => {
  const line = lines(text, label)[0];
  if (line === undefined) return null;
  return Object.fromEntries(line.slice(label.length).split(", ").map((e) => e.trim()).filter(Boolean).map((e) => {
    const [name, n] = e.split("×");
    return [name, Number(n)];
  }));
};
const sum = (values) => values.reduce((a, b) => a + b, 0);
const owned = new Map(OPEN_FEATURES.flatMap(({ feature, commands }) => Object.keys(commands).map((c) => [c, feature])));
const beyond = (calls, limits) => Object.entries(calls).filter(([c, n]) => n > (limits[c] ?? 0)).map(([c, n]) => `${c}×${n} > ${limits[c] ?? 0}`);

for (const [file, aids] of [["open.txt", "on"], ["open-aids-off.txt", "off"]]) {
  const path = join(dir, file);
  if (!existsSync(path)) continue;
  const probe = basename(file, ".txt");
  const text = readFileSync(path, "utf8");
  const calls = tallyAfter(text, "non-diag calls:");
  if (calls) {
    const base = Object.entries(calls).filter(([c]) => !owned.has(c));
    const baseTotal = sum(base.map(([, n]) => n));
    check(probe, `opening a book issues at most ${OPEN_BASE} backend commands outside the features' own`, baseTotal <= OPEN_BASE, `${baseTotal}`);
    for (const { feature, setting, commands } of OPEN_FEATURES) {
      const mine = Object.fromEntries(Object.entries(calls).filter(([c]) => commands[c] !== undefined));
      const listed = Object.entries(mine).map(([c, n]) => `${c}×${n}`).join(", ");
      if (aids === "off" && setting !== null && Object.keys(commands).length) {
        check(probe, `${feature} off issues nothing`, sum(Object.values(mine)) === 0, listed || "none");
      } else if (Object.keys(commands).length) {
        const excess = beyond(mine, commands);
        check(probe, `${feature} issues at most ${sum(Object.values(commands))} (${Object.entries(commands).map(([c, n]) => `${c}×${n}`).join(", ")})`, excess.length === 0, excess.join(", ") || listed || "none");
      }
    }
    const twice = OPEN_ONCE.filter((c) => (calls[c] ?? 0) > 1).map((c) => `${c}×${calls[c]}`);
    check(probe, "opening a book reads each mark list once", twice.length === 0, twice.join(", ") || "each once");
  }
  const card = tallyAfter(text, "card calls:");
  if (card) {
    const excess = beyond(card, FIRST_OPEN_CARD);
    check(probe, `the first-open card issues at most ${sum(Object.values(FIRST_OPEN_CARD))} commands, each its own`, excess.length === 0, excess.join(", ") || `${sum(Object.values(card))}`);
  }
}

// Incremental decorations end where a whole-chapter install puts them: a gloss
// may land on the neighbouring screen (its words' screens differ between the
// two layouts), nothing else may differ.
const eq = join(dir, "marks-equivalence.txt");
if (existsSync(eq)) {
  const last = /compared (\d+) times over \d+ steps: (\d+) different beyond screen boundaries/.exec(readFileSync(eq, "utf8"));
  check("marks-equivalence", "incremental decorations match a whole install beyond screen boundaries",
    Boolean(last) && last[2] === "0", last ? `${last[2]} of ${last[1]} comparisons differ` : "no result line (did it finish?)");
}

for (const r of results) console.log(`${r.ok ? "ok  " : "OVER"} ${r.probe}: ${r.what} (${r.detail})`);

const notes = [];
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
