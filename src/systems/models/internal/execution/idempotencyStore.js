/**
 * In-Memory Idempotency Store (Phase 1 — Bounded Single-Process In-Flight & TTL Cache)
 *
 * ── Deployment & Scaling Semantics ──────────────────────────────────────────
 * - Same process: Duplicate / concurrent requests with same key are deduplicated
 * - Memory safety: Bounded by `maxEntries` (default 5,000) with expired-entry
 *   pruning + FIFO eviction so long-running processes never leak memory
 * - Process restart: In-memory cache is lost (ephemeral)
 * - Multiple pods / horizontal scaling: Cache is NOT shared between replicas
 *
 * NOTE: For multi-instance / cluster deployments in Phase 2, this must be backed
 * by a distributed store (e.g. Redis).
 * ────────────────────────────────────────────────────────────────────────────
 */
export const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 5000;

export class InMemoryIdempotencyStore {
  constructor({ maxEntries = DEFAULT_MAX_IDEMPOTENCY_ENTRIES } = {}) {
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : DEFAULT_MAX_IDEMPOTENCY_ENTRIES;
    this.cache = new Map();
    this.inFlight = new Map(); // key -> Promise
  }

  pruneExpired(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async get(key) {
    if (!key) return null;
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key, value, { ttlSeconds = 3600 } = {}) {
    if (!key) return;
    const now = Date.now();

    // Refresh insertion order if updating an existing key
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.cache.size >= this.maxEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(key, {
      value,
      expiresAt: now + ttlSeconds * 1000,
    });
  }

  getInFlight(key) {
    if (!key) return null;
    return this.inFlight.get(key) || null;
  }

  setInFlight(key, promise) {
    if (!key) return;
    this.inFlight.set(key, promise);
  }

  clearInFlight(key) {
    if (!key) return;
    this.inFlight.delete(key);
  }
}

export const idempotencyStore = new InMemoryIdempotencyStore();
export default idempotencyStore;
