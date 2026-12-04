/**
 * Loading one reading aid (pregloss, sentence translations, weave) for one
 * part of a book, the same way for every aid and both readers:
 *
 *   1. read what the backend already has cached (instant, never a model) and
 *      show it;
 *   2. ask the backend to fill what is missing — the `*_section` commands
 *      return the final list, so nothing is read a second time;
 *   3. prepare the next part in the background, so turning into it does not
 *      wait.
 *
 * A result whose content equals what is already held changes nothing: the
 * held array is kept, so the readers' "did the inputs change" checks (by
 * identity in the EPUB reader) see no change and do not rebuild the chapter's
 * gloss layers. Every failure is silent — the page reads without the aid, as
 * it did before.
 *
 * Calls per part: one cache read, one fill, one prefetch fill
 * (scripts/perf/budgets.mjs holds each aid to that).
 */

export interface SectionAidLoad<T> {
  /** The cached list, without generating anything. */
  read: () => Promise<T[]>;
  /** Fill what is missing, then return the final list. */
  fill: () => Promise<T[]>;
  /** Start filling the next part; its result is not shown here. */
  prefetch?: () => Promise<unknown>;
  /** Take a list for this part (it may equal what is already shown). */
  store: (items: T[]) => void;
  /** False once the request is stale (book switched, aid turned off, feedback). */
  live: () => boolean;
}

/** Runs one part's load: cache, fill, prefetch. Never throws. */
export async function loadSectionAid<T>(load: SectionAidLoad<T>): Promise<void> {
  const cached = await load.read().catch(() => [] as T[]);
  if (!load.live()) return;
  load.store(cached);
  let filled: T[];
  try {
    filled = await load.fill();
  } catch {
    return;
  }
  if (!load.live()) return;
  load.store(filled);
  if (load.prefetch) void load.prefetch().catch(() => {});
}

/** What a list of aid items is compared by: its content, not its identity. */
export function aidSignature(items: readonly unknown[]): string {
  return JSON.stringify(items);
}

/**
 * One aid's lists for an EPUB book, per section (spine index), and which
 * sections were already asked for. A section is asked for once per open book
 * until `reset`.
 */
export class SectionAidCache<T> {
  private items = new Map<number, T[]>();
  private signatures = new Map<number, string>();
  private requested = new Set<number>();
  private generation = 0;

  /** The section's list as last stored; the same array until its content changes. */
  get(index: number): T[] | undefined {
    return this.items.get(index);
  }

  /**
   * Forget what was asked; requests in flight stop counting. With
   * `keepDrawn`, the lists stay on the page until fresh ones arrive (no flash
   * back to the plain text while the new selection loads).
   */
  reset(options?: { keepDrawn?: boolean }) {
    this.generation += 1;
    this.requested = new Set();
    if (!options?.keepDrawn) {
      this.items = new Map();
      this.signatures = new Map();
    }
  }

  /**
   * Store a section's list. Returns whether its content changed; an equal
   * list leaves the held array in place. An empty list for a section that has
   * none yet is no change either.
   */
  put(index: number, items: T[]): boolean {
    const signature = aidSignature(items);
    if ((this.signatures.get(index) ?? aidSignature([])) === signature) return false;
    this.signatures.set(index, signature);
    this.items.set(index, items);
    return true;
  }

  /**
   * Load a section once (see `loadSectionAid`), then prepare the next one
   * unless it was asked for already. `changed` runs after each store that
   * changed the section's content, and only then.
   */
  request(index: number, commands: {
    read: (index: number) => Promise<T[]>;
    fill: (index: number) => Promise<T[]>;
  }, changed: () => void) {
    if (this.requested.has(index)) return;
    this.requested.add(index);
    const generation = this.generation;
    void loadSectionAid<T>({
      read: () => commands.read(index),
      fill: () => commands.fill(index),
      prefetch: () => (this.requested.has(index + 1) ? Promise.resolve() : commands.fill(index + 1)),
      store: (items) => {
        if (this.put(index, items)) changed();
      },
      live: () => generation === this.generation,
    });
  }
}
