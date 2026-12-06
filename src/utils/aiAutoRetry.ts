/**
 * When a failed AI request tries again by itself (audit item 1, E2).
 *
 * A failure that passes on its own — a busy service, an error on the
 * service's side, an answer that never came — is retried once its service is
 * due again, so the reader does not have to come back and press Retry. Being
 * offline retries once the device is back online. A failure the reader has to
 * fix (credit, keys, a model name, a region) never retries by itself: there
 * the reader acts, and topping up retries once they come back to Lantern
 * (`AiFailureNotice`).
 *
 * The retry is the surface's own Retry, which asks the route to try every
 * service again in the reader's order; the wait only keeps it from asking a
 * busy service before it said it would be ready.
 */
import type { AiFailure } from "./aiFailure.ts";

/** The kinds that pass by themselves: rate limits, server errors, slow answers. */
export const PASSING_KINDS: ReadonlySet<string> = new Set(["rate_limit", "provider_5xx", "timeout"]);

/** Never sooner than this, so the notice is read before it goes. */
const MIN_WAIT_MS = 2_000;
/** Past this the wait is the reader's call, not a timer's. */
export const MAX_WAIT_MS = 10 * 60_000;
/**
 * A due time this far in the past belongs to a failure from earlier — one a
 * discussion kept in its history — not to the request that just failed.
 */
const STALE_MS = 5_000;
/** How often the same failure may retry by itself within the window. */
export const MAX_AUTO_RETRIES = 3;
export const AUTO_RETRY_WINDOW_MS = 10 * 60_000;

export type AutoRetryPlan =
  /** Retry at `at`; the services whose lines say so. */
  | { type: "at"; at: number; profileIds: string[] }
  /** Retry once the device is back online. */
  | { type: "online" };

/**
 * The same failure again: the same services failing the same way. A retry
 * that fails for a new reason starts its own count.
 */
export function failureSignature(failure: AiFailure): string {
  if (failure.code) return failure.code;
  if (failure.services.length === 0) return failure.kind;
  return failure.services.map((service) => `${service.profileId}:${service.kind}`).join("|");
}

/** When this failure should retry by itself, or `null` for never. */
export function autoRetryPlan(
  failure: AiFailure,
  options: { now: number; deviceOnline: boolean },
): AutoRetryPlan | null {
  if (failure.code || failure.services.length === 0) return null;
  const dueTimes = failure.services.flatMap((service) => (service.retryAt === null ? [] : [service.retryAt]));
  // Only a failure that just happened; a kept one has long gone past its due times.
  if (dueTimes.length === 0 || Math.max(...dueTimes) < options.now - STALE_MS) return null;
  if (!options.deviceOnline && failure.services.every((service) => service.kind === "network")) {
    return { type: "online" };
  }
  const passing = failure.services.filter(
    (service) => PASSING_KINDS.has(service.kind) && service.retryAt !== null,
  );
  if (passing.length === 0) return null;
  const earliest = Math.min(...passing.map((service) => service.retryAt as number));
  const at = Math.max(earliest, options.now + MIN_WAIT_MS);
  if (at - options.now > MAX_WAIT_MS) return null;
  return { type: "at", at, profileIds: passing.map((service) => service.profileId) };
}

/** Times each failure retried by itself, newest last. Shared by every surface. */
const autoRetries = new Map<string, number[]>();

function recentRetries(signature: string, now: number): number[] {
  const recent = (autoRetries.get(signature) ?? []).filter((at) => now - at < AUTO_RETRY_WINDOW_MS);
  if (recent.length > 0) autoRetries.set(signature, recent);
  else autoRetries.delete(signature);
  return recent;
}

/**
 * Whether this failure may still retry by itself. Three times in ten minutes,
 * then it waits for the reader: a service that stays busy that long is not
 * going to be fixed by asking more often.
 */
export function mayAutoRetry(signature: string, now: number): boolean {
  return recentRetries(signature, now).length < MAX_AUTO_RETRIES;
}

/** Count one retry this failure made by itself. */
export function noteAutoRetry(signature: string, now: number): void {
  autoRetries.set(signature, [...recentRetries(signature, now), now]);
}

/** Tests only: forget every count. */
export function resetAutoRetries(): void {
  autoRetries.clear();
}
