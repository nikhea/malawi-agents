import Redis from "ioredis";
import { redisUrl } from "./malawi-config";

/**
 * Shared Redis client for application-level guards.
 *
 * Commands issued while the initial connection is being established are
 * queued, so a cold-start request does not fail spuriously. `maxRetriesPerRequest`
 * and `connectTimeout` keep a real outage bounded, at which point callers apply
 * their explicit fail-open/fail-closed policy.
 */
export const redisClient = new Redis(redisUrl(), {
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
});
