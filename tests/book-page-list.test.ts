import assert from "node:assert/strict";
import test from "node:test";
import { groupByBook } from "../src/components/book-page-list/group-by-book.ts";
import { previewText } from "../src/components/book-page-list/preview-text.ts";

interface Row { id: string; book: string | null; title: string | null }
const bookOf = (row: Row) => ({ id: row.book, title: row.title });
const ids = (rows: Row[]) => rows.map((row) => row.id);

test("groups keep the newest-first order of the list they come from", () => {
  const groups = groupByBook<Row>([
    { id: "1", book: "a", title: "Willows" },
    { id: "2", book: "b", title: "Meditations" },
    { id: "3", book: "a", title: "Willows" },
    { id: "4", book: "b", title: "Meditations" },
  ], bookOf);
  assert.deepEqual(groups.map((group) => group.bookId), ["a", "b"]);
  assert.deepEqual(ids(groups[0].items), ["1", "3"]);
  assert.deepEqual(ids(groups[1].items), ["2", "4"]);
});

test("entries with no book go together, last, whatever their dates", () => {
  const groups = groupByBook<Row>([
    { id: "1", book: null, title: null },
    { id: "2", book: "a", title: "Willows" },
    { id: "3", book: null, title: "Gone" },
  ], bookOf);
  assert.deepEqual(groups.map((group) => group.bookId), ["a", null]);
  assert.deepEqual(ids(groups[1].items), ["1", "3"]);
});

test("a book's title is taken from whichever entry carries one", () => {
  const groups = groupByBook<Row>([
    { id: "1", book: "a", title: null },
    { id: "2", book: "a", title: "Willows" },
  ], bookOf);
  assert.equal(groups[0].title, "Willows");
});

test("a further page only adds below what is already grouped", () => {
  const first: Row[] = [{ id: "1", book: "a", title: "A" }, { id: "2", book: "b", title: "B" }];
  const more: Row[] = [{ id: "3", book: "a", title: "A" }, { id: "4", book: "c", title: "C" }];
  const before = groupByBook(first, bookOf);
  const after = groupByBook([...first, ...more], bookOf);
  assert.deepEqual(after.slice(0, before.length).map((group) => group.bookId), before.map((group) => group.bookId));
  assert.deepEqual(ids(after[0].items), ["1", "3"]);
});

test("an answer previews as one line of plain prose", () => {
  assert.equal(
    previewText("## Meaning\n\n**Messing about** means *idling* [S1].\n\n- one\n- `two`\n\nSee [the book](lantern-quote:Q1)."),
    "Meaning Messing about means idling. one two See the book.",
  );
  assert.equal(previewText("snake_case_word stays"), "snake_case_word stays");
  assert.equal(previewText("1. first\n2) second"), "first second");
});
