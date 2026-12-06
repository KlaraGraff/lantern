import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LearningCardStreamParser, settleCard } from "../src/components/learning-card/streaming.ts";
import type { LearningCardResult, LearningModuleContent } from "../src/components/learning-card/types.ts";

// The same answers `parse_learning_card_response` is tested against in
// learning_card.rs: what the stream shows must be what the finished card shows.
interface AnswerCase {
  name: string;
  raw: string;
  shows?: string[];
  error?: string;
  modules?: Record<string, LearningModuleContent>;
}
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/learning-card-answers.json", import.meta.url), "utf8"),
) as { requested: string[]; cases: AnswerCase[] };

/** Without the empty fields the stream parser leaves in (the backend sends none). */
function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, field]) => field !== undefined && !(Array.isArray(field) && field.length === 0))
    .map(([key, field]) => [key, compact(field)]));
}

function streamed(raw: string, pieceLength: number) {
  const parser = new LearningCardStreamParser(new Set(fixture.requested as never[]));
  const shown: Record<string, LearningModuleContent> = {};
  for (let at = 0; at < raw.length; at += pieceLength) Object.assign(shown, parser.push(raw.slice(at, at + pieceLength)));
  return compact(shown) as Record<string, LearningModuleContent>;
}

for (const answer of fixture.cases) {
  test(`stream shows what the finished card shows: ${answer.name}`, () => {
    for (const pieceLength of [1, 7, answer.raw.length || 1]) {
      const shown = streamed(answer.raw, pieceLength);
      assert.deepEqual(Object.keys(shown).sort(), [...(answer.shows ?? [])].sort(), `pieces of ${pieceLength}`);
      for (const [id, module] of Object.entries(answer.modules ?? {})) {
        assert.deepEqual(shown[id], module, `${id}, pieces of ${pieceLength}`);
      }
    }
  });
}

test("the finished card keeps a module the stream showed and the backend had no place for", () => {
  const response: LearningCardResult = {
    version: 1,
    kind: "word",
    sourceText: "reuniting",
    modules: { context_meaning: { summary: "重新团聚" } },
    complete: true,
  };
  const settled = settleCard(response, {
    context_meaning: { summary: "重新" },
    target_translation: { summary: "重逢" },
  });
  assert.deepEqual(settled.modules, {
    context_meaning: { summary: "重新团聚" },
    target_translation: { summary: "重逢" },
  });
  assert.equal(settled.complete, true);
});
