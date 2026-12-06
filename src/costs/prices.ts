// Prices the platform pays, in USD. Claude prices are per million tokens and exact;
// Twilio prices are estimates until the nightly sync brings in the real bill.
import type Anthropic from '@anthropic-ai/sdk';

export interface ModelPrice { input: number; output: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number }

export const MODEL_PRICES: Record<string, ModelPrice> = {
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
  'claude-fable-5-2': { input: 8, output: 40, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01 },
};
/** Unknown models are priced like the most expensive common one, so costs are never understated. */
const UNKNOWN: ModelPrice = MODEL_PRICES['claude-fable-5-2']!;

export function priceOf(model: string): ModelPrice {
  if (MODEL_PRICES[model]) return MODEL_PRICES[model]!;
  // Dated ids (claude-sonnet-5-5-20261001) and provider prefixes price like their base model.
  const base = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length).find((k) => model.includes(k));
  return base ? MODEL_PRICES[base]! : UNKNOWN;
}

export interface ClaudeCost { model: string; inputTokens: number; outputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; usd: number }

interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

function costOf(u: UsageLike, model: string): ClaudeCost {
  const p = priceOf(model);
  const write = u.cache_creation_input_tokens ?? 0;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : write;
  const read = u.cache_read_input_tokens ?? 0;
  const usd = (u.input_tokens * p.input + u.output_tokens * p.output + w5m * p.cacheWrite5m + w1h * p.cacheWrite1h + read * p.cacheRead) / 1_000_000;
  return { model, inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheWriteTokens: write, cacheReadTokens: read, usd };
}

/**
 * What one response cost. When usage.iterations is present it lists every billed attempt
 * (with a server-side fallback: the declined one and the one that answered), each at its own model's price.
 */
export function claudeCost(response: Pick<Anthropic.Beta.BetaMessage, 'model' | 'usage'>, requestedModel: string): ClaudeCost {
  // Every attempt is billed (compaction and advisor passes too), at the model that ran it.
  const its = (response.usage.iterations ?? []) as (UsageLike & { model?: string | null })[];
  if (!its.length) return costOf(response.usage, response.model || requestedModel);
  const parts = its.map((i) => costOf(i, i.model || requestedModel));
  return {
    model: response.model || requestedModel,
    inputTokens: parts.reduce((s, x) => s + x.inputTokens, 0),
    outputTokens: parts.reduce((s, x) => s + x.outputTokens, 0),
    cacheWriteTokens: parts.reduce((s, x) => s + x.cacheWriteTokens, 0),
    cacheReadTokens: parts.reduce((s, x) => s + x.cacheReadTokens, 0),
    usd: parts.reduce((s, x) => s + x.usd, 0),
  };
}

/** Twilio estimates (Canada/US, including carrier fees), replaced by the real bill once synced. */
export const SMS_PRICES = {
  outPerSegment: 0.0125,
  inPerSegment: 0.0083,
  numberPerMonth: 1.15,
};

/** Segments a text is split into: 160 plain characters (153 when split), 70 with emoji or accents (67 when split). */
export function smsSegments(body: string): number {
  const len = [...body].length;
  if (!len) return 1;
  const unicode = /[^\x00-\x7f]/.test(body);
  const [single, multi] = unicode ? [70, 67] : [160, 153];
  return len <= single ? 1 : Math.ceil(len / multi);
}

/** The same rule in SQL, for a column holding the body. Kept in step with smsSegments. */
export const SMS_SEGMENTS_SQL = (col: string) =>
  `(CASE WHEN ${col} ~ '[^\\x01-\\x7f]' THEN (CASE WHEN char_length(${col}) <= 70 THEN 1 ELSE ceil(char_length(${col}) / 67.0) END)
         ELSE (CASE WHEN char_length(${col}) <= 160 THEN 1 ELSE ceil(char_length(${col}) / 153.0) END) END)`;

/** Fee that gives `margin` on `monthlyCost`. */
export const suggestedFee = (monthlyCost: number, margin: number) => (margin >= 1 ? Infinity : monthlyCost / (1 - margin));
/** Gross margin of a fee over a cost, or null without a fee. */
export const marginOf = (fee: number | null, cost: number) => (fee && fee > 0 ? (fee - cost) / fee : null);
