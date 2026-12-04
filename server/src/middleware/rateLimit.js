import RateLimitBucket from "../models/RateLimitBucket.js";
import { getHashedRequestIp } from "../utils/security.js";

const memoryBuckets = new Map();

/**
 * Hybrid sliding/window rate limiter:
 * Uses fast in-memory store for local/hot calls and optional MongoDB TTL store for strict persistence across serverless invocations.
 */
export function createRateLimiter({
  prefix = "rl",
  windowMs = 60 * 1000,
  max = 60,
  persistent = false,
  keyFn = null,
  message = "Too many requests. Please slow down and try again shortly.",
} = {}) {
  return async (request, response, next) => {
    try {
      const ipHash = getHashedRequestIp(request);
      const customKey = keyFn ? keyFn(request) : ipHash;
      const now = Date.now();
      const windowBucket = Math.floor(now / windowMs);
      const bucketKey = `${prefix}:${customKey}:${windowBucket}`;
      const resetEpochMs = (windowBucket + 1) * windowMs;
      const retryAfterSec = Math.max(1, Math.ceil((resetEpochMs - now) / 1000));

      let count = 0;

      if (persistent) {
        const doc = await RateLimitBucket.findOneAndUpdate(
          { key: bucketKey },
          {
            $inc: { count: 1 },
            $setOnInsert: { expiresAt: new Date(resetEpochMs + 5000) },
          },
          { upsert: true, new: true }
        ).lean();
        count = doc?.count || 1;
      } else {
        // Opportunistically prune stale entries to bound memory
        if (memoryBuckets.size > 2000) {
          for (const [k, v] of memoryBuckets.entries()) {
            if (v.expiresAt < now) memoryBuckets.delete(k);
          }
        }
        let entry = memoryBuckets.get(bucketKey);
        if (!entry || entry.expiresAt < now) {
          entry = { count: 0, expiresAt: resetEpochMs };
          memoryBuckets.set(bucketKey, entry);
        }
        entry.count += 1;
        count = entry.count;
      }

      response.setHeader("X-RateLimit-Limit", String(max));
      response.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - count)));

      if (count > max) {
        response.setHeader("Retry-After", String(retryAfterSec));
        return response.status(429).json({
          message,
          retryAfterSeconds: retryAfterSec,
        });
      }

      return next();
    } catch (_err) {
      // Fail open on rate limiter storage transient error so music playback isn't broken
      return next();
    }
  };
}
