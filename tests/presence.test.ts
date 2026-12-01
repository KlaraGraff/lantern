import test from "node:test";
import assert from "node:assert/strict";
import { exitAnimations, waitForExit } from "../src/components/presence-exit.ts";

function animation(endTime: number) {
  let resolve!: () => void;
  let reject!: () => void;
  const finished = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    finished,
    effect: { getComputedTiming: () => ({ endTime }) },
    finish: () => resolve(),
    cancel: () => reject(),
  };
}

const node = (...animations: ReturnType<typeof animation>[]) => ({
  getAnimations: () => animations,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const options = { fallbackMs: 1000, reducedMotion: false };

test("closing with no exit animation unmounts at once", () => {
  let done = 0;
  waitForExit([node()], options, () => done++);
  assert.equal(done, 1);
});

test("an engine without getAnimations unmounts at once, as before exits existed", () => {
  let done = 0;
  waitForExit([{}], options, () => done++);
  assert.equal(done, 1);
});

test("closing waits for every exit animation to finish", async () => {
  const a = animation(150);
  const b = animation(180);
  let done = 0;
  waitForExit([node(a), node(b)], options, () => done++);
  a.finish();
  await tick();
  assert.equal(done, 0);
  b.finish();
  await tick();
  assert.equal(done, 1);
});

test("a cancelled exit counts as an end", async () => {
  const a = animation(150);
  let done = 0;
  waitForExit([node(a)], options, () => done++);
  a.cancel();
  await tick();
  assert.equal(done, 1);
});

test("reopening mid-exit cancels the unmount", async () => {
  const a = animation(150);
  let done = 0;
  const cancel = waitForExit([node(a)], options, () => done++);
  cancel();
  a.finish();
  await tick();
  assert.equal(done, 0);
});

test("an exit that never reports is cut off by the timeout", async () => {
  const a = animation(150);
  let done = 0;
  waitForExit([node(a)], { fallbackMs: 5, reducedMotion: false }, () => done++);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(done, 1);
  a.finish();
  await tick();
  assert.equal(done, 1, "done fires once");
});

test("reduced motion unmounts at once even with animations running", () => {
  let done = 0;
  waitForExit([node(animation(150))], { fallbackMs: 1000, reducedMotion: true }, () => done++);
  assert.equal(done, 1);
});

test("an infinite animation (a spinner) is not waited for", () => {
  assert.equal(exitAnimations([node(animation(Infinity), animation(150))]).length, 1);
});
