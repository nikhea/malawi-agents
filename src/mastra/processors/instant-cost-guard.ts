import type {
  ProcessAPIErrorArgs,
  ProcessLLMRequestArgs,
  ProcessOutputStepArgs,
  Processor,
} from "@mastra/core/processors";
import {
  MASTRA_RESOURCE_ID_KEY,
  type RequestContext,
} from "@mastra/core/request-context";
import type { Redis } from "ioredis";

const NANO = 1e9; // counters are integer nano-USD
const STATE_KEY = "__instantCostGuard";

/** USD per 1M tokens. VERIFY against current provider pricing. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Price for cached input tokens. Defaults to `input`. */
  cachedInput?: number;
  /**
   * Price for cache-write input tokens (Anthropic-style prompt caching).
   * Defaults to `input`.
   */
  cacheWriteInput?: number;
  /** Hard ceiling used for the preflight output estimate. */
  maxOutputTokens: number;
}

export interface InstantCostGuardOptions {
  redis: Redis;
  /** Max USD per window per scope. Can vary per request (tier etc). */
  maxCost: number | ((requestContext?: RequestContext) => number);
  /**
   * RequestContext key that scopes the budget. Defaults to
   * `MASTRA_RESOURCE_ID_KEY` (`"mastra__resourceId"`), which the Malawi auth
   * middleware and Mastra's memory layer both populate.
   */
  scopeKey?: string;
  /** Fixed window length in seconds. Default 3600. */
  windowSeconds?: number;
  /** Explicit price per model id. List free models with zeros. */
  prices: Record<string, ModelPrice>;
  /** Used only for models missing from `prices`. Must be nonzero/conservative. Omit to fail closed. */
  defaultPrice?: ModelPrice;
  /** Conservative chars-per-token for the input estimate. Default 2. */
  charsPerToken?: number;
  /**
   * Extra input tokens the prompt string does not account for, such as tool
   * schemas and provider wrappers. Default 0.
   */
  promptOverheadTokens?: number;
  /** Optional exact/conservative tokenizer. Overrides charsPerToken. */
  countTokens?: (prompt: unknown) => number;
  /**
   * Whether `usage.cachedInputTokens` is already included in
   * `usage.inputTokens` (OpenAI/Groq/Gemini style). Default true. Set false for
   * providers that report cached tokens separately (Anthropic style).
   */
  cachedInputIncludedInInput?: boolean;
  /** true if usage.outputTokens already includes reasoning tokens. Default true. VERIFY per provider. */
  reasoningIncludedInOutput?: boolean;
  /** Redis failure policy. Default 'block' (fail closed). */
  onRedisError?: "block" | "allow";
  /** Missing scope id policy. Default 'block'. */
  onMissingScope?: "block" | "allow";
  /** Redis key prefix. Default 'cost'. */
  keyPrefix?: string;
  /** Log resolved model ids and per-step usage. Default false. */
  debug?: boolean;
  log?: (msg: string, meta?: unknown) => void;
}

type StepRecord = {
  key: string;
  modelId: string;
  price: ModelPrice;
  reservedNano: number;
};

type PendingMap = Record<number, StepRecord>;

// KEYS[1]=counter  ARGV[1]=estimate  ARGV[2]=limit  ARGV[3]=ttl(seconds)
// returns {1|0, counterAfterOrCurrent}
const RESERVE_LUA = `
local spent = tonumber(redis.call('GET', KEYS[1]) or '0')
local est = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if est <= 0 then
  return {1, spent}
end
if spent + est > limit then
  return {0, spent}
end
local after = redis.call('INCRBY', KEYS[1], est)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return {1, after}
`;

function pendingOf(state: Record<string, unknown>): PendingMap {
  const bag = (state[STATE_KEY] ??= {}) as { pending?: PendingMap };
  bag.pending ??= {};
  return bag.pending;
}

/**
 * Synchronous accounting with atomic reservation preflight.
 *
 * `processLLMRequest` reserves the worst-case cost of a provider call in
 * Redis with a single Lua script. `processOutputStep` replaces the reservation
 * with the actual usage cost. `processAPIError` releases the reservation when
 * the call fails.
 *
 * This is not a strict hard cap: a streaming call cannot be cut mid-flight, so
 * an underestimate is charged after the fact and blocks the next call.
 */
export class InstantCostGuard implements Processor<"instant-cost-guard"> {
  readonly id = "instant-cost-guard" as const;
  readonly name = "Instant Cost Guard";

  private readonly seenModels = new Set<string>();

  constructor(private readonly o: InstantCostGuardOptions) {}

  private get windowSeconds() {
    return this.o.windowSeconds ?? 3600;
  }

  private get keyPrefix() {
    return this.o.keyPrefix ?? "cost";
  }

