import type {
  LearningCardResult,
  LearningContentItem,
  LearningExample,
  LearningModuleContent,
  LearningModuleId,
} from "./types";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const textList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    const parsed = text(entry);
    return parsed ? [parsed] : [];
  });

function parseExample(value: unknown): LearningExample | null {
  const source = text(isObject(value) ? value.source : value);
  if (!source) return null;
  return { source, target: isObject(value) ? text(value.target) : undefined };
}

function parseItem(value: unknown): LearningContentItem | null {
  if (typeof value === "string") return text(value) ? { title: text(value)! } : null;
  if (!isObject(value)) return null;
  const title = text(value.title);
  const prose = text(value.text);
  if (!title && !prose) return null;
  // A row with only prose is that prose, once — not a title and the same
  // words again under it.
  return {
    title: title ?? prose!,
    text: title ? prose : undefined,
    meta: textList(value.meta),
    examples: Array.isArray(value.examples)
      ? value.examples.flatMap((entry) => {
        const example = parseExample(entry);
        return example ? [example] : [];
      })
      : [],
  };
}

/**
 * One module's JSON with the slips models make most mended: a quote inside a
 * string left unescaped, a comma left before a closing bracket, a raw line
 * break inside a string. The same mending as `mended_json` in
 * learning_card.rs, character for character, so the finished card keeps what
 * this showed.
 */
export function mendJson(written: string): string {
  const nextAfter = (index: number): string | undefined => {
    for (let at = index + 1; at < written.length; at += 1) {
      if (!/\s/.test(written[at])) return written[at];
    }
    return undefined;
  };
  let mended = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < written.length; index += 1) {
    const char = written[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        mended += char;
      } else if (char === "\\") {
        escaped = true;
        mended += char;
      } else if (char === '"') {
        // A quote ends its string only where JSON can go on after one.
        const next = nextAfter(index);
        if (next === undefined || next === "," || next === ":" || next === "}" || next === "]") {
          inString = false;
          mended += char;
        } else {
          mended += '\\"';
        }
      } else if (char === "\n") {
        mended += "\\n";
      } else if (char === "\r") {
        mended += "\\r";
      } else if (char === "\t") {
        mended += "\\t";
      } else {
        mended += char;
      }
    } else if (char === '"') {
      inString = true;
      mended += char;
    } else if (char === ",") {
      const next = nextAfter(index);
      if (next !== "}" && next !== "]") mended += char;
    } else {
      mended += char;
    }
  }
  return mended;
}

function parseModuleJson(written: string): unknown {
  try {
    return JSON.parse(written);
  } catch {
    return JSON.parse(mendJson(written));
  }
}

// The same reading as `module_from_value` in learning_card.rs, field for field:
// the finished card replaces the streamed one, and the two must agree on what
// a module says.
function parseModuleContent(value: unknown): LearningModuleContent | null {
  if (typeof value === "string") return text(value) ? { summary: text(value)! } : null;
  // A list of points is the module's details, and a list of rows its items.
  if (Array.isArray(value)) {
    return {
      details: textList(value),
      items: value.filter(isObject).flatMap((entry) => {
        const item = parseItem(entry);
        return item ? [item] : [];
      }),
    };
  }
  if (!isObject(value)) return null;
  return {
    heading: text(value.heading),
    summary: text(value.summary),
    quote: text(value.quote),
    meta: textList(value.meta),
    details: textList(value.details),
    items: Array.isArray(value.items)
      ? value.items.flatMap((entry) => {
        const item = parseItem(entry);
        return item ? [item] : [];
      })
      : [],
  };
}

/**
 * Extracts readable modules from the streamed card JSON while the answer is
 * still arriving. The backend reads the finished answer by the same rules
 * (`scan_card_modules`), so the card it returns holds every module this showed.
 */
export class LearningCardStreamParser {
  private buffer = "";
  private modulesKeyIndex: number | null = null;
  private seekFrom = 0;
  private cursor = 0;
  private pendingKey: LearningModuleId | null = null;
  private valueStart = -1;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private done = false;

  private readonly allowedIds: ReadonlySet<LearningModuleId>;

  constructor(allowedIds: ReadonlySet<LearningModuleId>) {
    this.allowedIds = allowedIds;
  }

  push(delta: string): Partial<Record<LearningModuleId, LearningModuleContent>> {
    const completed: Partial<Record<LearningModuleId, LearningModuleContent>> = {};
    if (!delta || this.done) return completed;
    this.buffer += delta;

    if (!this.seekModulesObject()) return completed;

    while (this.cursor < this.buffer.length && !this.done) {
      if (this.valueStart >= 0) {
        this.scanValue(completed);
        if (this.valueStart >= 0) break;
        continue;
      }

      this.skipWhitespaceAndCommas();
      if (this.cursor >= this.buffer.length) break;
      if (this.buffer[this.cursor] === "}") {
        this.done = true;
        break;
      }

      const key = this.readString(this.cursor);
      if (!key) break;
      let next = this.skipWhitespaceFrom(key.end);
      if (next >= this.buffer.length) break;
      if (this.buffer[next] !== ":") {
        this.done = true;
        break;
      }
      next = this.skipWhitespaceFrom(next + 1);
      if (next >= this.buffer.length) break;
      this.pendingKey = this.allowedIds.has(key.value as LearningModuleId)
        ? key.value as LearningModuleId
        : null;
      this.valueStart = next;
      this.cursor = next;
      this.depth = 0;
      this.inString = false;
      this.escaped = false;
    }

    return completed;
  }

