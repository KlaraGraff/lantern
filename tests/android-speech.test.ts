import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import {
  BridgedSpeechSynthesis,
  BridgedUtterance,
  installBridgedSpeech,
  type NativeSpeakRequest,
  type NativeSpeakResult,
  type NativeVoice,
  type SpeechBridge,
} from "../src/components/speech/android-speech.ts";

/**
 * The native side, reduced to a log of what it was asked and a way for the test
 * to say when each utterance ends. A stop answers the utterance it covers the
 * way the Kotlin plugin does: as stopped, at the word it had reached.
 */
class FakeBridge implements SpeechBridge {
  requests: NativeSpeakRequest[] = [];
  stops: number[] = [];
  available = true;
  voiceList: NativeVoice[] = [
    { id: "en-gb-x-local", lang: "en-GB", local: true, default: false },
    { id: "en-us-x-local", lang: "en-US", local: true, default: true },
  ];
  /** How far into the in-flight request a stop reports it got. */
  reachedOnStop = 0;
  /**
   * Answer a stop this many ms later, as a real IPC round trip does; 0 answers
   * it at once.
   */
  stopDelayMs = 0;
  private open = new Map<number, (result: NativeSpeakResult) => void>();
  private failures = new Map<number, (error: unknown) => void>();

  voices() {
    return Promise.resolve({ available: this.available, voices: this.voiceList });
  }

  speak(request: NativeSpeakRequest) {
    this.requests.push(request);
    return new Promise<NativeSpeakResult>((resolve, reject) => {
      this.open.set(request.id, resolve);
      this.failures.set(request.id, reject);
    });
  }

  stop(through: number) {
    this.stops.push(through);
    const reached = this.reachedOnStop;
    const answer = () => {
      for (const [id, resolve] of this.open) {
        if (id <= through) {
          this.open.delete(id);
          resolve({ outcome: "stopped", reached });
        }
      }
    };
    if (this.stopDelayMs > 0) setTimeout(answer, this.stopDelayMs);
    else answer();
    return Promise.resolve();
  }

  /** Lets the latest request run to the end. */
  finish() {
    const last = this.requests[this.requests.length - 1];
    this.open.get(last.id)?.({ outcome: "done", reached: last.text.length });
    this.open.delete(last.id);
  }

  breakLatest() {
    const last = this.requests[this.requests.length - 1];
    this.failures.get(last.id)?.(new Error("engine died"));
    this.open.delete(last.id);
  }
}

/** Lets promise callbacks and queued microtasks run. */
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function record(utterance: BridgedUtterance) {
  const events: string[] = [];
  utterance.onstart = () => events.push("start");
  utterance.onend = () => events.push("end");
  utterance.onpause = () => events.push("pause");
  utterance.onresume = () => events.push("resume");
  utterance.onerror = (event) => events.push(`error:${(event as Event & { error: string }).error}`);
  return events;
}

test("speaks an utterance and reports start then end", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const utterance = new BridgedUtterance("Hello there.");
  utterance.lang = "en-GB";
  utterance.rate = 1.25;
  const events = record(utterance);

  synth.speak(utterance);
  assert.equal(synth.speaking, true);
  assert.deepEqual(events, ["start"]);
  assert.equal(bridge.requests[0].text, "Hello there.");
  assert.equal(bridge.requests[0].lang, "en-GB");
  assert.equal(bridge.requests[0].rate, 1.25);

  bridge.finish();
  await settle();
  assert.deepEqual(events, ["start", "end"]);
  assert.equal(synth.speaking, false);
});

test("a chosen voice is sent by id with its own language", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  await synth.refreshVoices();
  const voice = synth.getVoices().find((candidate) => candidate.lang === "en-GB");
  assert.ok(voice);
  const utterance = new BridgedUtterance("Colour.");
  utterance.voice = voice;
  synth.speak(utterance);
  assert.equal(bridge.requests[0].voice, "en-gb-x-local");
  assert.equal(bridge.requests[0].lang, "en-GB");
});