  private log(msg: string, meta?: unknown) {
    (this.o.log ?? console.warn)(`[instant-cost-guard] ${msg}`, meta);
  }

  private debug(msg: string, meta?: unknown) {
    if (!this.o.debug && !this.o.log) return;
    (this.o.log ?? console.debug)(`[instant-cost-guard] ${msg}`, meta);
  }

  private resolvePrice(
    model: any,
  ): { modelId: string; price: ModelPrice } | null {
    const candidates = [
      typeof model?.id === "string" ? model.id : undefined,
      model?.provider && model?.modelId
        ? `${model.provider}/${model.modelId}`
        : undefined,
      model?.modelId,
    ].filter(Boolean) as string[];

    for (const id of candidates) {
      const price = this.o.prices[id];
      if (price) return { modelId: id, price };
    }

    if (this.o.defaultPrice) {
      return { modelId: candidates[0] ?? "unknown", price: this.o.defaultPrice };
    }

    return null;
  }

  private priceIsValid(price: ModelPrice): boolean {
    const values = [
      price.input,
      price.output,
      price.cachedInput ?? price.input,
      price.cacheWriteInput ?? price.input,
      price.maxOutputTokens,
    ];
    return values.every(
      (value) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0,
    );
  }

  private usd(
    price: ModelPrice,
    freshIn: number,
    cachedIn: number,
    cacheWrite: number,
    out: number,
  ): number {
    return (
      (freshIn * price.input +
        cachedIn * (price.cachedInput ?? price.input) +
        cacheWrite * (price.cacheWriteInput ?? price.input) +
        out * price.output) /
      1_000_000
    );
  }

  private async incr(key: string, nano: number) {
    if (nano === 0) return;
    const results = await this.o.redis
      .multi()
      .incrby(key, nano)
      .expire(key, this.windowSeconds * 2)
      .exec();
    if (!results) throw new Error("Redis transaction aborted");
    for (const [error] of results) {
      if (error) throw error;
    }
  }

  // 1) PREFLIGHT: atomic reservation
  async processLLMRequest(args: ProcessLLMRequestArgs) {
    const { prompt, model, stepNumber, state, requestContext, abort } = args;

    const scopeKey = this.o.scopeKey ?? MASTRA_RESOURCE_ID_KEY;
    const rawScope = requestContext?.get(scopeKey);
    const scopeId =
      typeof rawScope === "string" || typeof rawScope === "number"
        ? String(rawScope).trim()
        : "";

    if (!scopeId) {
      if ((this.o.onMissingScope ?? "block") === "block") {
        abort(`Cost guard: no "${scopeKey}" in RequestContext`, {
          retry: false,
          metadata: { scopeKey },
        });
      }
      return;
    }

    const resolved = this.resolvePrice(model);
    if (!resolved) {
      abort(
        `Cost guard: no price configured for model ${model?.modelId ?? "unknown"}`,
        {
          retry: false,
          metadata: { modelId: model?.modelId, id: model?.id },
        },
      );
      return;
    }

    const { modelId, price } = resolved;
    if (!this.priceIsValid(price)) {
      abort(`Cost guard: invalid price config for model ${modelId}`, {
        retry: false,
        metadata: { modelId, price },
      });
      return;
    }

    if (!this.seenModels.has(modelId)) {
      this.seenModels.add(modelId);
      this.debug("resolved model", {
        modelId,
        id: model?.id,
        provider: model?.provider,
        providerModelId: model?.modelId,
      });
    }

    // If a retry re-enters the same step, release the stale reservation first.
    const pending = pendingOf(state);
    const stale = pending[stepNumber];
    if (stale) {
      delete pending[stepNumber];
      await this.incr(stale.key, -stale.reservedNano).catch((error) =>
        this.log("stale release failed", error),
      );
    }

    // Worst case: full prompt at uncached input rate + full max output.
    let promptTokens: number;
    if (this.o.countTokens) {
      promptTokens = this.o.countTokens(prompt);
    } else {
      let chars: number;
      try {
        chars = JSON.stringify(prompt).length;
      } catch (error) {
        abort("Cost guard: prompt is not serializable", {
          retry: false,
          metadata: { error: String(error) },
        });
        return;
      }
      const charsPerToken = this.o.charsPerToken ?? 2;
      if (!Number.isFinite(charsPerToken) || charsPerToken <= 0) {
        abort("Cost guard: charsPerToken must be a positive number", {
          retry: false,
        });
        return;
      }
      promptTokens = Math.ceil(chars / charsPerToken);
    }

    const inputTokens = promptTokens + (this.o.promptOverheadTokens ?? 0);
    if (!Number.isFinite(inputTokens) || inputTokens < 0) {
      abort("Cost guard: invalid input token estimate", {
        retry: false,
        metadata: { inputTokens },
      });
      return;
    }

    const estNano = Math.ceil(
      this.usd(price, inputTokens, 0, 0, price.maxOutputTokens) * NANO,
    );
    if (!Number.isFinite(estNano) || estNano < 0) {
      abort("Cost guard: invalid cost estimate", {
        retry: false,
        metadata: { estNano, modelId },
      });
      return;
    }

    let limit: number;
    try {
      limit =
        typeof this.o.maxCost === "function"
          ? this.o.maxCost(requestContext)
          : this.o.maxCost;
    } catch (error) {
      abort("Cost guard: maxCost resolver failed", {
        retry: false,
        metadata: { error: String(error) },
      });
      return;
    }

    const limitNano = Math.floor(limit * NANO);
    if (!Number.isFinite(limitNano) || limitNano < 0) {
      abort("Cost guard: maxCost must be a non-negative number", {
        retry: false,
        metadata: { limit },
      });
      return;
    }

    // Bucket fixed ONCE here; reused for settle/release.
    const bucket = Math.floor(Date.now() / 1000 / this.windowSeconds);
    const key = `${this.keyPrefix}:${this.windowSeconds}:${scopeId}:${bucket}`;

    let result: [number, number] | null = null;
    let redisError: unknown;
    try {
      result = (await this.o.redis.eval(
        RESERVE_LUA,
        1,
        key,
        estNano,
        limitNano,
        this.windowSeconds * 2,
      )) as [number, number];
    } catch (error) {
      redisError = error;
    }

    // abort() throws a TripWire, so keep it outside the try/catch above.
    if (!result) {
      this.log("redis reserve failed", redisError);
      if ((this.o.onRedisError ?? "block") === "block") {
        abort("Cost guard: budget store unavailable", { retry: false });
      }
      return;
    }

    const [ok, counterNano] = result;
    if (ok !== 1) {
      abort(
        `Cost limit reached: $${(counterNano / NANO).toFixed(6)} of $${limit} used, next call may cost up to ~$${(estNano / NANO).toFixed(6)}`,
        {
          retry: false,
          metadata: {
            spent: counterNano / NANO,
            estimate: estNano / NANO,
            limit,
            scopeKey: key,
            modelId,
          },
        },
      );
      return;
    }

    pending[stepNumber] = {
      key,
      modelId,
      price,
      reservedNano: estNano,
    } satisfies StepRecord;
  }

