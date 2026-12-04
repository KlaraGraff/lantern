/**
 * `speechSynthesis` for a WebView that has none — Android's.
 *
 * The system voices are the last source every read-aloud plan falls back to
 * (`routing.ts`), and on Android they were missing outright: its WebView ships
 * without the Web Speech API. Rather than teach the player, the voice pickers
 * and the settings screen a second engine, this rebuilds the slice of the Web
 * Speech API they use on top of Android's own text-to-speech
 * (`SpeechPlugin.kt`, registered by `src-tauri/src/platform/android/speech.rs`).
 * Everything above it keeps calling `window.speechSynthesis` as on every other
 * platform.
 *
 * What the native side cannot do is filled in here:
 *
 * - **Pause.** Android's engine has no pause. Pausing stops the utterance and
 *   keeps the character offset of the last word it reached; resuming speaks the
 *   rest from that word. The utterance's own `end` only fires once the rest is
 *   done, so a caller waiting on it waits through the pause, as it would in a
 *   browser.
 * - **Ordering.** A stop and the speak after it can reach the native side in
 *   either order. Every native utterance carries an increasing id and a stop
 *   names the highest id it covers, so a late stop cannot cut off the
 *   utterance started after it, and an early one still catches its target.
 *
 * Installed only where `speechSynthesis` is absent, so it never shadows a real
 * engine (desktop WebViews, iOS).
 */

import { invoke, isTauri } from "@tauri-apps/api/core";

/** One voice as the native side reports it. */
export interface NativeVoice {
  id: string;
  /** BCP-47, e.g. `en-GB`. */
  lang: string;
  /** Speaks without a network connection. */
  local: boolean;
  default: boolean;
}

export interface NativeSpeakRequest {
  id: number;
  text: string;
  lang?: string;
  voice?: string;
  rate: number;
  pitch: number;
  volume: number;
}

export interface NativeSpeakResult {
  /**
   * `done`: spoken to the end. `stopped`: a stop covering this id reached it.
   * `interrupted`: a newer utterance replaced it.
   */
  outcome: "done" | "stopped" | "interrupted";
  /** Offset into the request's text of the last word the engine began. */
  reached: number;
}

/** The three native commands; injectable so the tests need no device. */
export interface SpeechBridge {
  voices(): Promise<{ available: boolean; voices: NativeVoice[] }>;
  speak(request: NativeSpeakRequest): Promise<NativeSpeakResult>;
  stop(through: number): Promise<void>;
}

const PLUGIN = "plugin:system-speech";

export const tauriSpeechBridge: SpeechBridge = {
  voices: () => invoke(`${PLUGIN}|voices`),
  speak: (request) => invoke(`${PLUGIN}|speak`, { ...request }),
  stop: (through) => invoke(`${PLUGIN}|stop`, { through }),
};

/** Shaped like `SpeechSynthesisVoice`, which cannot be constructed from script. */
export class BridgedVoice {
  readonly voiceURI: string;
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;

  constructor(voice: NativeVoice) {
    this.voiceURI = voice.id;
    this.name = voice.id;
    this.lang = voice.lang;
    this.localService = voice.local;
    this.default = voice.default;
  }
}

type Handler = ((event: Event) => void) | null;

/** Stands in for `SpeechSynthesisUtterance` with the fields Lantern sets. */
export class BridgedUtterance extends EventTarget {
  text: string;
  lang = "";
  voice: BridgedVoice | null = null;
  rate = 1;
  pitch = 1;
  volume = 1;
  onstart: Handler = null;
  onend: Handler = null;
  onerror: Handler = null;
  onpause: Handler = null;
  onresume: Handler = null;
  onboundary: Handler = null;
  onmark: Handler = null;

  constructor(text = "") {
    super();
    this.text = text;
  }
}

type UtteranceEvent = "start" | "end" | "error" | "pause" | "resume";

function fire(
  utterance: BridgedUtterance,
  type: UtteranceEvent,
  extra: { error?: string; charIndex?: number } = {},
) {
  const event = Object.assign(new Event(type), { utterance, charIndex: 0, elapsedTime: 0 }, extra);
  try {
    utterance[`on${type}`]?.call(utterance, event);
  } finally {
    utterance.dispatchEvent(event);
  }
}

