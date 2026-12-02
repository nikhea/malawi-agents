import { instantCostGuardMaxCost } from "../lib/malawi-config";
import { redisClient } from "../lib/redis";
import { InstantCostGuard, type ModelPrice } from "./instant-cost-guard";

const FREE: ModelPrice = {
  input: 0,
  output: 0,
  cachedInput: 0,
  cacheWriteInput: 0,
  maxOutputTokens: 8192,
};

/**
 * Prices are USD per 1M tokens and are intentionally explicit: an unknown
 * model fails closed. Verify them against current provider pricing before
 * deploying, and keep `maxOutputTokens` aligned with the effective output cap
 * you want to pay for.
 */
const prices: Record<string, ModelPrice> = {
  // Google Gemini 2.5 Pro (paid). Placeholder rates; verify.
  "google/gemini-2.5-pro": {
    input: 1.25,
    output: 10,
    cachedInput: 0.31,
    maxOutputTokens: 8192,
  },
  // Groq OpenAI GPT-OSS 120B (paid). Placeholder rates; verify.
  "groq/openai/gpt-oss-120b": {
    input: 0.15,
    output: 0.75,
    maxOutputTokens: 8192,
  },
  // OpenRouter free Gemma. Free models are listed explicitly, not via a zero default.
  "openrouter/google/gemma-4-31b-it:free": FREE,
  // Fallback key if the router strips the provider prefix before resolution.
  "google/gemma-4-31b-it:free": FREE,
};

export const instantCostGuard = new InstantCostGuard({
  redis: redisClient,
  maxCost: instantCostGuardMaxCost(),
  windowSeconds: 3600,
  prices,
  // Tool schemas and provider wrappers are not part of `prompt`.
  promptOverheadTokens: 2000,
  // No defaultPrice: unknown models fail closed.
  debug: process.env.INSTANT_COST_GUARD_DEBUG === "1",
});
