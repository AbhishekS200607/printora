/**
 * Lightweight in-memory TTL cache for low-churn configuration (pricing rules, settings).
 * Never used for live printer status, queue counts, or maintenance checks during payment acceptance.
 */
class TtlCache {
  constructor() {
    this.store = new Map();
  }

  get(key) {
    if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return undefined;
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value, ttlMs = 15000) {
    if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  del(key) {
    this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }
}

export const ttlCache = new TtlCache();