  // 2) SETTLE: replace reservation with actual cost
  async processOutputStep(args: ProcessOutputStepArgs) {
    const { state, stepNumber, usage, messages } = args;
    const pending = pendingOf(state);
    const record = pending[stepNumber];
    if (!record) return messages;

    if (usage?.inputTokens == null || usage.outputTokens == null) {
      // Unknown actual cost: keep the (conservative) reservation.
      this.log("incomplete usage on step; keeping reservation", {
        stepNumber,
        modelId: record.modelId,
        usage,
      });
      delete pending[stepNumber];
      return messages;
    }

    const inputTokens = usage.inputTokens;
    const cachedInputIncludedInInput =
      this.o.cachedInputIncludedInInput ?? true;
    const cached = cachedInputIncludedInInput
      ? Math.min(usage.cachedInputTokens ?? 0, inputTokens)
      : (usage.cachedInputTokens ?? 0);
    const fresh = cachedInputIncludedInInput
      ? Math.max(0, inputTokens - cached)
      : inputTokens;
    const cacheWrite = usage.cacheCreationInputTokens ?? 0;
    let outputTokens = usage.outputTokens;
    if (this.o.reasoningIncludedInOutput === false) {
      outputTokens += usage.reasoningTokens ?? 0;
    }

    this.debug("step usage", {
      stepNumber,
      modelId: record.modelId,
      inputTokens,
      outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      reasoningTokens: usage.reasoningTokens,
    });

    const actualNano = Math.ceil(
      this.usd(record.price, fresh, cached, cacheWrite, outputTokens) * NANO,
    );
    if (!Number.isFinite(actualNano) || actualNano < 0) {
      this.log("invalid actual cost; keeping reservation", {
        stepNumber,
        modelId: record.modelId,
        actualNano,
      });
      delete pending[stepNumber];
      return messages;
    }

    const delta = actualNano - record.reservedNano; // may be negative

    delete pending[stepNumber];
    try {
      await this.incr(record.key, delta);
    } catch (error) {
      // Spend already happened; leaving the reservation in place is the conservative outcome.
      this.log("settle failed; reservation kept", error);
    }
    return messages;
  }

  // 3) RELEASE: provider call failed, nothing was spent
  async processAPIError(args: ProcessAPIErrorArgs) {
    const { state, stepNumber } = args;
    const pending = pendingOf(state);
    const record = pending[stepNumber];
    if (!record) return;
    delete pending[stepNumber];
    await this.incr(record.key, -record.reservedNano).catch((error) =>
      this.log("release failed", error),
    );
  }
}
