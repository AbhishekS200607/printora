import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { sha256 } from '../utils/crypto.js';

/**
 * Distributed atomic rate limiter middleware factory.
 * Combines session and IP keys appropriately so shared campus Wi-Fi
 * does not unnecessarily block unrelated authenticated/guest users.
 */
export function createRateLimiter({ name, limit, windowSeconds, keyType = 'ip' }) {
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
    const result = await repo.consumeRateLimit(bucketKey, limit, windowSeconds);

    reply.header('X-RateLimit-Limit', String(limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
      throw Errors.rateLimited(retryAfterSec);
    }
  };
}