interface Current {
  utterance: BridgedUtterance;
  /** Native id of the request in flight; 0 when none is (paused). */
  id: number;
  /** Where in the utterance's text the request in flight starts. */
  offset: number;
  /** Where to pick up after a pause. */
  resumeAt: number;
}

/** Stands in for the `speechSynthesis` object. */
export class BridgedSpeechSynthesis extends EventTarget {
  onvoiceschanged: Handler = null;

  private readonly bridge: SpeechBridge;
  private queue: BridgedUtterance[] = [];
  private current: Current | null = null;
  private isPaused = false;
  private lastId = 0;
  private voiceList: BridgedVoice[] = [];
  private resumeQueued = false;
  private voicesAsked = false;
  private readonly onMissing: () => void;

  /**
   * `onMissing` runs if the native side turns out not to exist at all (the
   * first voice listing is rejected outright, not answered with no engine).
   */
  constructor(bridge: SpeechBridge, onMissing: () => void = () => {}) {
    super();
    this.bridge = bridge;
    this.onMissing = onMissing;
  }

  get speaking(): boolean {
    return this.current !== null;
  }

  get pending(): boolean {
    return this.queue.length > 0;
  }

  get voicesRequested(): boolean {
    return this.voicesAsked;
  }

  get paused(): boolean {
    return this.isPaused;
  }

  /**
   * Empty until the first listing arrives, then `voiceschanged` fires — the
   * same contract as WebKit's. The first call is what asks: binding the engine
   * waits until something wants a voice, since most sessions never speak.
   */
  getVoices(): BridgedVoice[] {
    if (!this.voicesAsked) {
      this.voicesAsked = true;
      void this.refreshVoices().catch(this.onMissing);
    }
    return [...this.voiceList];
  }

  /** Re-reads the installed voices; resolves to whether an engine answered. */
  async refreshVoices(): Promise<boolean> {
    this.voicesAsked = true;
    const { available, voices } = await this.bridge.voices();
    const next = available ? voices.map((voice) => new BridgedVoice(voice)) : [];
    const changed =
      next.length !== this.voiceList.length ||
      next.some((voice, index) => voice.voiceURI !== this.voiceList[index]?.voiceURI);
    this.voiceList = next;
    if (changed) {
      const event = new Event("voiceschanged");
      try {
        this.onvoiceschanged?.call(this, event);
      } finally {
        this.dispatchEvent(event);
      }
    }
    return available;
  }

  speak(utterance: BridgedUtterance) {
    this.queue.push(utterance);
    this.pump();
  }

  cancel() {
    const dropped = this.queue.splice(0);
    const current = this.current;
    this.current = null;
    this.resumeQueued = false;
    if (current?.id) void this.bridge.stop(this.lastId).catch(() => {});
    if (current) fire(current.utterance, "error", { error: "interrupted" });
    for (const utterance of dropped) fire(utterance, "error", { error: "canceled" });
  }

  pause() {
    if (this.isPaused) return;
    this.isPaused = true;
    this.resumeQueued = false;
    const current = this.current;
    // The answer to the stop carries the offset to resume from (`settle`).
    if (current?.id) void this.bridge.stop(current.id).catch(() => {});
  }

  resume() {
    if (!this.isPaused) return;
    this.isPaused = false;
    // Deferred a turn: the player lets go of a held utterance with
    // `resume(); cancel();`, and that must not start speech only to cut it off.
    this.resumeQueued = true;
    queueMicrotask(() => {
      if (!this.resumeQueued || this.isPaused) return;
      const current = this.current;
      // The pause's stop has not come back yet: `settle` carries on from the
      // word it reports, so the flag stays up for it.
      if (current && current.id !== 0) return;
      this.resumeQueued = false;
      if (!current) {
        this.pump();
        return;
      }
      fire(current.utterance, "resume");
      if (current.resumeAt >= current.utterance.text.length) this.finish(current);
      else this.send(current, current.resumeAt);
    });
  }

