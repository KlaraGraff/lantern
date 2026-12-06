#!/usr/bin/env node
/**
 * Read aloud on Android, end to end: from the app's own WebView, through the
 * bridged `speechSynthesis` (src/components/speech/android-speech.ts), the
 * Kotlin plugin (SpeechPlugin.kt) and the system text-to-speech engine.
 *
 *   node scripts/android-speech-check.mjs <devtools-port> <out.json>
 *
 * Needs a debug build (its WebView accepts DevTools connections) already on
 * screen, with its DevTools socket forwarded to <devtools-port>
 * (scripts/android-speech-check.sh does both). Checks, in the page:
 *   1. `speechSynthesis` exists and lists English voices;
 *   2. a sentence is spoken to its end (`end`, not an error, and not instantly);
 *   3. pausing mid-passage and resuming finishes the passage;
 *   4. `cancel()` stops it, and the next sentence still plays.
 * Exits 1 with the reason when any of them fails. Exits 3 when the Lantern side
 * is fine but the system engine itself cannot synthesize anything (every
 * sentence ends `synthesis-failed`, the emulator image's voice data is missing
 * or cannot be fetched): that is the image's problem, not Lantern's, and the
 * caller says so instead of reporting a broken read-aloud.
 */
import { writeFileSync } from "node:fs";

const [port = "9222", outPath = "speech-result.json"] = process.argv.slice(2);

async function pageTarget() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      // Not forwarded yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("no DevTools page target");
}

function evaluate(socket, expression) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      socket.removeEventListener("message", onMessage);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else if (message.result.exceptionDetails) {
        reject(new Error(JSON.stringify(message.result.exceptionDetails)));
      } else resolve(message.result.result.value);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({
      id,
      method: "Runtime.evaluate",
      params: { expression, awaitPromise: true, returnByValue: true, timeout: 120000 },
    }));
  });
}

// Runs inside the app's WebView.
const PAGE_CHECK = `(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const report = { steps: [] };
  const synth = window.speechSynthesis;
  report.hasSynthesis = Boolean(synth);
  // Class names do not survive minification; the bridge's own method does.
  report.utteranceIsBridged = Boolean(synth) && typeof synth.refreshVoices === "function";
  if (!synth) return report;

  for (let i = 0; i < 100 && synth.getVoices().length === 0; i += 1) await wait(200);
  const voices = synth.getVoices();
  report.voiceCount = voices.length;
  report.englishVoices = voices.filter((voice) => /^en/i.test(voice.lang)).map((voice) => voice.lang + " " + voice.voiceURI).slice(0, 12);
  report.defaultVoice = (voices.find((voice) => voice.default) || {}).voiceURI || null;

  const probe = (voice) => new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance("Test.");
    utterance.voice = voice;
    const started = performance.now();
    let timer = null;
    const done = (outcome) => { clearTimeout(timer); resolve({ voice: voice.voiceURI, outcome, ms: Math.round(performance.now() - started) }); };
    utterance.onend = () => done("end");
    utterance.onerror = (event) => done("error:" + event.error);
    synth.speak(utterance);
    timer = setTimeout(() => { synth.cancel(); done("timeout"); }, 15000);
  });
  // The default voice may be one whose data the engine does not have; find one that works.
  const english = voices.filter((voice) => /^en/i.test(voice.lang));
  const ordered = [...english.filter((voice) => /^en-US/i.test(voice.lang) && !/network|language$/i.test(voice.voiceURI)), ...english.filter((voice) => /^en-US/i.test(voice.lang) && /network|language$/i.test(voice.voiceURI)), ...english.filter((voice) => !/^en-US/i.test(voice.lang))];
  report.probes = [];
  let chosen = null;
  for (const voice of ordered.slice(0, 14)) {
    const result = await probe(voice);
    report.probes.push(result);
    if (result.outcome === "end" && result.ms >= 300) { chosen = voice; break; }
  }
  report.chosenVoice = chosen ? chosen.voiceURI : null;

  const say = (text, { pauseAfter = 0, resumeAfter = 0, cancelAfter = 0 } = {}) => new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = chosen || voices.find((candidate) => /^en-US/i.test(candidate.lang)) || voices.find((candidate) => /^en/i.test(candidate.lang));
    if (voice) utterance.voice = voice;
    else utterance.lang = "en-US";
    const events = [];
    const started = performance.now();
    const done = (outcome) => resolve({ text: text.slice(0, 40), outcome, events, ms: Math.round(performance.now() - started) });
    utterance.onstart = () => events.push("start");
    utterance.onpause = (event) => events.push("pause@" + event.charIndex);
    utterance.onresume = () => events.push("resume");
    utterance.onend = () => done("end");
    utterance.onerror = (event) => done("error:" + event.error);
    synth.speak(utterance);
    if (pauseAfter) setTimeout(() => synth.pause(), pauseAfter);
    if (resumeAfter) setTimeout(() => synth.resume(), resumeAfter);
    if (cancelAfter) setTimeout(() => synth.cancel(), cancelAfter);
    setTimeout(() => done("timeout"), 60000);
  });

  report.steps.push(await say("Hello from Lantern. This sentence is read by the system voice."));
  report.steps.push(await say(
    "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife.",
    { pauseAfter: 1500, resumeAfter: 3000 },
  ));
  report.steps.push(await say("This one is cut off before it can finish, on purpose, by a cancel.", { cancelAfter: 800 }));
  report.steps.push(await say("And this one plays after the cancel."));
  return report;
})()`;

