#!/usr/bin/env node
/**
 * The Android reading smoke check: what a reader does in their first minutes,
 * on the emulator, with real touches (adb input) and the page read back over
 * the WebView's DevTools.
 *
 *   node scripts/android-smoke-check.mjs <out-dir>
 *
 * Expects a debug build (only its WebView accepts DevTools) installed, past
 * its first-run guide, with Pride and Prejudice on the shelf —
 * android-launch-check.sh and android-import-check.sh leave it so
 * (scripts/android-smoke.sh runs all of them in order). Checks:
 *   1. the shelf lists the imported books;
 *   2. the book opens and shows text; a tap clears the one-time zone guide;
 *   3. a swipe turns the page forward, a swipe back returns, a tap on the
 *      right edge turns forward, and a swipe turns exactly one page as a tap does;
 *   4. tapping a word opens its card and the card shows the dictionary entry;
 *   5. the card's pronounce button starts speech;
 *   6. a settings stepper, the reading position and the library survive the
 *      app being killed and started again;
 *   7. the book shared to Lantern again from another app (Share, or Open with
 *      where the shell cannot grant a share) opens where it was left, and the
 *      shelf keeps one copy: the same file is never imported twice.
 * Writes smoke.json and a screenshot per step to <out-dir>; exits non-zero
 * with the failed checks listed. Then, not as a check, screenshots every main
 * page in Chinese, light and dark (gallery-*.png).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = process.argv[2] ?? "android-smoke";
mkdirSync(OUT, { recursive: true });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = "com.klaragraff.lantern";
const PORT = 9223;
const i18n = Object.fromEntries(["en", "zh"].map((lang) => [lang, JSON.parse(readFileSync(join(ROOT, `src/i18n/${lang}.json`), "utf8"))]));
const labels = (key) => [i18n.en[key], i18n.zh[key]].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => console.log(`android-smoke: ${message}`);
const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
const shell = (...args) => adb("shell", ...args).replace(/\r/g, "").trim();
const screenshot = (name) => {
  try {
    writeFileSync(join(OUT, `${name}.png`), execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 << 20, timeout: 30_000 }));
  } catch (error) {
    log(`screenshot ${name} failed: ${error.message}`);
  }
};

const report = { checks: {}, notes: {}, failures: [] };
const check = (name, ok, detail = null) => {
  report.checks[name] = { ok: Boolean(ok), detail };
  if (!ok) report.failures.push(name);
  log(`${ok ? "ok  " : "FAIL"} ${name}${detail === null ? "" : ` ${JSON.stringify(detail).slice(0, 400)}`}`);
};

// --- DevTools ----------------------------------------------------------------

let socket = null;
let nextId = 1;

/** Closes the DevTools connection and its port forward (before the app goes away). */
function disconnect() {
  socket?.close();
  socket = null;
  try {
    adb("forward", "--remove", `tcp:${PORT}`);
  } catch {
    // nothing forwarded
  }
}

async function connect() {
  disconnect();
  let name = "";
  for (let i = 0; i < 60 && !name; i += 1) {
    const pid = shell("pidof", PKG);
    if (pid) {
      const unix = shell("cat", "/proc/net/unix");
      if (unix.includes(`webview_devtools_remote_${pid}`)) name = `webview_devtools_remote_${pid}`;
    }
    if (!name) await sleep(1000);
  }
  if (!name) throw new Error("no WebView DevTools socket (is this a debug build?)");
  adb("forward", `tcp:${PORT}`, `localabstract:${name}`);
  let target = null;
  for (let i = 0; i < 30 && !target; i += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(5000) })).json();
      target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    } catch {
      // not forwarded yet
    }
    if (!target) await sleep(1000);
  }
  if (!target) throw new Error("no DevTools page target");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
    setTimeout(() => reject(new Error("DevTools socket did not open in 15 s")), 15_000);
  });
  await waitFor(() => page(() => Boolean(window.__TAURI_INTERNALS__ && document.body?.innerText.trim())), "the app's page", 60_000);
  await page(HELPERS);
}

/** Runs `fn(...args)` in the app's page and returns its (awaited) value. */
function page(fn, ...args) {
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error("DevTools evaluate timed out")), 90_000);
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else if (message.result.exceptionDetails) reject(new Error(JSON.stringify(message.result.exceptionDetails).slice(0, 500)));
      else resolve(message.result.result.value);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}

