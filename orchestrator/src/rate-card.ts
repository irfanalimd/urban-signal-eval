/** Illustrative integer microdollars per million tokens. Never consult live pricing. */
import { check } from "./budget.js";

export interface ModelRates {
  readonly inputMicroPerM: number;
  readonly cacheReadMicroPerM: number;
  readonly cacheWriteMicroPerM: number;
  readonly outputMicroPerM: number;
  readonly reasoningMicroPerM: number;
}

export interface RateCard {
  readonly date: string;
  readonly models: Readonly<Record<string, ModelRates>>;
}

export interface TokenUsage {
  inputTok: number;
  cacheReadTok: number;
  cacheWriteTok: number;
  outputTok: number;
  reasoningTok: number;
}

export const DEFAULT_RATE_CARD: RateCard = Object.freeze({
  date: "2026-12-28",
  models: Object.freeze({
    // OpenAI frontier & budget snapshot rates (microdollars per 1M tokens)
    "gpt-5.4": { inputMicroPerM: 2_500_000, cacheReadMicroPerM: 250_000, cacheWriteMicroPerM: 2_500_000, outputMicroPerM: 15_000_000, reasoningMicroPerM: 15_000_000 },
    "gpt-5.4-mini": { inputMicroPerM: 750_000, cacheReadMicroPerM: 75_000, cacheWriteMicroPerM: 750_000, outputMicroPerM: 4_500_000, reasoningMicroPerM: 4_500_000 },
    "o4-mini": { inputMicroPerM: 1_100_000, cacheReadMicroPerM: 275_000, cacheWriteMicroPerM: 1_100_000, outputMicroPerM: 4_400_000, reasoningMicroPerM: 4_400_000 },
    // Anthropic frontier & budget snapshot rates (microdollars per 1M tokens)
    "claude-opus-4-6": { inputMicroPerM: 15_000_000, cacheReadMicroPerM: 1_500_000, cacheWriteMicroPerM: 18_750_000, outputMicroPerM: 75_000_000, reasoningMicroPerM: 75_000_000 },
    "claude-sonnet-4-6": { inputMicroPerM: 3_000_000, cacheReadMicroPerM: 300_000, cacheWriteMicroPerM: 3_750_000, outputMicroPerM: 15_000_000, reasoningMicroPerM: 15_000_000 },
    "claude-haiku-4-5": { inputMicroPerM: 800_000, cacheReadMicroPerM: 80_000, cacheWriteMicroPerM: 1_000_000, outputMicroPerM: 4_000_000, reasoningMicroPerM: 4_000_000 },
    // Google Gemini snapshot rates (microdollars per 1M tokens)
    "gemini-2.5-pro": { inputMicroPerM: 1_250_000, cacheReadMicroPerM: 312_500, cacheWriteMicroPerM: 1_250_000, outputMicroPerM: 10_000_000, reasoningMicroPerM: 10_000_000 },
    "gemini-2.5-flash": { inputMicroPerM: 150_000, cacheReadMicroPerM: 37_500, cacheWriteMicroPerM: 150_000, outputMicroPerM: 600_000, reasoningMicroPerM: 3_500_000 },
  }),
});

function nonNegInt(n: number): bigint {
  check(Number.isSafeInteger(n) && n >= 0, "invalid token count");
  return BigInt(n);
}

export function lookupRates(rateCard: RateCard, model: string): ModelRates {
  const rates = Object.hasOwn(rateCard.models, model) ? rateCard.models[model] : undefined;
  check(rates !== undefined, `unpriced model: ${model}`);
  return rates;
}

/** Round UP to the nearest integer microdollar so billing never truncates downward. */
export function priceUsageUsd(rateCard: RateCard, model: string, usage: TokenUsage): { microUsd: number; usd: number } {
  const r = lookupRates(rateCard, model);
  const numerator =
    nonNegInt(usage.inputTok) * BigInt(r.inputMicroPerM) +
    nonNegInt(usage.cacheReadTok) * BigInt(r.cacheReadMicroPerM) +
    nonNegInt(usage.cacheWriteTok) * BigInt(r.cacheWriteMicroPerM) +
    nonNegInt(usage.outputTok) * BigInt(r.outputMicroPerM) +
    nonNegInt(usage.reasoningTok) * BigInt(r.reasoningMicroPerM);
  const denom = 1_000_000n;
  const microBig = (numerator + denom - 1n) / denom;
  const microUsd = Number(microBig);
  check(Number.isSafeInteger(microUsd), "cost overflow");
  return { microUsd, usd: microUsd / 1e6 };
}

/** Text-only estimate. Stateful contexts and remote inputs need provider-specific
 * bounds. A provider exceeding this estimate invalidates the trial. */
export function estimateCeilingUsd(
  rateCard: RateCard,
  model: string,
  promptBytes: number,
  maxOutputTokens: number,
): number {
  const r = lookupRates(rateCard, model);
  check(Number.isSafeInteger(promptBytes) && promptBytes >= 0, "invalid prompt size");
  check(Number.isSafeInteger(maxOutputTokens) && maxOutputTokens >= 0, "invalid max output tokens");
  const worstInputTok = Math.max(promptBytes + 1024, 4096);
  const inputRate = Math.max(r.inputMicroPerM, r.cacheReadMicroPerM, r.cacheWriteMicroPerM);
  const outRate = Math.max(r.outputMicroPerM, r.reasoningMicroPerM);
  const numerator = nonNegInt(worstInputTok) * nonNegInt(inputRate) + nonNegInt(maxOutputTokens) * nonNegInt(outRate);
  const denom = 1_000_000n;
  const microBig = Math.max(1, Number((numerator + denom - 1n) / denom));
  check(Number.isSafeInteger(microBig), "ceiling overflow");
  return microBig / 1e6;
}
