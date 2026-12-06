/**
 * What a pasted key or address carries that the service never wants.
 *
 * A key copied from a provider's page, a chat, a PDF or a terminal arrives
 * with whatever came along: a trailing space or line break, a zero-width
 * character from a rich-text page, the `Bearer ` of the header it was copied
 * out of, the quotes of the JSON or shell line it sat in. Every one of those
 * fails later as "this key was not recognised", with nothing on screen to
 * compare. The backend cleans a key the same way before it stores one
 * (`clean_api_key` in `ai/router.rs`), so a key typed anywhere is held to
 * the same rule.
 */

/** Zero-width spaces and joiners, the word joiner, the BOM, the soft hyphen. */
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

/**
 * A key as the service expects it. A key never contains whitespace, so a
 * line break inside one is where it was wrapped when copied, not part of it.
 */
export function cleanApiKey(raw: string): string {
  let value = raw.replace(INVISIBLE, "").trim();
  const quoted = /^(["'`])([\s\S]*)\1$/.exec(value);
  if (quoted) value = quoted[2].trim();
  value = value.replace(/^authorization\s*:\s*/i, "").replace(/^bearer\s+/i, "");
  return value.replace(/\s+/g, "");
}

/** An address, a name or a model as typed or pasted: no invisible characters, nothing around it. */
export function cleanText(raw: string): string {
  return raw.replace(INVISIBLE, "").trim();
}
