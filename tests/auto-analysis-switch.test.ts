import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { applySettingsChange } from "../src/components/settings-events.ts";
import {
  PREGLOSS_ENABLED_SETTING_KEY,
  READING_ASSISTANCE_SETTINGS_CHANGED,
  readingAidEnabled,
} from "../src/components/reading-assistance-events.ts";
import {
  autoAnalysisSwitchChange,
  bookSummaryAutoEnabled,
  setAllAutoAnalysisJobsEnabled,
  setAutoAnalysisJobEnabled,
} from "../src/components/settings/auto-analysis-switch.ts";

// Second-batch audit H0: a reading-aid switch in Settings › 阅读 › 阅读辅助
// snapped back to 「开」 after any other save on the same page, because the
// job registry wrote it and no settings snapshot heard about it.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

function stubTauri(answer: (call: Call) => unknown = () => null): Call[] {
  const calls: Call[] = [];
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        const call = { cmd, args };
        calls.push(call);
        return answer(call);
      },
    },
  };
  return calls;
}

test("switching a job off broadcasts the switch the backend wrote", () => {
  assert.deepEqual(autoAnalysisSwitchChange("pregloss", false), { auto_analysis_enabled_pregloss: "false" });
});

test("switching a job on also clears its dismissal and marks it ever enabled, as the backend does", () => {
  assert.deepEqual(autoAnalysisSwitchChange("weave", true), {
    auto_analysis_enabled_weave: "true",
    auto_analysis_recommend_dismissed_weave: null,
    auto_analysis_ever_enabled_weave: "true",
  });
});

test("a switch turned off stays off after another setting on the same page is saved", () => {
  // What `useSettings` holds when 阅读辅助 opens.
  let snapshot: Record<string, string> = { [PREGLOSS_ENABLED_SETTING_KEY]: "true", reader_theme: "paper" };
  // The switch moves: the broadcast is folded in as `useSettings` folds it.
  snapshot = applySettingsChange(snapshot, autoAnalysisSwitchChange("pregloss", false));
  // Another row on the page saves: `useSettings.save` merges into the snapshot.
  snapshot = { ...snapshot, reader_theme: "night" };
  // `ReadingSettings` re-derives every switch from the snapshot on change.
  assert.equal(readingAidEnabled(snapshot[PREGLOSS_ENABLED_SETTING_KEY]), false);
});

test("the shared switch writes through the job registry, then tells settings readers and an open reader", async () => {
  const view = { id: "pregloss", enabled: false };
  const calls = stubTauri(({ cmd }) => (cmd === "set_auto_analysis_enabled" ? view : null));
  const result = await setAutoAnalysisJobEnabled("pregloss", false);
  assert.equal(result, view);
  assert.deepEqual(calls[0], { cmd: "set_auto_analysis_enabled", args: { jobId: "pregloss", enabled: false } });
  const emitted = calls.slice(1).map((call) => call.args as { event: string; payload: unknown });
  assert.ok(calls.slice(1).every((call) => call.cmd === "plugin:event|emit"));
  assert.deepEqual(
    emitted.find((event) => event.event === "settings-changed")?.payload,
    { values: { auto_analysis_enabled_pregloss: "false" } },
  );
  assert.deepEqual(
    emitted.find((event) => event.event === READING_ASSISTANCE_SETTINGS_CHANGED)?.payload,
    { keys: ["auto_analysis_enabled_pregloss"] },
  );
});

test("a rejected write tells nobody, so the caller can put the switch back", async () => {
  const calls = stubTauri(({ cmd }) => {
    if (cmd === "set_auto_analysis_enabled") throw new Error("AUTO_ANALYSIS_JOB_UNKNOWN");
    return null;
  });
  await assert.rejects(setAutoAnalysisJobEnabled("nope", true), /AUTO_ANALYSIS_JOB_UNKNOWN/);
  assert.equal(calls.length, 1);
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

test("no screen calls set_auto_analysis_enabled except through the shared switch", () => {
  const shared = path.join(root, "src/components/settings/auto-analysis-switch.ts");
  const offenders = sourceFiles(path.join(root, "src"))
    .filter((file) => file !== shared)
    .filter((file) => /invoke[^(]*\(\s*["']set_auto_analysis_enabled["']/.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file));
  assert.deepEqual(offenders, []);
});

// H3: the book summaries joined the job list; their old switch still answers
// until the job's own one is written, and writing it removes the old one.
test("the summaries follow their own switch, else the old setting, else on", () => {
  assert.equal(bookSummaryAutoEnabled({}), true);
  assert.equal(bookSummaryAutoEnabled({ ai_summaries_auto: "false" }), false);
  assert.equal(bookSummaryAutoEnabled({ ai_summaries_auto: "true" }), true);
  assert.equal(bookSummaryAutoEnabled({ ai_summaries_auto: "false", auto_analysis_enabled_book_summary: "true" }), true);
  assert.equal(bookSummaryAutoEnabled({ auto_analysis_enabled_book_summary: "false" }), false);
});

test("writing the summaries switch tells everyone the old setting is gone", () => {
  assert.equal(autoAnalysisSwitchChange("book_summary", false).ai_summaries_auto, null);
  assert.equal(autoAnalysisSwitchChange("book_summary", true).ai_summaries_auto, null);
  assert.equal("ai_summaries_auto" in autoAnalysisSwitchChange("pregloss", true), false);
  const after = applySettingsChange({ ai_summaries_auto: "false" }, autoAnalysisSwitchChange("book_summary", true));
  assert.equal(bookSummaryAutoEnabled(after), true);
});

test("all on or off goes through one call and broadcasts every job it switched", async () => {
  const calls = stubTauri(({ cmd }) =>
    cmd === "set_all_auto_analysis_enabled" ? { jobs: [{ id: "pregloss" }, { id: "book_summary" }] } : null);
  await setAllAutoAnalysisJobsEnabled(false);
  assert.deepEqual(calls[0], { cmd: "set_all_auto_analysis_enabled", args: { enabled: false } });
  const settingsEvent = calls.find((call) => JSON.stringify(call.args).includes("auto_analysis_enabled_book_summary"));
  assert.ok(settingsEvent, "the summaries switch is broadcast");
  assert.ok(JSON.stringify(settingsEvent?.args).includes("auto_analysis_enabled_pregloss"));
});
