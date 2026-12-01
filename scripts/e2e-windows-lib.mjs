// Shared helpers for the Windows real-app checks (e2e-updater.mjs and
// e2e-backup-restore.mjs). Windows only: it ends processes with taskkill and
// reads the app's own folders under %APPDATA% and %LOCALAPPDATA%.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const IDENTIFIER = "com.klaragraff.lantern-dev";
export const DEVTOOLS_PORT = 9222;
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Where a debug build keeps its library and its logs. Tauri asks the shell for
 * these folders, which ignores APPDATA/LOCALAPPDATA, so a test uses the
 * runner's own folders and empties them first: the runner is thrown away.
 */
export const dataDir = () => join(process.env.APPDATA, IDENTIFIER);
export const logDir = () => join(process.env.LOCALAPPDATA, IDENTIFIER, "logs");

/** The app's log text (all .log files in its log folder, oldest first). */
export function readLog() {
  const dir = logDir();
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .filter((name) => name.endsWith(".log"))
    .sort()
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
}

/** How many times the app has logged its start line so far. */
export const startCount = () => (readLog().match(/lantern start v/g) ?? []).length;

/** End whatever a launch left running, WebView2 included. */
export function endApp() {
  for (const image of ["lantern.exe", "msedgewebview2.exe"]) {
    spawnSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" });
  }
}

/** Print the tail of the app's logs, to see why a launch failed. */
export function printLogs(lines = 60) {
  const text = readLog();
  if (text) console.log(`--- app log (last ${lines} lines)\n${text.split("\n").slice(-lines).join("\n")}`);
}

/** The app's page target, once WebView2 has opened its DevTools port. */
export async function pageTarget(seconds = 120) {
  for (let i = 0; i < seconds * 2; i += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`)).json();
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error(`no DevTools port ${DEVTOOLS_PORT} after ${seconds} seconds`);
}

/** A DevTools connection to the app's page: `evaluate(expression)` returns the awaited value. */
export async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((open, fail) => {
    socket.onopen = open;
    socket.onerror = () => fail(new Error("DevTools connection failed"));
  });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const reply = waiting.get(message.id);
    if (!reply) return;
    waiting.delete(message.id);
    if (message.error) reply.fail(new Error(message.error.message));
    else reply.done(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      next += 1;
      waiting.set(next, { done, fail });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, evaluate, close: () => socket.close() };
}
