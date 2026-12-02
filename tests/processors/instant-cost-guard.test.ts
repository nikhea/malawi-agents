import { MASTRA_RESOURCE_ID_KEY } from "@mastra/core/request-context";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import {
  InstantCostGuard,
  type InstantCostGuardOptions,
} from "../../src/mastra/processors/instant-cost-guard";

/**
 * Minimal in-memory stand-in for the Redis surface the guard uses. The Lua
 * reservation is implemented synchronously, which mirrors Redis's atomic
 * execution for the concurrency test.
 */
class FakeRedis {
  private counters = new Map<string, number>();

  async eval(
    _script: string,
    _numKeys: number,
    key: string,
    estimate: number,
    limit: number,
    _ttl: number,
  ): Promise<[number, number]> {
    const spent = this.counters.get(key) ?? 0;
    if (estimate <= 0) return [1, spent];
    if (spent + estimate > limit) return [0, spent];
    const after = spent + estimate;
    this.counters.set(key, after);
    return [1, after];
  }

  multi() {
    const operations: Array<() => void> = [];
    const chain = {
      incrby: (key: string, by: number) => {
        operations.push(() =>
          this.counters.set(key, (this.counters.get(key) ?? 0) + by),
        );
        return chain;
      },
      expire: () => chain,
      exec: async () => {
        for (const operation of operations) operation();
        return [[null, null]] as unknown as [Error | null, unknown][];
      },
    };
    return chain;
  }

  spent(key: string): number {
    return this.counters.get(key) ?? 0;
  }

  total(): number {
    return [...this.counters.values()].reduce((sum, value) => sum + value, 0);
  }
}

const requestContext = {
  get: (key: string) => (key === MASTRA_RESOURCE_ID_KEY ? "user-1" : undefined),
};

function makeGuard(
  redis: FakeRedis,
  overrides: Partial<InstantCostGuardOptions> = {},
): InstantCostGuard {
  return new InstantCostGuard({
    redis: redis as unknown as Redis,
    maxCost: 0.003,
    prices: {
      "test/model": {
        input: 1,
        output: 1,
        maxOutputTokens: 1000,
      },
    },
    countTokens: () => 1000,
    promptOverheadTokens: 0,
    ...overrides,
  });
}

function requestArgs(overrides: Record<string, unknown> = {}) {
  return {
    prompt: [],
    model: { provider: "test", modelId: "model" },
    stepNumber: 0,
    state: {},
    requestContext,
    abort: (reason?: string) => {
      throw new Error(reason ?? "aborted");
    },
    ...overrides,
  };
}

describe("InstantCostGuard", () => {
  it("reserves the worst-case cost before the provider call", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);
    const args = requestArgs();

    await guard.processLLMRequest(args as never);

    // (1000 input + 1000 output) tokens at $1/M = $0.002
    expect(redis.total()).toBe(2_000_000);
    expect(args.state).toMatchObject({
      __instantCostGuard: { pending: { 0: { reservedNano: 2_000_000 } } },
    });
  });

  it("aborts when the next reservation would exceed the limit", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);
    const state: Record<string, unknown> = {};

    await guard.processLLMRequest(
      requestArgs({ state, stepNumber: 0 }) as never,
    );
    await expect(
      guard.processLLMRequest(requestArgs({ state, stepNumber: 1 }) as never),
    ).rejects.toThrow(/Cost limit reached/);

    expect(redis.total()).toBe(2_000_000);
  });

  it("settles the reservation with the actual usage delta", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);
    const state: Record<string, unknown> = {};

    await guard.processLLMRequest(
      requestArgs({ state, stepNumber: 0 }) as never,
    );
    await guard.processOutputStep({
      state,
      stepNumber: 0,
      usage: { inputTokens: 1000, outputTokens: 500 },
      messages: [],
    } as never);

    // Actual: 1500 tokens at $1/M = $0.0015
    expect(redis.total()).toBe(1_500_000);
    expect(state).toMatchObject({ __instantCostGuard: { pending: {} } });
  });

  it("keeps the reservation when usage is incomplete", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);
    const state: Record<string, unknown> = {};

    await guard.processLLMRequest(
      requestArgs({ state, stepNumber: 0 }) as never,
    );
    await guard.processOutputStep({
      state,
      stepNumber: 0,
      usage: { totalTokens: 1500 },
      messages: [],
    } as never);

    expect(redis.total()).toBe(2_000_000);
    expect(state).toMatchObject({ __instantCostGuard: { pending: {} } });
  });

  it("releases the reservation when the provider call fails", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);
    const state: Record<string, unknown> = {};

    await guard.processLLMRequest(
      requestArgs({ state, stepNumber: 0 }) as never,
    );
    await guard.processAPIError({ state, stepNumber: 0 } as never);

    expect(redis.total()).toBe(0);
  });

  it("does not reserve anything for an explicitly free model", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis, {
      prices: {
        "test/model": {
          input: 0,
          output: 0,
          maxOutputTokens: 1000,
        },
      },
    });

    await guard.processLLMRequest(requestArgs() as never);

    expect(redis.total()).toBe(0);
  });

  it("fails closed for an unknown model", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis, { prices: {} });

    await expect(
      guard.processLLMRequest(
        requestArgs({ model: { provider: "test", modelId: "other" } }) as never,
      ),
    ).rejects.toThrow(/no price configured/);
  });

  it("fails closed when the scope id is missing", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis);

    await expect(
      guard.processLLMRequest(
        requestArgs({ requestContext: { get: () => undefined } }) as never,
      ),
    ).rejects.toThrow(/no "mastra__resourceId"/);
  });

  it("never reserves more than the limit under concurrent requests", async () => {
    const redis = new FakeRedis();
    const guard = makeGuard(redis, { maxCost: 0.005 });

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        guard.processLLMRequest(requestArgs() as never),
      ),
    );

    const succeeded = results.filter(
      (result) => result.status === "fulfilled",
    ).length;
    expect(succeeded).toBe(2);
    expect(redis.total()).toBe(4_000_000);
  });
});
