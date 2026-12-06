import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createDefaultCardDesignConfig,
  nextCardDesign,
  parseCardDesignConfig,
} from "../src/components/learning-card/config.ts";

// Every reading-assistance settings event re-reads the card design. An open
// card asks its question again when the design it was given changes, so the
// same design must come back as the same object, or a switch flipped anywhere
// in the settings would restart every card being written.
test("the same stored design comes back as the object already in hand", () => {
  const design = createDefaultCardDesignConfig();
  design.cards.word.modules = design.cards.word.modules.map((module, index) => ({ ...module, enabled: index < 4 }));
  const raw = JSON.stringify(design);
  const current = parseCardDesignConfig(raw);
  assert.equal(nextCardDesign(current, raw), current);
  // Stored with its keys in another order, it is still the same design.
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(raw)).reverse()));
  assert.equal(nextCardDesign(current, reordered), current);
});

test("a changed design is a new object, and storage that cannot be read is the defaults", () => {
  const design = createDefaultCardDesignConfig();
  const current = parseCardDesignConfig(JSON.stringify(design));
  design.cards.word.modules = design.cards.word.modules.map((module) => ({ ...module, enabled: false }));
  design.cards.word.modules[0].enabled = true;
  const changed = nextCardDesign(current, JSON.stringify(design));
  assert.notEqual(changed, current);
  assert.deepEqual(changed, parseCardDesignConfig(JSON.stringify(design)));
  // Unreadable storage falls back to the defaults, which `current` already is.
  assert.equal(nextCardDesign(current, "{not json"), current);
});

// The reader re-renders an open card on every page turn, chapter change and
// settings event. Only a new design or a retry is a new question.
test("an open card asks again only for a new design or a retry", async () => {
  const controller = await readFile(
    new URL("../src/components/learning-card/LearningCardController.tsx", import.meta.url),
    "utf8",
  );
  const deps = /\}, \[([^\]]*configJson[^\]]*)\]\);/.exec(controller)?.[1];
  assert.ok(deps, "the request effect's dependency list");
  const names = deps.split(",").map((name) => name.trim());
  assert.ok(names.includes("retry"));
  for (const name of ["chapter", "bookTitle", "bookAuthor", "config", "onLookupSuccess"]) {
    assert.ok(!names.includes(name), `${name} must not restart a card being written`);
  }
});