  private seekModulesObject(): boolean {
    if (this.cursor > 0) return true;
    while (true) {
      if (this.modulesKeyIndex === null) {
        const index = this.buffer.indexOf('"modules"', this.seekFrom);
        if (index < 0) {
          this.seekFrom = Math.max(0, this.buffer.length - '"modules"'.length + 1);
          return false;
        }
        this.modulesKeyIndex = index;
      }

      let next = this.skipWhitespaceFrom(this.modulesKeyIndex + '"modules"'.length);
      if (next >= this.buffer.length) return false;
      if (this.buffer[next] !== ":") {
        this.seekFrom = this.modulesKeyIndex + 1;
        this.modulesKeyIndex = null;
        continue;
      }
      next = this.skipWhitespaceFrom(next + 1);
      if (next >= this.buffer.length) return false;
      if (this.buffer[next] !== "{") {
        this.seekFrom = this.modulesKeyIndex + 1;
        this.modulesKeyIndex = null;
        continue;
      }
      this.cursor = next + 1;
      return true;
    }
  }

  // A string ends at its closing quote and an object or array at its closing
  // bracket, so a value is whole without the comma after it: a model that
  // forgets that comma loses nothing. A bare number or word ends at the first
  // delimiter or space. `scan_card_modules` in learning_card.rs reads the same.
  private scanValue(completed: Partial<Record<LearningModuleId, LearningModuleContent>>) {
    const opening = this.buffer[this.valueStart];
    if (opening !== '"' && opening !== "{" && opening !== "[") {
      while (this.cursor < this.buffer.length) {
        const char = this.buffer[this.cursor];
        if (char === "," || char === "}" || char === "]" || /\s/.test(char)) {
          this.finishValue(this.buffer.slice(this.valueStart, this.cursor), completed);
          return;
        }
        this.cursor += 1;
      }
      return;
    }
    while (this.cursor < this.buffer.length) {
      const char = this.buffer[this.cursor];
      this.cursor += 1;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (char === "\\") this.escaped = true;
        else if (char === '"') {
          this.inString = false;
          if (this.depth === 0) {
            this.finishValue(this.buffer.slice(this.valueStart, this.cursor), completed);
            return;
          }
        }
        continue;
      }
      if (char === '"') this.inString = true;
      else if (char === "{" || char === "[") this.depth += 1;
      else if (char === "}" || char === "]") {
        this.depth -= 1;
        if (this.depth === 0) {
          this.finishValue(this.buffer.slice(this.valueStart, this.cursor), completed);
          return;
        }
      }
    }
  }

  private finishValue(raw: string, completed: Partial<Record<LearningModuleId, LearningModuleContent>>) {
    if (this.pendingKey) {
      try {
        const content = parseModuleContent(parseModuleJson(raw));
        if (content && (
          content.heading || content.summary || content.quote
          || content.meta?.length || content.details?.length || content.items?.length
        )) completed[this.pendingKey] = content;
      } catch {
        // The final backend parse reports damaged content.
      }
    }
    this.pendingKey = null;
    this.valueStart = -1;
  }

  private readString(start: number): { value: string; end: number } | null {
    if (this.buffer[start] !== '"') {
      this.done = true;
      return null;
    }
    let escaped = false;
    for (let index = start + 1; index < this.buffer.length; index += 1) {
      const char = this.buffer[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char !== '"') continue;
      try {
        return {
          value: JSON.parse(this.buffer.slice(start, index + 1)) as string,
          end: index + 1,
        };
      } catch {
        this.done = true;
        return null;
      }
    }
    return null;
  }

  private skipWhitespaceFrom(start: number): number {
    let index = start;
    while (index < this.buffer.length && /\s/.test(this.buffer[index])) {
      index += 1;
    }
    return index;
  }

  private skipWhitespaceAndCommas() {
    while (
      this.cursor < this.buffer.length
      && (this.buffer[this.cursor] === "," || /\s/.test(this.buffer[this.cursor]))
    ) {
      this.cursor += 1;
    }
  }
}

/**
 * The finished card, which never shows less than the stream already showed.
 *
 * Both sides read the answer by the same rules, so the finished modules are
 * the streamed ones plus any the stream had not reached. What the backend has
 * no place for — a module the model wrote although this request did not ask
 * for it — stays where the reader already saw it instead of vanishing.
 */
export function settleCard<T extends LearningCardResult>(
  response: T,
  streamed: Partial<Record<LearningModuleId, LearningModuleContent>>,
): T {
  return { ...response, modules: { ...streamed, ...response.modules } };
}
