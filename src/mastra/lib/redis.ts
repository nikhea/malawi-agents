import Redis from "ioredis";
import { redisUrl } from "./malawi-config";

/**
 * Shared Redis client for application-level guards.
 *
 * `enableOfflineQueue: false` makes commands fail fast when Redis is down so
 * callers can apply an explicit fail-open/fail-closed policy instead of hanging
 * behind ioredis's default retry queue.
 */
export const redisClient = new Redis(redisUrl(), {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
});
