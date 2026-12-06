/**
 * Which model keeps missing the card's format.
 *
 * A cheap model asked for a card with many rules sometimes writes it whole and
 * sometimes loses part of it. One lost card is bad luck. Three of the last ten
 * from the same model is a pattern, worth one sentence on the card that just
 * came out short — this model often misses the format, a stronger one holds up
 * better — and then nothing about that model for a few days, whatever happens.
 *
 * Kept on this device only. How a model has behaved for this reader is not a
 * setting, and it does not sync.
 */

/** How many of a model's answers are remembered. */
export const FORMAT_MISS_WINDOW = 10;
/** Lost cards among those that make a pattern. */
export const FORMAT_MISS_THRESHOLD = 3;
/** How long a model is left alone after the reader was told about it. */
export const FORMAT_MISS_QUIET_MS = 3 * 24 * 60 * 60 * 1000;
export const FORMAT_MISSES_STORAGE_KEY = "lantern-card-format-misses";

/** The model that wrote an answer: the provenance a card comes back with. */
export interface AnsweringModel {
  profileId: string;
  model: string;
}

interface ModelRecord {
  /** The model this profile ran while these were counted; a new one starts over. */
  model: string;
  /** Oldest first, at most `FORMAT_MISS_WINDOW`; 1 is a card that lost something. */
  recent: (0 | 1)[];
  /** When the reader was last told about this model, in epoch milliseconds. */
  toldAt: number | null;
}

/** Keyed by AI profile id. */
export type FormatMissRecords = Record<string, ModelRecord>;

/**
 * Count one answer, and say whether the card it produced should carry the
 * hint. Only a card that lost something can: a whole card is no place to call
 * its model unreliable.
 */
export function countCardAnswer(
  records: FormatMissRecords,
  by: AnsweringModel,
  lost: boolean,
  now: number,
): { records: FormatMissRecords; tell: boolean } {
  const previous = records[by.profileId];
  const kept = previous && previous.model === by.model
    ? previous
    : { model: by.model, recent: [], toldAt: null };
  const recent = [...kept.recent, lost ? 1 : 0].slice(-FORMAT_MISS_WINDOW) as (0 | 1)[];
  const misses = recent.filter((entry) => entry === 1).length;
  const resting = kept.toldAt !== null && now - kept.toldAt < FORMAT_MISS_QUIET_MS;
  const tell = lost && misses >= FORMAT_MISS_THRESHOLD && !resting;
  return {
    records: {
      ...records,
      [by.profileId]: { model: by.model, recent, toldAt: tell ? now : kept.toldAt },
    },
    tell,
  };
}

const ANSWERED_BY = " answered_by=";

/**
 * The model named by a card the backend could not read at all
 * (`naming_the_model` in `learning_card.rs`): the one failure that comes back
 * without the answer's provenance.
 */
export function answeringModelOf(message: string): AnsweringModel | null {
  const at = message.indexOf(ANSWERED_BY);
  if (at < 0) return null;
  try {
    const value: unknown = JSON.parse(message.slice(at + ANSWERED_BY.length));
    if (!value || typeof value !== "object") return null;
    const { profileId, model } = value as Record<string, unknown>;
    if (typeof profileId !== "string" || !profileId || typeof model !== "string") return null;
    return { profileId, model };
  } catch {
    return null;
  }
}

function isModelRecord(value: unknown): value is ModelRecord {
  if (!value || typeof value !== "object") return false;
  const { model, recent, toldAt } = value as Record<string, unknown>;
  return typeof model === "string"
    && Array.isArray(recent)
    && recent.every((entry) => entry === 0 || entry === 1)
    && (toldAt === null || typeof toldAt === "number");
}

/** What this device remembers. Anything unreadable is forgotten, not fatal. */
export function readFormatMisses(raw: string | null): FormatMissRecords {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const records: FormatMissRecords = {};
    for (const [profileId, record] of Object.entries(parsed)) {
      if (isModelRecord(record)) {
        records[profileId] = { ...record, recent: record.recent.slice(-FORMAT_MISS_WINDOW) };
      }
    }
    return records;
  } catch {
    return {};
  }
}

function deviceStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Count one answer on this device and say whether its card should carry the
 * hint. A storage that cannot be read or written only costs the hint.
 */
export function noteCardAnswer(
  by: AnsweringModel,
  lost: boolean,
  now = Date.now(),
  storage: Pick<Storage, "getItem" | "setItem"> | null = deviceStorage(),
): boolean {
  let raw: string | null;
  try {
    raw = storage?.getItem(FORMAT_MISSES_STORAGE_KEY) ?? null;
  } catch {
    raw = null;
  }
  const { records, tell } = countCardAnswer(readFormatMisses(raw), by, lost, now);
  try {
    storage?.setItem(FORMAT_MISSES_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Full or private storage: this answer goes uncounted.
  }
  return tell;
}

/** The fields of an AI profile the hint reads. */
export interface RouteProfile {
  id: string;
  model: string;
  enabled: boolean;
  priority: number;
}

/**
 * The model discussions go to: the one chosen for them, or else the head of
 * the route, as the backend picks it (`role_profile_id` in `router.rs`). A
 * chosen model that is switched off answers no discussion either, so it is
 * not offered. The hint offers this model for one more try only when it is a
 * different model from the one that just missed — the same model again would
 * most likely miss again.
 */
export function anotherModelToTry<Profile extends RouteProfile>(
  profiles: Profile[],
  discussionProfileId: string | null | undefined,
  missedBy: AnsweringModel,
  usable: (profile: Profile) => boolean = () => true,
): Profile | null {
  const candidates = profiles.filter((profile) => profile.enabled && usable(profile));
  const chosenId = discussionProfileId?.trim();
  const chosen = chosenId
    ? candidates.find((profile) => profile.id === chosenId)
    : [...candidates].sort((a, b) => a.priority - b.priority)[0];
  if (!chosen) return null;
  if (chosen.id === missedBy.profileId) return null;
  if (chosen.model.trim().toLowerCase() === missedBy.model.trim().toLowerCase()) return null;
  return chosen;
}