const target = await pageTarget();
console.log(`android-speech: page ${target.url}`);
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let report = await evaluate(socket, PAGE_CHECK);
// The engine fetches its voice data on first use; when every sentence failed
// at once, give it time and ask again before drawing a conclusion.
const engineDead = (r) => (r.steps || []).length > 0 && r.steps.every((step) => step.outcome === "error:synthesis-failed");
for (let retry = 1; retry <= 2 && engineDead(report); retry += 1) {
  console.log(`android-speech: every sentence failed in the system engine; waiting 30 s, retry ${retry}`);
  await new Promise((resolve) => setTimeout(resolve, 30000));
  report = await evaluate(socket, PAGE_CHECK);
}
socket.close();
writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

// What Lantern itself owes, whatever the engine does: the bridge is there, it
// lists voices, and a sentence reaches the engine (`start`) and comes back as
// an error event instead of hanging.
const bridgeFailures = [];
if (!report.hasSynthesis) bridgeFailures.push("window.speechSynthesis is missing");
else if (!report.utteranceIsBridged) bridgeFailures.push("speechSynthesis is not the bridged one");
if (!report.voiceCount) bridgeFailures.push("no voices listed");
if (engineDead(report) && !bridgeFailures.length) {
  const started = report.steps.every((step) => step.events.includes("start"));
  if (started) {
    console.log(
      "android-speech: ENGINE-UNAVAILABLE - the system text-to-speech engine rejected every sentence "
      + "(emulator image problem, not Lantern); the bridge, the voice list and the error path were checked.",
    );
    process.exit(3);
  }
}

const failures = [];
if (!report.hasSynthesis) failures.push("window.speechSynthesis is missing");
if (!report.utteranceIsBridged) failures.push("speechSynthesis is not the bridged one");
if (!report.voiceCount) failures.push("no voices listed");
if (report.hasSynthesis && !(report.englishVoices || []).length) failures.push("no English voice");
const [plain, paused, cancelled, after] = report.steps || [];
if (plain?.outcome !== "end") failures.push(`plain sentence ended with ${plain?.outcome}`);
// A real engine takes seconds for this sentence; an instant "end" means nothing was rendered.
else if (plain.ms < 1000) failures.push(`plain sentence "ended" after only ${plain.ms} ms`);
if (paused?.outcome !== "end") failures.push(`paused passage ended with ${paused?.outcome}`);
else if (!paused.events.some((event) => event.startsWith("pause@")) || !paused.events.includes("resume")) {
  failures.push(`paused passage never paused and resumed: ${paused.events.join(",")}`);
}
if (cancelled && !/^error:(interrupted|canceled)$/.test(cancelled.outcome)) {
  failures.push(`cancelled sentence ended with ${cancelled.outcome}`);
}
if (after?.outcome !== "end") failures.push(`sentence after cancel ended with ${after?.outcome}`);

if (failures.length) {
  console.log(`android-speech: FAIL\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("android-speech: PASS");
