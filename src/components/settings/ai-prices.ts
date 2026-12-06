/**
 * What the models Lantern recognises cost, and rough sums built on that.
 *
 * The one place prices live (12-05 audit, second batch §3.3). Every row names
 * where the number came from and when it was last checked; the interface only
 * ever says 「约 X 元（按官方价粗估）」, never the table itself. A model this
 * table does not recognise shows no money at all — a relay may charge more or
 * less than the maker, and a guess dressed as a price is worse than none.
 *
 * Units: US dollars per million tokens, as the makers publish them.
 */

export interface ModelPrice {
  /** Fresh input. */
  input: number;
  /** Input the provider served from its prompt cache. */
  cachedInput: number;
  output: number;
}

export interface KnownModel {
  /** Lower-case model id as the maker spells it. */
  id: string;
  /** How a reader would name it. */
  name: string;
  price: ModelPrice;
  /**
   * DeepSeek halves every price outside 9–12 and 14–18 Beijing time on
   * weekdays. `price` is the peak (the dearer) one; estimates stay on the safe
   * side by using it.
   */
  offPeakFactor?: number;
  source: string;
  checked: string;
}

export const KNOWN_MODELS: readonly KnownModel[] = [
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    price: { input: 0.1, cachedInput: 0.01, output: 0.5 },
    source: "https://developers.openai.com/api/docs/models/gpt-6-luna",
    checked: "2026-12-05",
  },
  {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    price: { input: 1, cachedInput: 0.05, output: 5 },
    source: "https://developers.openai.com/api/docs/models/gpt-6.1-terra",
    checked: "2026-12-05",
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    price: { input: 2, cachedInput: 0.1, output: 10 },
    source: "https://developers.openai.com/api/docs/pricing",
    checked: "2026-12-05",
  },
  {
    id: "deepseek-flash",
    name: "DeepSeek Flash",
    price: { input: 0.3, cachedInput: 0.006, output: 1.2 },
    offPeakFactor: 0.5,
    source: "https://api-docs.deepseek.com/quick_start/pricing",
    checked: "2026-12-05",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    price: { input: 1.32, cachedInput: 0.044, output: 3.96 },
    offPeakFactor: 0.5,
    source: "https://api-docs.deepseek.com/quick_start/pricing",
    checked: "2026-12-05",
  },
];

/** Yuan per US dollar for the rough sums; the interface says 「粗估」 beside every one. */
export const CNY_PER_USD = 7.2;

/**
 * The model a configured id names, if Lantern knows it. A relay often prefixes
 * the maker (`openai/gpt-6-luna`) or appends a snapshot date
 * (`gpt-6-luna-2026-10-01`); both still name the same model and price.
 */
export function knownModel(modelId: string): KnownModel | undefined {
  const bare = modelId.trim().toLowerCase().split("/").pop() ?? "";
  return KNOWN_MODELS.find((model) => bare === model.id || bare.startsWith(`${model.id}-`));
}

/** How a model is named on screen: the maker's name when known, else the id as configured. */
export function modelDisplayName(modelId: string): string {
  return knownModel(modelId)?.name ?? modelId.trim();
}

/** Tokens one unit of work takes, for the rough sums. */
export interface TokenUse {
  /** Every input token, cached or not. */
  input: number;
  /** The part of `input` a provider's prompt cache serves, at its cached price. */
  cachedInput?: number;
  output: number;
}

/**
 * One turn of a discussion: the system prompt, the passage, what the book
 * search found and the history going in; a few paragraphs coming out.
 */
export const DISCUSSION_TURN: TokenUse = { input: 6000, output: 600 };
/** One lookup card or explanation. */
export const LOOKUP: TokenUse = { input: 1500, output: 400 };
/**
 * Every automatic job over one novel, all switched on: the sum of
 * `BOOK_JOB_USE` in `auto-analysis-cost.ts`, measured on *Pride and Prejudice*
 * against the fake AI server (12-06, H3; Luna about 2.2 元 a book). A test
 * keeps the two equal.
 */
export const BOOK_BACKGROUND: TokenUse = { input: 2_916_742, cachedInput: 1_916_032, output: 374_460 };

/** US dollars for `use` on `model`, at the peak price; cached input at the cached price. */
export function costUsd(model: KnownModel, use: TokenUse): number {
  const cached = Math.min(use.cachedInput ?? 0, use.input);
  return (
    (use.input - cached) * model.price.input
    + cached * model.price.cachedInput
    + use.output * model.price.output
  ) / 1_000_000;
}

/** Yuan for `times` × `use`, or `null` when the model is not one Lantern knows. */
export function estimateYuan(modelId: string, use: TokenUse, times: number): number | null {
  const model = knownModel(modelId);
  if (!model) return null;
  return costUsd(model, use) * times * CNY_PER_USD;
}

/**
 * A rough sum as a reader would say it: one significant figure under 1 元,
 * whole yuan from 10 up. Never 0 — a known model is never free, and 「约 0 元」
 * reads as a promise.
 */
export function formatYuan(yuan: number): string {
  if (yuan >= 10) return String(Math.round(yuan));
  if (yuan >= 1) return String(Math.round(yuan * 10) / 10);
  const digits = Math.max(1, -Math.floor(Math.log10(yuan)));
  return yuan.toFixed(digits).replace(/0+$/, "");
}

/**
 * Models worth offering for a service when it will not list its own (12-06,
 * second batch H2): DeepSeek's two, and for a relay the three OpenAI models a
 * relay almost always carries. Cheapest first.
 */
export function commonModelsFor(provider: string): string[] {
  if (provider === "deepseek") return ["deepseek-flash", "deepseek-v4-pro"];
  if (provider === "custom" || provider === "openai") return ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"];
  return [];
}

/**
 * The cheapest of `modelIds` for `use`, by list price. A model Lantern cannot
 * price never wins over one it can; among only unknown models, the first.
 */
export function cheapestModel(modelIds: readonly string[], use: TokenUse): string | undefined {
  let best: string | undefined;
  let bestYuan = Infinity;
  for (const id of modelIds) {
    const yuan = estimateYuan(id, use, 1) ?? Infinity;
    if (best === undefined || yuan < bestYuan) {
      best = id;
      bestYuan = yuan;
    }
  }
  return best;
}
