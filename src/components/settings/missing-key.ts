/**
 * "The model is here, its key is not" — which state this device is in, and
 * how long it has been there.
 *
 * Since `credential_sync.rs`, an AI service and its keys travel together
 * (iCloud Keychain on Apple devices), so a service that arrives without its
 * key is no longer the normal case. It still happens: on a device or build
 * where that sync is off or unavailable, or a key entered before sync was
 * switched on and not yet uploaded. The copy says what is true in every one
 * of those cases — the key is not on this device — and sends the reader to
 * type it in again, here.
 *
 * The state machine below — `waiting` / `inferred` / `alone`, the grace
 * window, reading `sync_status` for a named peer — predates that correction.
 * It used to carry an inference ("the other channel delivered and this one
 * didn't, so your iCloud Keychain switch is probably off") that a real
 * synced-credential channel would have made true. That inference is gone
 * from the rendered copy because it is false for every reader today; see
 * MissingKeyNotice.tsx for exactly what each state still shows. The
 * machinery itself stays: the day a synced-credential channel ships, these
 * are the same three states and the same clock that reasoning will need
 * again, and rebuilding it from scratch would just reproduce this file.
 */

import { isLocalModelServerProvider } from "./aiPresets.ts";

/** As much of `sync_status`'s peer as this decision reads. */
export interface MissingKeyPeer {
  name: string;
  last_seen: number;
}

export type MissingKeyState =
  /** Nothing to say: there is a key, or this profile does not use keys. */
  | { kind: "none" }
  /** Under the grace window since this device first noticed the key
   *  missing. Renders the same base copy as `alone` (MissingKeyNotice.tsx
   *  adds nothing extra for either) — the distinction is kept only so the
   *  window has something to gate once inference-bearing copy comes back. */
  | { kind: "waiting" }
  /** A named peer proves the document-sync channel is delivering from that
   *  device. Contributes one factual aside naming it; draws no conclusion
   *  about the key, which never rode that channel or any other. */
  | { kind: "inferred"; peer: string }
  /** No named peer to point to — no document-sync pairing, no peers seen
   *  yet, or a peer with no name to print. Renders the same base copy as
   *  `waiting`. */
  | { kind: "alone" };

/**
 * How long the pane withholds the `inferred` peer-provenance aside.
 *
 * Kept at the value D-018 originally chose to avoid a premature accusation —
 * a sentence this pane no longer states at all. Preserved so a future
 * synced-credential feature inherits the same window instead of re-deriving
 * it; today all it delays is a harmless factual mention, not a conclusion.
 */
export const KEYCHAIN_GRACE_MS = 60_000;

export interface MissingKeyInput {
  /** This profile authenticates with API keys and has none on this device. */
  missing: boolean;
  /**
   * This platform is on the iCloud document-sync pair — the one place a
   * peer's name is ever available to mention. Windows never joins that sync
   * and has no peer to name either, so it always resolves to `alone`.
   */
  pairedSync: boolean;
  peers: MissingKeyPeer[];
  /** When this device first saw the key to be missing, epoch ms. */
  observedSince: number;
  now: number;
}

/**
 * The most recently seen peer that has a name to print. An unnamed peer is
 * still evidence the document channel works, but "a device you own" reads as
 * evasion where the whole point is to name what was observed — so it falls back
 * to the plain wording rather than half-naming anything.
 */
function namedPeer(peers: MissingKeyPeer[]): string | null {
  const named = peers.filter((peer) => peer.name.trim().length > 0);
  if (named.length === 0) return null;
  return named.reduce((best, peer) => (peer.last_seen > best.last_seen ? peer : best)).name.trim();
}

export function missingKeyState(input: MissingKeyInput): MissingKeyState {
  if (!input.missing) return { kind: "none" };
  const peer = input.pairedSync ? namedPeer(input.peers) : null;
  if (!peer) return { kind: "alone" };
  if (input.now - input.observedSince < KEYCHAIN_GRACE_MS) return { kind: "waiting" };
  return { kind: "inferred", peer };
}

/**
 * Whether a profile is in the state this pane is about at all: it has keys,
 * and none of them is on this device — the service came from somewhere its
 * keys did not (a restored library, another device's copy). A service that
 * has no key anywhere yet is not missing one: the built-in service of a new
 * install, or one just added, gets the ordinary key field on its card. A
 * model that authenticates with an account, or with nothing, is never
 * missing a key either.
 */
export function wantsMissingKeyNotice(
  profile: { auth_mode: string; provider: string },
  credentials: { on_this_device?: boolean }[],
): boolean {
  if (profile.auth_mode !== "api_key") return false;
  if (isLocalModelServerProvider(profile.provider)) return false;
  return credentials.length > 0 && credentials.every((credential) => credential.on_this_device === false);
}
