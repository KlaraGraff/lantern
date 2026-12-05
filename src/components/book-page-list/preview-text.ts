/**
 * An answer as a few lines of plain prose, for the discussion list.
 *
 * The list clamps an answer to three lines. Rendered as markdown, a heading or
 * a bullet list breaks it into blocks the clamp cannot count across, and the
 * row grows to whatever the first block happens to be; as plain text it is one
 * paragraph the clamp cuts cleanly. What is lost is formatting nobody reads in
 * a three-line glimpse; the full answer is one tap away.
 */
export function previewText(markdown: string): string {
  return markdown
    // Fenced code: keep what is inside, drop the fences.
    .replace(/```[^\n]*\n?/g, "")
    // Citation and example markers the reader view turns into chips.
    .replace(/\s?\[(?:S|Q)\d+\]/g, "")
    // Images, then links: keep the words.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Line-leading syntax: headings, quotes, bullets, numbers, rules.
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, "")
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, "")
    // Emphasis and inline code.
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