test("pause stops natively and resume speaks the rest from the word reached", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const text = "It is a truth universally acknowledged.";
  const utterance = new BridgedUtterance(text);
  const events = record(utterance);
  synth.speak(utterance);

  bridge.reachedOnStop = text.indexOf("truth");
  synth.pause();
  await settle();
  assert.equal(synth.paused, true);
  assert.equal(synth.speaking, true, "a paused utterance is still the one being spoken");
  assert.deepEqual(bridge.stops, [bridge.requests[0].id]);
  assert.deepEqual(events, ["start", "pause"]);

  synth.resume();
  await settle();
  assert.equal(bridge.requests.length, 2);
  assert.equal(bridge.requests[1].text, "truth universally acknowledged.");
  assert.ok(bridge.requests[1].id > bridge.requests[0].id);

  bridge.reachedOnStop = "truth ".length;
  synth.pause();
  await settle();
  synth.resume();
  await settle();
  assert.equal(bridge.requests[2].text, "universally acknowledged.", "offsets add up across pauses");

  bridge.finish();
  await settle();
  assert.deepEqual(events, ["start", "pause", "resume", "pause", "resume", "end"]);
});

test("pause and resume before the stop comes back carries on from the word reached", async () => {
  const bridge = new FakeBridge();
  bridge.stopDelayMs = 5;
  const synth = new BridgedSpeechSynthesis(bridge);
  const text = "It is a truth universally acknowledged.";
  const utterance = new BridgedUtterance(text);
  const events = record(utterance);
  synth.speak(utterance);

  bridge.reachedOnStop = text.indexOf("truth");
  synth.pause();
  await settle(1);
  synth.resume();
  await settle(20);
  assert.equal(bridge.requests.length, 2, "the rest was asked for");
  assert.equal(bridge.requests[1].text, "truth universally acknowledged.");
  assert.equal(synth.paused, false);

  bridge.finish();
  await settle();
  assert.deepEqual(events, ["start", "end"]);
});

test("an utterance that finishes just as it is paused is held until resume", async () => {
  // The engine's "done" was already on its way when the pause went out.
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const utterance = new BridgedUtterance("Short.");
  const events = record(utterance);
  const next = new BridgedUtterance("Next.");
  synth.speak(utterance);
  synth.speak(next);

  bridge.stopDelayMs = 50;
  synth.pause();
  bridge.finish();
  await settle();
  assert.deepEqual(events, ["start", "pause"], "no end while paused");
  assert.equal(synth.speaking, true);
  assert.equal(bridge.requests.length, 1, "the queue does not move on while paused");

  synth.resume();
  await settle();
  assert.deepEqual(events, ["start", "pause", "resume", "end"]);
  assert.equal(bridge.requests.length, 2, "nothing re-spoken; the next one starts");
  assert.equal(bridge.requests[1].text, "Next.");
});

test("resume immediately followed by cancel never starts speech", async () => {
  // The player releases a held utterance with `resume(); cancel();`.
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const utterance = new BridgedUtterance("Held.");
  const events = record(utterance);
  synth.speak(utterance);
  synth.pause();
  await settle();

  synth.resume();
  synth.cancel();
  await settle();
  assert.equal(bridge.requests.length, 1, "nothing was re-spoken");
  assert.deepEqual(events, ["start", "pause", "error:interrupted"]);
  assert.equal(synth.speaking, false);
});

test("cancel ends the current utterance as interrupted and drops the queue", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const first = new BridgedUtterance("One.");
  const second = new BridgedUtterance("Two.");
  const firstEvents = record(first);
  const secondEvents = record(second);
  synth.speak(first);
  synth.speak(second);
  assert.equal(synth.pending, true);

  synth.cancel();
  await settle();
  assert.deepEqual(firstEvents, ["start", "error:interrupted"]);
  assert.deepEqual(secondEvents, ["error:canceled"]);
  assert.equal(bridge.requests.length, 1);
  assert.deepEqual(bridge.stops, [bridge.requests[0].id]);

  // The next speak carries a higher id than the stop covered, so a stop that
  // reaches the native side late cannot silence it.
  const third = new BridgedUtterance("Three.");
  synth.speak(third);
  assert.ok(bridge.requests[1].id > bridge.stops[0]);
});

