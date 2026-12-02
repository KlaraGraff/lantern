/**
 * Mock of `@tauri-apps/api/core`.
 *
 * `invoke` resolves in three steps:
 *   1. a hand-written fixture (`invoke-fixtures.ts`), for explicitly modeled
 *      rendering and interaction paths;
 *   2. a deliberate rejection, for the handful that would need a live network
 *      (AI, speech, dictionary) — recorded separately so the sweep never counts
 *      them as app bugs;
 *   3. otherwise a *shape-guessed* stub derived from the Rust return type, and
 *      the command name is logged once as `[harness] unstubbed command: <name>`.
 *
 * Step 3 is the important one: an unstubbed command is a gap in the harness,
 * never a failure of the app. The sweep report keeps the two apart.
 */
import { hasFixture, resolveFixture, DELIBERATE_REJECTIONS } from "../invoke-fixtures";
import { stubValueFor } from "../shape-defaults";
import { harness, recordCall } from "../state";
import { macrotask } from "../task";
import { collectBoundaryDiagnostic, context } from "../collectors";

export type InvokeArgs = Record<string, unknown>;

/**
 * Resolves on the next macrotask, so the app's loading states get a turn — but
 * via `MessageChannel`, not `setTimeout`: a hidden tab clamps timers to ~1Hz,
 * which would make every single IPC call in the app take a second.
 */
export function invoke<T = unknown>(command: string, args?: InvokeArgs): Promise<T> {
  const callArgs = args ?? {};
  recordCall(command, callArgs);
  collectBoundaryDiagnostic(command, callArgs);
  // Capture the initiating route/action, before the asynchronous response can
  // be attributed to whichever page happens to be visible next.
  if (!hasFixture(command) && !DELIBERATE_REJECTIONS[command]) {
    const gap = { command, route: location.pathname, action: context.action, status: "not-covered" as const };
    if (!harness.coverageGaps.some((item) => item.command === gap.command && item.route === gap.route && item.action === gap.action)) {
      harness.coverageGaps.push(gap);
    }
  }

  return new Promise<T>((resolve, reject) => {
    void macrotask().then(() => {
      // `scripts/perf/` swaps in large fixtures per command. A function override
      // also gets the answer it replaces, so it can patch one field of it.
      const perfOverride = (globalThis as { __PERF_OVERRIDES__?: Record<string, unknown> }).__PERF_OVERRIDES__?.[command];
      if (perfOverride !== undefined) {
        const standard = () => (hasFixture(command) ? resolveFixture(command, callArgs) : stubValueFor(command));
        resolve((typeof perfOverride === "function" ? perfOverride(callArgs, standard) : perfOverride) as T);
        return;
      }
      const deliberate = DELIBERATE_REJECTIONS[command];
      if (deliberate) {
        harness.rejected.add(command);
        reject(new Error(deliberate));
        return;
      }
      if (hasFixture(command)) {
        try {
          resolve(resolveFixture(command, callArgs) as T);
        } catch (error) {
          // A throwing fixture is a harness bug; surface it loudly but tagged.
          console.error(`[harness] fixture for "${command}" threw`, error);
          reject(error);
        }
        return;
      }
      if (!harness.unstubbed.has(command)) {
        harness.unstubbed.add(command);
        console.info(`[harness] unstubbed command: ${command}`);
      }
      harness.stubsSinceMark.push(command);
      resolve(stubValueFor(command) as T);
    });
  });
}

/**
 * Book files map onto the two real fixtures the harness Vite middleware serves,
 * so the reader opens a genuine EPUB/PDF through foliate-js. Anything else
 * (covers, fonts) becomes a harmless same-origin URL.
 */
export function convertFileSrc(filePath: string, _protocol?: string): string {
  void _protocol;
  // 样张书架的书本来就是 harness 自己在伺服的真 EPUB（`harness/promo/`），
  // 路径已经是能取的 URL，别把它折回那本测试用的小 EPUB。
  if ((filePath ?? "").startsWith("/__harness/")) return filePath;
  const lower = (filePath ?? "").toLowerCase();
  if (lower.endsWith(".pdf")) return "/__harness/book.pdf";
  if (/\.(epub|mobi|azw3?|fb2|fbz|cbz)$/.test(lower)) return "/__harness/book.epub";
  return `/__harness/file?path=${encodeURIComponent(filePath ?? "")}`;
}

export const isTauri = true;

/** Tauri's own error wrapper; a couple of call sites `instanceof` it. */
export class Channel<T = unknown> {
  onmessage: ((message: T) => void) | null = null;
  id = 0;
  toJSON() {
    return `__CHANNEL__:${this.id}`;
  }
}

export class Resource {
  readonly rid: number = 0;
  async close(): Promise<void> {}
}

export function transformCallback(callback?: (response: unknown) => void): number {
  void callback;
  return 0;
}

export async function addPluginListener(): Promise<{ unregister: () => Promise<void> }> {
  return { unregister: async () => {} };
}

export const PermissionState = {} as const;
