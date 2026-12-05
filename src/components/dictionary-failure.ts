/**
 * Why a lookup came back empty, when the reason changes what the card says.
 *
 * - `offline`: Youdao never replied and the device has no network.
 * - `unreachable`: Youdao never replied, but the device does have a network —
 *   the connection may still be down past the router, or something on the way
 *   blocks Youdao, so the card names Youdao and claims nothing about the network.
 * - `service`: Youdao replied with an error, so the connection works.
 */
export type DictionaryFailureReason = "offline" | "unreachable" | "service";

export interface DictionaryFailure {
  reason: DictionaryFailureReason;
  /** Nothing offline could have answered, so the card offers the offline dictionary. */
  offerDownload: boolean;
}

/** Device-local: set once the reader says no to the offline-dictionary offer. */
export const OFFLINE_PROMPT_DISMISSED_KEY = "offline_dictionary_prompt_dismissed";
/** The ECDICT download, as the offer quotes it. */
export const OFFLINE_DICTIONARY_DOWNLOAD_MB = 63;

/**
 * `deviceOnline` is `navigator.onLine` at the moment the lookup failed. Only
 * `false` is trusted: the webview reports a network whenever an interface is
 * up, which says nothing about whether Youdao can be reached.
 */
export function dictionaryFailureOf(error: unknown, deviceOnline: boolean): DictionaryFailure | null {
  const code = String(error);
  const offerDownload = code.includes("OFFLINE_MISSING");
  if (code.includes("DICTIONARY_SERVICE_ERROR")) return { reason: "service", offerDownload };
  if (code.includes("DICTIONARY_UNAVAILABLE") || code.includes("DICTIONARY_OFFLINE_MISSING")) {
    return { reason: deviceOnline ? "unreachable" : "offline", offerDownload };
  }
  return null;
}
