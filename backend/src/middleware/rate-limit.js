import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { sha256 } from '../utils/crypto.js';

const localFastBuckets = new Map();

/**
 * Distributed atomic rate limiter middleware factory.
 * Uses fast in-memory buckets for high-frequency public reads (`inMemory: true`)
 * to avoid adding a remote DB roundtrip to every GET request, while keeping
 * distributed atomic DB counters for sensitive/mutating endpoints.
 */
export function createRateLimiter({ name, limit, windowSeconds, keyType = 'ip', inMemory = false }) {
  return async function rateLimitPreHandler(request, reply) {
    const ip = request.ip || '127.0.0.1';
    const ipHash = sha256(ip).slice(0, 16);

    let subjectKey = ipHash;
    if (keyType === 'session') {
      const sessionId = request.actor?.sessionId || request.actor?.userId;
      subjectKey = sessionId ? `sess:${sessionId}` : `ip:${ipHash}`;
    } else if (keyType === 'account_ip') {
      const email = String(request.body?.email || '').trim().toLowerCase();
      subjectKey = email ? `${sha256(email).slice(0, 12)}:${ipHash}` : ipHash;
    }

    const bucketKey = `rl:${name}:${subjectKey}`;
    let result;
    if (inMemory) {
      const nowMs = Date.now();
      const existing = localFastBuckets.get(bucketKey);
      let tokens = 1;
      let expiresAtMs = nowMs + windowSeconds * 1000;
      if (existing && existing.expiresAtMs > nowMs) {
        tokens = existing.tokens + 1;
        expiresAtMs = existing.expiresAtMs;
      }
      localFastBuckets.set(bucketKey, { tokens, expiresAtMs });
      if (localFastBuckets.size > 5000) localFastBuckets.clear();
      result = {
        allowed: tokens <= limit,
        remaining: Math.max(0, limit - tokens),
        resetAt: new Date(expiresAtMs)
      };
    } else {
      result = await repo.consumeRateLimit(bucketKey, limit, windowSeconds);
      if (keyType === 'account_ip') {
        const email = String(request.body?.email || '').trim().toLowerCase();
        if (email) {
          const acctResult = await repo.consumeRateLimit(
            `rl:${name}:acct:${sha256(email).slice(0, 16)}`,
            limit,
            windowSeconds
          );
          if (!acctResult.allowed) {
            result = acctResult;
          } else {
            result.remaining = Math.min(result.remaining, acctResult.remaining);
          }
        }
      }
    }

    reply.header('X-RateLimit-Limit', String(limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
      throw Errors.rateLimited(retryAfterSec);
    }
  };
}