test("queued utterances play in order", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  synth.speak(new BridgedUtterance("One."));
  synth.speak(new BridgedUtterance("Two."));
  assert.equal(bridge.requests.length, 1);
  bridge.finish();
  await settle();
  assert.deepEqual(bridge.requests.map((request) => request.text), ["One.", "Two."]);
});

test("a native failure surfaces as an error and the queue moves on", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  const broken = new BridgedUtterance("One.");
  const events = record(broken);
  synth.speak(broken);
  synth.speak(new BridgedUtterance("Two."));
  bridge.breakLatest();
  await settle();
  assert.deepEqual(events, ["start", "error:synthesis-failed"]);
  assert.equal(bridge.requests[1].text, "Two.");
});

test("voiceschanged fires when the voice list arrives and not when it is unchanged", async () => {
  const bridge = new FakeBridge();
  const synth = new BridgedSpeechSynthesis(bridge);
  let changes = 0;
  synth.addEventListener("voiceschanged", () => changes++);
  assert.deepEqual(synth.getVoices(), []);
  await synth.refreshVoices();
  assert.equal(changes, 1);
  assert.equal(synth.getVoices().length, 2);
  assert.equal(synth.getVoices()[1].default, true);
  await synth.refreshVoices();
  assert.equal(changes, 1);
});

test("an engine that is not available reports no voices", async () => {
  const bridge = new FakeBridge();
  bridge.available = false;
  const synth = new BridgedSpeechSynthesis(bridge);
  assert.equal(await synth.refreshVoices(), false);
  assert.deepEqual(synth.getVoices(), []);
});

test("install leaves a real speechSynthesis alone", () => {
  const real = {};
  const target: Record<string, unknown> = { speechSynthesis: real };
  assert.equal(installBridgedSpeech(target, new FakeBridge()), null);
  assert.equal(target.speechSynthesis, real);
});

test("install fills both globals and removes them if the native side is missing", async () => {
  const target: Record<string, unknown> = {};
  const synth = installBridgedSpeech(target, new FakeBridge());
  assert.ok(synth);
  assert.equal(target.speechSynthesis, synth);
  assert.equal(target.SpeechSynthesisUtterance, BridgedUtterance);

  const missing = new FakeBridge();
  let asked = 0;
  missing.voices = () => {
    asked++;
    return Promise.reject(new Error("plugin system-speech not found"));
  };
  const bare: Record<string, unknown> = {};
  const lazy = installBridgedSpeech(bare, missing);
  await settle();
  assert.equal(asked, 0, "nothing asks the native side until voices are wanted");
  assert.deepEqual(lazy?.getVoices(), []);
  await settle();
  assert.equal("speechSynthesis" in bare, false);
  assert.equal("SpeechSynthesisUtterance" in bare, false);
});

// --- Through the real player -------------------------------------------------

const globals = globalThis as unknown as Record<string, unknown>;

afterEach(() => {
  delete globals.speechSynthesis;
  delete globals.SpeechSynthesisUtterance;
  delete globals.window;
});

test("the player reads, pauses and resumes a passage on the bridged engine", async () => {
  const bridge = new FakeBridge();
  globals.window = globalThis;
  installBridgedSpeech(globals, bridge);
  const player = await import("../src/components/speech/player.ts");

  const text = "Call me Ishmael. Some years ago, never mind how long precisely.";
  const done = player.speak(
    "passage",
    async () => [async () => ({ kind: "voice", text, voice: null, language: "en", rate: 1 })],
    { detached: true },
  );
  await settle();
  assert.equal(player.playerState().status, "playing");
  assert.equal(bridge.requests[0].text, text);
  assert.equal(bridge.requests[0].lang, "en");

  bridge.reachedOnStop = text.indexOf("Some");
  player.pauseSpeech();
  await settle();
  assert.equal(player.playerState().status, "paused");

  player.resumeSpeech();
  await settle();
  assert.equal(player.playerState().status, "playing");
  assert.equal(bridge.requests[1].text, "Some years ago, never mind how long precisely.");

  bridge.finish();
  await done;
  assert.equal(player.playerState().status, "idle");
});