async function waitFor(probe, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    let value = null;
    try {
      value = await probe();
    } catch {
      // not there yet
    }
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

// Installed in the page after every (re)connect.
function HELPERS() {
  const s = (window.__smoke ??= { errors: [] });
  if (!s.listening) {
    s.listening = true;
    addEventListener("error", (event) => {
      const message = String(event.message ?? event.error);
      // The spec's notice that a ResizeObserver callback resized something
      // again within the frame; delivered next frame, not an error in the app.
      if (/^ResizeObserver loop/.test(message)) return;
      s.errors.push(`${message.slice(0, 300)} @ ${String(event.filename ?? "").split("/").pop()}:${event.lineno ?? "?"}`);
    });
    // With the first frames of the stack: a bare message does not say which
    // of a dozen call sites threw.
    addEventListener("unhandledrejection", (event) => {
      const stack = String(event.reason?.stack ?? "").split("\n").slice(1, 5).map((line) => line.trim().replace(/https?:\/\/[^/]+\//, "")).join(" < ");
      s.errors.push(`unhandled: ${String(event.reason?.message ?? event.reason).slice(0, 300)}${stack ? ` [${stack.slice(0, 500)}]` : ""}`);
    });
  }
  s.invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  s.view = () => document.querySelector("foliate-view");
  s.frames = () => {
    const out = [];
    for (const v of document.querySelectorAll("foliate-view")) {
      for (const { doc } of v.renderer?.getContents?.() ?? []) if (doc?.body) out.push(doc);
    }
    return out;
  };
  s.pageText = () => s.frames().map((doc) => doc.body.textContent).join(" ").replace(/\s+/g, " ").trim();
  s.where = () => {
    const last = s.view()?.lastLocation;
    return last ? { fraction: last.fraction ?? null, cfi: String(last.cfi ?? "") } : null;
  };
  s.navigate = async (path) => {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
    await new Promise((resolve) => setTimeout(resolve, 500));
  };
  s.escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  s.cards = () => [...document.querySelectorAll('[role="menu"], [role="dialog"], [role="region"]')];
  return true;
}

// --- Screen coordinates ------------------------------------------------------

let screen = null;
/** The WebView's box on screen and the CSS-to-device-pixel scale. */
async function measureScreen() {
  const dpr = await page(() => devicePixelRatio);
  shell("uiautomator", "dump", "/sdcard/smoke-ui.xml");
  const xml = shell("cat", "/sdcard/smoke-ui.xml");
  const match = xml.match(/class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  const [width, height] = shell("wm", "size").match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);
  screen = match
    ? { left: Number(match[1]), top: Number(match[2]), right: Number(match[3]), bottom: Number(match[4]), dpr, width, height }
    : { left: 0, top: 0, right: width, bottom: height, dpr, width, height };
  report.notes.screen = screen;
}
const toDevice = (x, y) => [Math.round(screen.left + x * screen.dpr), Math.round(screen.top + y * screen.dpr)];
const tapCss = (x, y) => adb("shell", "input", "tap", ...toDevice(x, y).map(String));
const swipe = (fromX, toX, y) => adb("shell", "input", "swipe", String(Math.round(fromX)), String(Math.round(y)), String(Math.round(toX)), String(Math.round(y)), "250");

const sameSpot = (a, b) => Boolean(a && b && a.cfi === b.cfi);
/**
 * Where the reader comes to rest after a gesture: the first location that
 * differs from `from` and then holds for 1.5 s (a page turn animates, and the
 * location can be reported on the way).
 */
async function waitMoved(from, ms = 10_000) {
  const end = Date.now() + ms;
  let last = null;
  let since = 0;
  while (Date.now() < end) {
    const now = await page(() => window.__smoke.where()).catch(() => null);
    if (now && !sameSpot(now, from)) {
      if (!sameSpot(now, last)) {
        last = now;
        since = Date.now();
      } else if (Date.now() - since >= 1500) {
        return now;
      }
    }
    await sleep(250);
  }
  return last;
}

// --- The run -------------------------------------------------------------------

async function run() {
  await connect();
  await measureScreen();
  const midY = (screen.top + screen.bottom) / 2;

  // 1. The shelf.
  await page(() => window.__smoke.navigate("/"));
  const books = await page(() => window.__smoke.invoke("list_books", { limit: 50 }).then((list) => list.books.map((b) => ({ id: b.id, title: b.title }))));
  report.notes.books = books;
  const pride = books.find((b) => /pride/i.test(b.title));
  check("the shelf lists the imported books", Boolean(pride) && books.some((b) => /gatsby/i.test(b.title)), books.map((b) => b.title));
  if (!pride) throw new Error("Pride and Prejudice is not on the shelf (did the import check run?)");
  const shown = await waitFor(() => page(() => /pride/i.test(document.body.innerText)), "the title on the shelf", 15_000).catch(() => false);
  check("the shelf shows the book", shown);
  screenshot("smoke-1-shelf");

  // 2. Open it. A phone now reads in continuous scroll by default (#291);
  // this run checks page turns by touch, so it asks for pages first.
  await page(() => window.__smoke.invoke("set_setting", { key: "reading_mode", value: "paginated" }));
  await page((id) => window.__smoke.navigate(`/reader/${id}`), pride.id);
  await waitFor(() => page(() => window.__smoke.pageText().length > 200 && window.__smoke.where()), "the chapter text", 90_000);
  await sleep(2500);
  check("the book opens and shows text", true, await page(() => window.__smoke.pageText().slice(0, 120)));
  const guideUp = () => page(() => [...document.querySelectorAll('body > [role="button"]')].some((el) => el.className.includes("fixed")));
  if (await waitFor(guideUp, "the zone guide", 6000).catch(() => false)) {
    screenshot("smoke-2-zone-guide");
    tapCss(...(await page(() => [innerWidth / 2, innerHeight / 2])));
    await sleep(1200);
    check("a tap clears the zone guide", !(await guideUp()));
  } else {
    report.notes.zoneGuide = "not shown";
  }
  screenshot("smoke-2-reader");

  // 3. Turning pages, by touch.
  const start = await page(() => window.__smoke.where());
  swipe(screen.left + (screen.right - screen.left) * 0.85, screen.left + (screen.right - screen.left) * 0.15, midY);
  const forward = await waitMoved(start);
  check("a swipe left turns the page forward", forward && (forward.fraction ?? 0) >= (start.fraction ?? 0), { start, forward });
  screenshot("smoke-3-turned");
  await sleep(800);
  swipe(screen.left + (screen.right - screen.left) * 0.15, screen.left + (screen.right - screen.left) * 0.85, midY);
  const back = forward ? await waitMoved(forward) : null;
  check("a swipe right turns back to the same page", sameSpot(back, start), { start, back });
  await sleep(800);
  const beforeTap = await page(() => window.__smoke.where());
  // The right edge's margin: a tap zone, clear of any word.
  tapCss(...(await page(() => [innerWidth * 0.97, innerHeight / 2])));
  const tapped = await waitMoved(beforeTap);
  check("a tap on the right edge turns forward", Boolean(tapped), { beforeTap, tapped });
  // An edge tap turns exactly one page; a swipe from the same page has to
  // land on the same next page, not skip one.
  if (sameSpot(beforeTap, start) && tapped && forward) {
    check("a swipe turns one page, like a tap", sameSpot(forward, tapped), { swipe: forward, tap: tapped });
  }
  if (!tapped) await page(() => window.__smoke.escape());
  await sleep(1000);

  // 4. Tap a word: its card opens and shows the dictionary entry.
  const target = await page(() => {
    for (const doc of window.__smoke.frames()) {
      const frameRect = doc.defaultView.frameElement.getBoundingClientRect();
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const re = /\b[a-z]{6,}\b/g;
        for (let m = re.exec(node.data); m; m = re.exec(node.data)) {
          const range = doc.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          const rect = range.getClientRects()[0];
          if (!rect || rect.width === 0) continue;
          const x = frameRect.left + rect.left + rect.width / 2;
          const y = frameRect.top + rect.top + rect.height / 2;
          if (x > innerWidth * 0.2 && x < innerWidth * 0.8 && y > innerHeight * 0.25 && y < innerHeight * 0.75) {
            return { word: m[0], x, y };
          }
        }
      }
    }
    return null;
  });
  report.notes.word = target;
  if (!target) throw new Error("no word to tap on the page");
  const cardsBefore = await page(() => window.__smoke.cards().length);
  tapCss(target.x, target.y);
  const opened = await waitFor(() => page((n) => window.__smoke.cards().length > n, cardsBefore), "the word's card", 15_000).catch(() => false);
  check("tapping a word opens its card", opened, target);
  const entry = await page((word) => window.__smoke.invoke("dictionary_lookup_word", { word }).then(
    (e) => ({ ok: true, senses: (e.groups ?? []).flatMap((g) => g.senses).slice(0, 6), summary: e.fallback_summary ?? null, source: e.source ?? null }),
    (error) => ({ ok: false, error: String(error?.message ?? error) }),
  ), target.word);
  report.notes.entry = entry;
  check("the dictionary answers the word", entry.ok && (entry.senses.length > 0 || entry.summary), entry);
  if (opened && entry.ok) {
    const needles = [...entry.senses, entry.summary].filter(Boolean).map((t) => t.replace(/\s+/g, " ").trim().slice(0, 8));
    const showsIt = await waitFor(() => page((n) => {
      const text = (window.__smoke.cards().at(-1)?.textContent ?? "").replace(/\s+/g, " ");
      return n.some((needle) => text.includes(needle));
    }, needles), "the entry in the card", 15_000).catch(() => false);
    check("the card shows the entry", showsIt, await page(() => (window.__smoke.cards().at(-1)?.textContent ?? "").replace(/\s+/g, " ").slice(0, 200)));
  }
  screenshot("smoke-4-word-card");

  // 5. The card's pronounce button speaks.
  const playLabels = labels("speech.play");
  const button = await page((names) => {
    const el = [...(window.__smoke.cards().at(-1)?.querySelectorAll("button") ?? [])].find((b) => names.includes(b.getAttribute("aria-label")));
    if (!el) return null;
    const s = window.__smoke;
    s.speech = { speak: 0, media: 0 };
    if (!s.hooked) {
      s.hooked = true;
      const speak = speechSynthesis.speak.bind(speechSynthesis);
      speechSynthesis.speak = (u) => {
        s.speech.speak += 1;
        return speak(u);
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        s.speech.media += 1;
        return play.apply(this, args);
      };
    }
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, playLabels);
  check("the card has a pronounce button", Boolean(button), playLabels);
  if (button) {
    tapCss(button.x, button.y);
    const started = await waitFor(() => page((names) => {
      const s = window.__smoke.speech;
      const el = [...(window.__smoke.cards().at(-1)?.querySelectorAll("button") ?? [])].find((b) => b.querySelector("svg.animate-pulse, svg.animate-spin"));
      return s.speak + s.media > 0 || el ? { ...s, busy: Boolean(el) } : null;
    }, playLabels), "speech to start", 10_000).catch(() => null);
    await sleep(1500);
    const unavailable = await page((name) => Boolean(document.querySelector(`[aria-label="${name}"]`)), i18n.en["speech.unavailable"]);
    check("the pronounce button starts speech", Boolean(started) && !unavailable, { started, unavailable });
    screenshot("smoke-5-pronounce");
  }
  await page(() => window.__smoke.escape());
  await sleep(1000);

  // 6. What survives the app being killed.
  const saved = await page(() => window.__smoke.where());
  await page(() => window.__smoke.navigate("/"));
  await sleep(1500);
  await page(() => window.dispatchEvent(new CustomEvent("open-settings", { detail: "reading" })));
  const stepper = await waitFor(() => page(() => {
    const plus = document.querySelector('[role="dialog"] button[aria-label$=" +"]');
    const field = plus?.parentElement.querySelector("input");
    return plus && field ? { label: plus.getAttribute("aria-label"), value: field.value } : null;
  }), "a settings stepper", 15_000);
  const settingsBefore = await page(() => window.__smoke.invoke("get_all_settings"));
  await page((label) => document.querySelector(`[role="dialog"] button[aria-label="${label}"]`).click(), stepper.label);
  await sleep(1500);
  const raised = await page((label) => document.querySelector(`[role="dialog"] button[aria-label="${label}"]`).parentElement.querySelector("input").value, stepper.label);
  const settingsAfter = await page(() => window.__smoke.invoke("get_all_settings"));
  const changed = Object.keys(settingsAfter).filter((k) => settingsAfter[k] !== settingsBefore[k]);
  report.notes.stepper = { ...stepper, raised, changed: changed.map((k) => `${k}: ${settingsBefore[k]} -> ${settingsAfter[k]}`) };
  check("a settings stepper steps up and is stored", Number(raised) > Number(stepper.value) && changed.length > 0, report.notes.stepper);
  screenshot("smoke-6-settings");
  await page(() => window.__smoke.escape());
  await sleep(400);
  await page(() => window.__smoke.escape());
  await sleep(2000);
  const errorsBefore = await page(() => window.__smoke.errors);

  log("killing the app and starting it again");
  disconnect();
  shell("am", "force-stop", PKG);
  await sleep(1500);
  shell("am", "start", "-W", "-n", `${PKG}/.MainActivity`);
  await connect();
  await sleep(2000);
  const settingsReborn = await page(() => window.__smoke.invoke("get_all_settings"));
  check("the setting is still stored after a restart", changed.length > 0 && changed.every((k) => settingsReborn[k] === settingsAfter[k]),
    changed.map((k) => `${k}=${settingsReborn[k]}`));
  await page(() => window.dispatchEvent(new CustomEvent("open-settings", { detail: "reading" })));
  const reborn = await waitFor(() => page((label) => document.querySelector(`[role="dialog"] button[aria-label="${label}"]`)?.parentElement.querySelector("input")?.value, stepper.label), "the stepper again", 15_000).catch(() => null);
  check("the settings page shows the stored value after a restart", reborn === raised, { raised, reborn });
  screenshot("smoke-7-settings-after-restart");
  // Put it back.
  await page((label) => document.querySelector(`[role="dialog"] button[aria-label="${label}"]`)?.click(), stepper.label.replace(/ \+$/, " −"));
  await sleep(800);
  await page(() => window.__smoke.escape());
  await sleep(400);
  await page(() => window.__smoke.escape());
  await sleep(800);

  const booksReborn = await page(() => window.__smoke.invoke("list_books", { limit: 50 }).then((list) => list.books.map((b) => b.title)));
  check("the library is still there after a restart", booksReborn.length === books.length, booksReborn);
  await page((id) => window.__smoke.navigate(`/reader/${id}`), pride.id);
  const reopened = await waitFor(() => page(() => window.__smoke.pageText().length > 200 && window.__smoke.where()), "the chapter text after a restart", 90_000).catch(() => null);
  await sleep(2000);
  const finalSpot = (await page(() => window.__smoke.where())) ?? reopened;
  check("the reading position is kept after a restart",
    saved && finalSpot && Math.abs((saved.fraction ?? 0) - (finalSpot.fraction ?? 0)) < 0.005,
    { saved, reopened: finalSpot });
  screenshot("smoke-8-reopened");
  await page(() => window.__smoke.navigate("/"));
  await sleep(1500);

  // 7. The book shared again from another app, while on the shelf: one copy,
  // opened where it was left. Share (SEND) first; `am` does not always pass a
  // share's read grant on, so Open with (VIEW), which reaches the same import
  // (BookIntakePlugin.kt), stands in when the share brought nothing.
  const pushed = "Pride_and_Prejudice.epub"; // android-import-check.sh's picked book
  // MediaStore's URI for it: the shell can pass a read grant on for that one,
  // not for a documents URI. The device shell takes the words apart again, so
  // the SQL quotes ride inside double quotes.
  let found;
  try {
    found = shell("content", "query", "--uri", "content://media/external/file", "--projection", "_id", "--where", `"_display_name='${pushed}'"`);
  } catch (error) {
    found = String(error.message);
  }
  const mediaId = (found.match(/_id=(\d+)/) ?? [])[1];
  const pushedUri = mediaId ? `content://media/external/file/${mediaId}` : null;
  const shelfBefore = await page(() => window.__smoke.invoke("list_books", { limit: 50 }).then((list) => list.books.length));
  const openedAgain = () => waitFor(() => page((id) => location.pathname === `/reader/${id}` && window.__smoke.pageText().length > 200 && window.__smoke.where(), pride.id), "the shared book in the reader", 30_000).catch(() => null);
  // An intent the system refuses is a failed check, not the end of the run.
  const send = (...intent) => {
    try {
      shell("am", "start", "-W", ...intent, "--grant-read-uri-permission", "-p", PKG);
      return "started";
    } catch (error) {
      return String(error.message).split("\n").find((line) => /Exception|Error:/.test(line)) ?? String(error.message);
    }
  };
  const attempts = {};
  let sharedBy = null;
  let shared = null;
  if (pushedUri) {
    attempts.share = send("-a", "android.intent.action.SEND", "-t", "application/epub+zip", "--eu", "android.intent.extra.STREAM", pushedUri);
    shared = await openedAgain();
    sharedBy = "share";
    if (!shared) {
      attempts.openWith = send("-a", "android.intent.action.VIEW", "-d", pushedUri, "-t", "application/epub+zip");
      shared = await openedAgain();
      sharedBy = "open with";
    }
  } else {
    attempts.query = found.slice(0, 300);
  }
  await sleep(2500);
  const sharedSpot = (await page(() => window.__smoke.where()).catch(() => null)) ?? shared;
  const shelfAfter = await page(() => window.__smoke.invoke("list_books", { limit: 50 }).then((list) => list.books.map((b) => b.title)));
  report.notes.sharedAgain = { by: sharedBy, uri: pushedUri, attempts, leftAt: finalSpot, openedAt: sharedSpot, before: shelfBefore, after: shelfAfter };
  check("a book shared again opens where it was left, one copy on the shelf",
    Boolean(shared) && shelfAfter.length === shelfBefore && shelfAfter.filter((title) => /pride/i.test(title)).length === 1
      && finalSpot && sharedSpot && Math.abs((finalSpot.fraction ?? 0) - (sharedSpot.fraction ?? 0)) < 0.005,
    report.notes.sharedAgain);
  screenshot("smoke-9-shared-again");
  await page(() => window.__smoke.navigate("/"));

  const errors = [...errorsBefore, ...(await page(() => window.__smoke.errors))];
  check("no uncaught page errors", errors.length === 0, errors);
}

// --- The gallery ---------------------------------------------------------------
//
// Not a check: a screenshot of every main page in Chinese, light and dark
// (Android's own night mode, the app on 跟随系统), named gallery-<theme>-NN-<page>.
// Anything it cannot reach is noted in smoke.json and skipped.

async function shoot(name) {
  await sleep(1500);
  screenshot(name);
  report.notes.gallery.push(name);
}

async function clickLabel(names, within = "") {
  return page((n, scope) => {
    const root = scope ? document.querySelector(scope) : document;
    const el = [...(root?.querySelectorAll("button, [role='button'], [role='tab'], a") ?? [])]
      .find((b) => n.includes(b.getAttribute("aria-label")) || n.includes(b.textContent.trim()));
    if (!el) return false;
    el.click();
    return true;
  }, names, within);
}

/**
 * The system back key (what a reader presses) until the reader or page under
 * it is bare again: one press, and a second only if a dialog, menu or sheet
 * is still there.
 */
async function closeWithBack(what = "") {
  const state = () => page(() => ({
    path: location.pathname,
    layers: [...document.querySelectorAll('[role="dialog"], [role="menu"], [data-sheet-detent]')]
      .map((el) => `${el.getAttribute("role") ?? ""}${el.dataset.sheetDetent ? `@${el.dataset.sheetDetent}` : ""}${el.getClientRects().length ? "" : "(hidden)"}`),
  }));
  const before = await state();
  // What the page hears of the press: every keydown (host and book frames)
  // and whether the shell's back handler ran.
  await page(() => {
    const s = window.__smoke;
    s.keys = [];
    const note = (where) => (event) => s.keys.push(`${where}:${event.key}${event.defaultPrevented ? "(prevented)" : ""}@${event.target?.tagName ?? "?"}`);
    if (!s.keyHooked) {
      s.keyHooked = true;
      addEventListener("keydown", note("window"), true);
      addEventListener("popstate", () => s.keys.push("popstate"));
      for (const name of ["back", "go", "pushState", "replaceState"]) {
        const original = history[name].bind(history);
        history[name] = (...args) => {
          s.keys.push(`history.${name}(${String(args[2] ?? args[0] ?? "").slice(0, 40)}) ${(new Error().stack ?? "").split("\n").slice(2, 5).map((l) => l.trim().slice(0, 80)).join(" < ")}`);
          return original(...args);
        };
      }
      for (const type of ["pointerdown", "touchstart", "click", "blur", "focusin"]) {
        addEventListener(type, (event) => s.keys.push(`${type}@${event.target?.tagName ?? "?"}`), true);
      }
      const back = window.__lanternSystemBack;
      if (back) window.__lanternSystemBack = (...args) => {
        s.keys.push(`systemBack active=${document.activeElement?.tagName}`);
        return back(...args);
      };
    }
    for (const doc of s.frames()) {
      if (doc.__smokeKeys) continue;
      doc.__smokeKeys = true;
      doc.addEventListener("keydown", note("frame"), true);
    }
  });
  try {
    before.focus = (shell("dumpsys", "window").match(/mCurrentFocus=[^\n]*/) ?? [""])[0].slice(0, 160);
  } catch {
    // diagnostics only
  }
  before.selection = await page(() => window.__smoke.frames().map((d) => String(d.getSelection?.() ?? "")).join("|").slice(0, 60)).catch(() => null);
  const trace = [before];
  for (let i = 0; i < 2; i += 1) {
    shell("input", "keyevent", "KEYCODE_BACK");
    // Long enough for a sheet's closing animation, so a sheet on its way out
    // is not read as still open.
    await sleep(1800);
    const now = await state();
    now.keys = await page(() => window.__smoke.keys.splice(0)).catch(() => null);
    trace.push(now);
    if (!now.layers.some((l) => !l.endsWith("(hidden)")) || now.path !== before.path) break;
  }
  (report.notes.backTrace ??= []).push({ what, trace });
  const last = trace.at(-1);
  const layerWasOpen = before.layers.some((l) => !l.endsWith("(hidden)"));
  if (layerWasOpen && before.path.startsWith("/reader/") && trace.length === 2 && last.path !== before.path) {
    check(`one back press closes ${what} without leaving the reader`, false, trace);
  }
  if (last.layers.some((l) => !l.endsWith("(hidden)"))) throw new Error(`a layer stayed open after two back presses: ${JSON.stringify(trace)}`);
}

async function relaunch() {
  disconnect();
  shell("am", "force-stop", PKG);
  await sleep(1500);
  shell("am", "start", "-W", "-n", `${PKG}/.MainActivity`);
  await connect();
  await sleep(2500);
}

async function galleryPass(theme, pride) {
  shell("cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
  await relaunch();
  const tag = (n, name) => `gallery-${theme}-${String(n).padStart(2, "0")}-${name}`;
  let n = 1;
  const attempt = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      report.notes.galleryMissed.push(`${theme} ${name}: ${error.message.slice(0, 200)}`);
    }
  };
  await page(() => window.__smoke.navigate("/"));
  // The five workspaces, by the tab bar.
  const tabs = await page(() => [...(document.querySelector("nav.glass-bar")?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim()));
  for (const [i, label] of tabs.entries()) {
    await attempt(label, async () => {
      await page((index) => document.querySelector("nav.glass-bar").querySelectorAll("button")[index].click(), i);
      await shoot(tag(n++, label));
      // The pinned compact title (LargeTitleBar) may only ever show this
      // page's own heading, and only once it has scrolled away.
      const bar = await page(() => {
        const span = document.querySelector('div[aria-hidden="true"].fixed.top-0 > span.truncate');
        const shown = span && getComputedStyle(span).opacity !== "0" ? span.textContent.trim() : "";
        const own = [...document.querySelectorAll("[data-large-title]")].find((el) => el.getClientRects().length)?.textContent.trim() ?? "";
        return { shown, own };
      });
      if (bar.shown && bar.shown !== bar.own) {
        check(`${theme} ${label}: the top bar shows this page's title`, false, bar);
      }
    });
  }
  await page(() => document.querySelector("nav.glass-bar")?.querySelectorAll("button")[0]?.click());
  await attempt("搜索", async () => {
    if (!(await clickLabel(labels("nav.search")))) throw new Error("no search button");
    await shoot(tag(n++, "搜索"));
    await closeWithBack("搜索");
  });

  await page((id) => window.__smoke.navigate(`/reader/${id}`), pride.id);
  await waitFor(() => page(() => window.__smoke.pageText().length > 200), "the chapter text", 90_000);
  await shoot(tag(n++, "阅读页"));
  const inReader = async () => {
    if (await page(() => location.pathname.startsWith("/reader/"))) return;
    report.notes.galleryMissed.push(`${theme}: back on the shelf before the next shot; reopening the book`);
    await page((id) => window.__smoke.navigate(`/reader/${id}`), pride.id);
    await waitFor(() => page(() => window.__smoke.pageText().length > 200), "the chapter text", 60_000);
    await sleep(1500);
  };
  const panel = async (name, key) => attempt(name, async () => {
    await inReader();
    await clickLabel(labels("reader.showControls"));
    await sleep(800);
    if (!(await clickLabel(labels(key)))) throw new Error(`no ${key} button`);
    await shoot(tag(n++, name));
    await closeWithBack(name);
  });
  await attempt("阅读页控件", async () => {
    if (!(await clickLabel(labels("reader.showControls")))) throw new Error("no show-controls button");
    await shoot(tag(n++, "阅读页控件"));
    await page(() => window.__smoke.escape());
    await sleep(800);
  });
  await panel("目录", "reader.chrome.contents");
  await panel("排版", "reader.chrome.typography");
  await panel("朗读", "reader.chrome.readAloud");
  await attempt("查词", async () => {
    await inReader();
    const word = await page(() => {
      for (const doc of window.__smoke.frames()) {
        const frameRect = doc.defaultView.frameElement.getBoundingClientRect();
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const re = /\b[a-z]{6,}\b/g;
          for (let m = re.exec(node.data); m; m = re.exec(node.data)) {
            const range = doc.createRange();
            range.setStart(node, m.index);
            range.setEnd(node, m.index + m[0].length);
            const rect = range.getClientRects()[0];
            if (!rect || rect.width === 0) continue;
            const x = frameRect.left + rect.left + rect.width / 2;
            const y = frameRect.top + rect.top + rect.height / 2;
            if (x > innerWidth * 0.2 && x < innerWidth * 0.8 && y > innerHeight * 0.3 && y < innerHeight * 0.6) return { x, y };
          }
        }
      }
      return null;
    });
    if (!word) throw new Error("no word on the page");
    tapCss(word.x, word.y);
    await sleep(3000);
    await shoot(tag(n++, "查词"));
    await closeWithBack("查词");
  });

  await page(() => window.__smoke.navigate("/"));
  await sleep(1000);
  for (const [name, destination] of [["设置", "root"], ["设置-通用", "general"], ["设置-阅读", "reading"]]) {
    await attempt(name, async () => {
      await page((d) => window.dispatchEvent(new CustomEvent("open-settings", { detail: d })), destination);
      await waitFor(() => page(() => Boolean(document.querySelector('[role="dialog"]'))), "the settings", 10_000);
      await shoot(tag(n++, name));
      await page(() => window.__smoke.escape());
      await sleep(400);
      await page(() => window.__smoke.escape());
      await sleep(600);
    });
  }
}

async function gallery() {
  report.notes.gallery = [];
  report.notes.galleryMissed = [];
  try {
    await connect();
    const books = await page(() => window.__smoke.invoke("list_books", { limit: 50 }).then((list) => list.books));
    const pride = books.find((b) => /pride/i.test(b.title));
    if (!pride) throw new Error("no book to open");
    await page(() => window.__smoke.invoke("set_setting", { key: "language", value: "zh" }).then(() => localStorage.setItem("lantern-language", "zh")));
    for (const theme of ["light", "dark"]) await galleryPass(theme, pride);
  } catch (error) {
    report.notes.galleryMissed.push(`stopped: ${error.message.slice(0, 300)}`);
  } finally {
    try {
      shell("cmd", "uimode", "night", "no");
    } catch {
      // the emulator is going away anyway
    }
  }
  log(`gallery: ${report.notes.gallery.length} screenshots; missed: ${JSON.stringify(report.notes.galleryMissed)}`);
  log(`back presses: ${JSON.stringify(report.notes.backTrace ?? [])}`);
}

try {
  await run();
} catch (error) {
  report.failures.push(`stopped: ${error.message}`);
  log(`stopped: ${error.stack ?? error}`);
  screenshot("smoke-stopped");
}
await gallery();
disconnect();
writeFileSync(join(OUT, "smoke.json"), JSON.stringify(report, null, 2));
if (report.failures.length) {
  log(`FAIL\n- ${report.failures.join("\n- ")}`);
  process.exit(1);
}
log("PASS");
