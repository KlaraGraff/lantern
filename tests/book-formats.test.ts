import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BOOK_FORMATS, bookFormatList, importableBookFormats } from "../src/utils/book-formats.ts";

/**
 * What a screen says Lantern imports has to be what the backend imports: the
 * 12-05 audit found onboarding listing three formats on a desktop that takes
 * nine. The backend's list is read straight out of mod.rs, desktop and mobile.
 */

const modRs = readFileSync(new URL("../src-tauri/src/commands/books/mod.rs", import.meta.url), "utf8");

/** The extensions in the `IMPORTABLE_BOOK_EXTENSIONS` under a given `cfg`. */
function backendList(cfg: string): string[] {
  const at = modRs.indexOf(cfg);
  assert.ok(at >= 0, `mod.rs has no ${cfg}`);
  const m = modRs.slice(at).match(/IMPORTABLE_BOOK_EXTENSIONS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  assert.ok(m, `no IMPORTABLE_BOOK_EXTENSIONS after ${cfg}`);
  return [...m[1].matchAll(/"([a-z0-9]+)"/g)].map((e) => e[1]).sort();
}

const extensionsOf = (canConvert: boolean) => importableBookFormats(canConvert).flatMap((f) => f.extensions).sort();

test("the desktop list is the backend's desktop list", () => {
  assert.deepEqual(extensionsOf(true), backendList('#[cfg(not(any(target_os = "ios", target_os = "android")))]'));
});

test("the phone list is the backend's mobile list: no MOBI family", () => {
  assert.deepEqual(extensionsOf(false), backendList('#[cfg(any(target_os = "ios", target_os = "android"))]'));
});

test("each extension has one name, and the list reads in one line", () => {
  const all = BOOK_FORMATS.flatMap((f) => f.extensions);
  assert.equal(new Set(all).size, all.length);
  assert.equal(bookFormatList(true), "EPUB · PDF · TXT · Markdown · HTML · MOBI · AZW3 · FB2 · CBZ");
  assert.equal(bookFormatList(false), "EPUB · PDF · TXT · Markdown · HTML · FB2 · CBZ");
});
