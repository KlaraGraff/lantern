import { test } from "node:test";
import assert from "node:assert/strict";
import { restorableLocation } from "../src/pages/reader/restorable-location.ts";

const sectionsIn = (index: number | undefined) => () => (index === undefined ? undefined : { index });

test("a position inside the book is restored", () => {
  assert.equal(restorableLocation("epubcfi(/6/8!/4/2/1:0)", sectionsIn(3), 65), "epubcfi(/6/8!/4/2/1:0)");
  assert.equal(restorableLocation("epubcfi(/6/2!/4)", sectionsIn(0), 65), "epubcfi(/6/2!/4)");
});

test("a position whose section is not in this file is dropped", () => {
  // epub.js resolves an unknown spine item to -1; a fake CFI can name an index past the end.
  assert.equal(restorableLocation("epubcfi(/6/999!/4/2/1:0)", sectionsIn(-1), 65), undefined);
  assert.equal(restorableLocation("epubcfi(/6/132!/4)", sectionsIn(65), 65), undefined);
});

test("a position that does not resolve at all is dropped", () => {
  assert.equal(restorableLocation("not a cfi", sectionsIn(undefined), 65), undefined);
  assert.equal(restorableLocation("epubcfi(/6/8!/4)", () => { throw new Error("parse"); }, 65), undefined);
  assert.equal(restorableLocation("epubcfi(/6/8!/4)", () => ({ index: 1.5 }), 65), undefined);
});

test("no saved position, or a book with no sections, restores nothing", () => {
  assert.equal(restorableLocation(null, sectionsIn(0), 65), undefined);
  assert.equal(restorableLocation("", sectionsIn(0), 65), undefined);
  assert.equal(restorableLocation("epubcfi(/6/2!/4)", sectionsIn(0), 0), undefined);
});
