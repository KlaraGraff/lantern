import assert from "node:assert/strict";
import test from "node:test";
import { SectionAidCache, loadSectionAid } from "../src/pages/reader/section-aids.ts";

// One reading aid's per-section load (src/pages/reader/section-aids.ts):
// cache, fill, prefetch; a list whose content did not change redraws nothing.

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>((yes) => setImmediate(yes));

interface Item { quote: string; gloss: string }
const item = (quote: string, gloss = "g"): Item => ({ quote, gloss });

/** A backend whose answers the test hands out one by one, and a call log. */
function backend() {
  const calls: string[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<Item[]>>>();
  const answer = (name: string) => (index: number) => {
    const key = `${name}:${index}`;
    calls.push(key);
    const d = deferred<Item[]>();
    pending.set(key, d);
    return d.promise;
  };
  return {
    calls,
    commands: { read: answer("read"), fill: answer("fill") },
    async give(key: string, items: Item[]) {
      const d = pending.get(key);
      assert.ok(d, `no pending ${key}`);
      d.resolve(items);
      await settle();
    },
    async fail(key: string) {
      pending.get(key)!.reject(new Error("AI off"));
      await settle();
    },
  };
}

test("cache, then fill, then prefetch: three calls; the list is never read twice", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  let redraws = 0;
  cache.request(4, api.commands, () => { redraws += 1; });
  await api.give("read:4", [item("alpha")]);
  assert.equal(redraws, 1);
  await api.give("fill:4", [item("alpha"), item("beta")]);
  assert.equal(redraws, 2);
  assert.deepEqual(cache.get(4)?.map((x) => x.quote), ["alpha", "beta"]);
  assert.deepEqual(api.calls, ["read:4", "fill:4", "fill:5"]);
  cache.request(4, api.commands, () => { redraws += 1; });
  assert.equal(api.calls.length, 3, "a section is asked for once");
});

test("a fill with the same content keeps the held array and redraws nothing", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  let redraws = 0;
  cache.request(0, api.commands, () => { redraws += 1; });
  await api.give("read:0", [item("alpha")]);
  const held = cache.get(0);
  await api.give("fill:0", [item("alpha")]);
  assert.equal(redraws, 1, "only the cache read changed anything");
  assert.equal(cache.get(0), held, "same content, same array: identity checks see no change");
});

test("an empty section stays empty without a redraw", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  let redraws = 0;
  cache.request(2, api.commands, () => { redraws += 1; });
  await api.give("read:2", []);
  await api.give("fill:2", []);
  assert.equal(redraws, 0);
  assert.equal(cache.get(2), undefined);
});

test("the next section is not prefetched when it was asked for already", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  cache.request(0, api.commands, () => {});
  cache.request(1, api.commands, () => {});
  await api.give("read:0", []);
  await api.give("fill:0", []);
  assert.deepEqual(api.calls.filter((c) => c === "fill:1").length, 0, "section 1's own fill is still pending, not doubled");
});

test("a failed fill keeps the cached list and prepares nothing", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  let redraws = 0;
  cache.request(3, api.commands, () => { redraws += 1; });
  await api.give("read:3", [item("alpha")]);
  await api.fail("fill:3");
  assert.equal(redraws, 1);
  assert.equal(cache.get(3)?.length, 1);
  assert.deepEqual(api.calls, ["read:3", "fill:3"]);
});

test("a reset drops answers still in flight; keepDrawn keeps what is shown", async () => {
  const cache = new SectionAidCache<Item>();
  const api = backend();
  let redraws = 0;
  cache.request(0, api.commands, () => { redraws += 1; });
  await api.give("read:0", [item("alpha")]);
  cache.reset({ keepDrawn: true });
  await api.give("fill:0", [item("beta")]);
  assert.equal(redraws, 1, "a stale fill is ignored");
  assert.equal(cache.get(0)?.[0].quote, "alpha", "kept on the page");
  cache.request(0, api.commands, () => { redraws += 1; });
  await api.give("read:0", [item("alpha")]);
  assert.equal(redraws, 1, "the same list read again is no change");
  cache.reset();
  assert.equal(cache.get(0), undefined);
});

test("loadSectionAid: a cache read that fails still fills", async () => {
  const stored: Item[][] = [];
  await loadSectionAid<Item>({
    read: () => Promise.reject(new Error("db")),
    fill: () => Promise.resolve([item("alpha")]),
    store: (items) => stored.push(items),
    live: () => true,
  });
  assert.deepEqual(stored.map((s) => s.length), [0, 1]);
});