  private pump() {
    if (this.isPaused || this.current) return;
    const utterance = this.queue.shift();
    if (!utterance) return;
    const current: Current = { utterance, id: 0, offset: 0, resumeAt: 0 };
    this.current = current;
    fire(utterance, "start");
    this.send(current, 0);
  }

  private send(current: Current, offset: number) {
    const { utterance } = current;
    const id = ++this.lastId;
    current.id = id;
    current.offset = offset;
    const lang = utterance.voice?.lang || utterance.lang || undefined;
    this.bridge
      .speak({
        id,
        text: utterance.text.slice(offset),
        lang,
        voice: utterance.voice?.voiceURI,
        rate: utterance.rate,
        pitch: utterance.pitch,
        volume: utterance.volume,
      })
      .then(
        (result) => this.settle(current, id, result),
        () => this.fail(current, id),
      );
  }

  private settle(current: Current, id: number, result: NativeSpeakResult) {
    // Cancelled, or already moved on to a later request for the same utterance.
    if (this.current !== current || current.id !== id) return;
    current.id = 0;

    if (this.isPaused) {
      // Held, as a browser holds a paused utterance — even one whose last word
      // was already out when the pause landed: its `end` waits for resume.
      const reached = result.outcome === "done"
        ? current.utterance.text.length
        : current.offset + Math.max(0, result.reached);
      current.resumeAt = Math.min(reached, current.utterance.text.length);
      fire(current.utterance, "pause", { charIndex: current.resumeAt });
      return;
    }

    if (result.outcome !== "done") {
      const reached = current.offset + Math.max(0, result.reached);
      if (this.resumeQueued) {
        // Paused and resumed again before the stop came back: carry straight on.
        this.resumeQueued = false;
        this.send(current, Math.min(reached, current.utterance.text.length));
        return;
      }
      // Stopped by something other than this object (the engine, the OS).
      this.current = null;
      this.resumeQueued = false;
      fire(current.utterance, "error", { error: "interrupted" });
      this.pump();
      return;
    }

    this.finish(current);
  }

  private finish(current: Current) {
    this.current = null;
    this.resumeQueued = false;
    fire(current.utterance, "end", { charIndex: current.utterance.text.length });
    this.pump();
  }

  private fail(current: Current, id: number) {
    if (this.current !== current || current.id !== id) return;
    this.current = null;
    fire(current.utterance, "error", { error: "synthesis-failed" });
    this.pump();
  }
}

/**
 * Puts the bridged engine on `window` when it has no `speechSynthesis` and a
 * native side might answer. If the native side turns out not to have the
 * plugin (a desktop dev build on a WebView without speech), the stand-in is
 * removed again so the app reports speech as unsupported, as it did before.
 */
export function installBridgedSpeech(
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
  bridge: SpeechBridge = tauriSpeechBridge,
): BridgedSpeechSynthesis | null {
  if ("speechSynthesis" in target) return null;
  if (bridge === tauriSpeechBridge && !isTauri()) return null;

  // Both or neither: a native utterance constructor would refuse a bridged voice.
  const previousUtterance = Object.getOwnPropertyDescriptor(target, "SpeechSynthesisUtterance");
  const uninstall = () => {
    if (target.speechSynthesis !== synthesis) return;
    delete target.speechSynthesis;
    if (previousUtterance) Object.defineProperty(target, "SpeechSynthesisUtterance", previousUtterance);
    else delete target.SpeechSynthesisUtterance;
  };
  const synthesis = new BridgedSpeechSynthesis(bridge, uninstall);
  Object.defineProperty(target, "speechSynthesis", { value: synthesis, configurable: true });
  Object.defineProperty(target, "SpeechSynthesisUtterance", {
    value: BridgedUtterance,
    configurable: true,
    writable: true,
  });

  // Voices installed from the system settings show up on return to the app —
  // once something has asked for voices at all.
  const doc = (target as { document?: Document }).document;
  doc?.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible" && synthesis.voicesRequested) {
      void synthesis.refreshVoices().catch(() => {});
    }
  });

  return synthesis;
}
