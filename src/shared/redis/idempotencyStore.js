/**
 * 24-Hour Stripe-Grade Redis Idempotency Store (#shared/redis)
 *
 * Implements an atomic 2-phase protocol (in_flight -> completed | released)
 * backed by Redis `SET key payload EX ttl NX`, with an exact in-memory Map
 * fallback for test environments and fail-open resilience on runtime Redis outages.
 *
 * Strictly confined to `#shared/redis` (excluded from `workflow-engine` under Rule R18).
 */
import crypto from "node:crypto";
import { createLogger } from "../logger/index.js";
import { redisConfig } from "../config/index.js";

const idempotencyLogger = createLogger("idempotency");

export const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{1,255}$/;
export const IDEMPOTENCY_IN_FLIGHT_TTL_SEC = 60;
export const IDEMPOTENCY_COMPLETED_TTL_SEC = 86400; // 24 hours

const MAX_MEMORY_ENTRIES_BEFORE_PRUNE = 10_000;

let _defaultRedisClient = null;

/**
 * Internal wiring hook called by `src/shared/redis/index.js` so the default
 * `idempotencyStore` singleton uses `redisConnection` without introducing an
 * import cycle (Rule R14).
 *
 * @param {object | null} client
 */
export function _bindDefaultIdempotencyRedis(client) {
  _defaultRedisClient = client || null;
}

/**
 * Normalizes a request path for deterministic idempotency keys & fingerprints.
 * Ensures a leading slash, collapses consecutive slashes, and strips trailing
 * slashes (except for root `"/"`).
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
function normalizeIdempotencyPath(rawPath) {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) return "/";
  const withoutQuery = trimmed.split("?")[0].split("#")[0];
  let normalized = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return normalized || "/";
}

/**
 * Deterministic JSON serializer with lexicographically sorted object keys.
 * Handles nested objects, arrays, primitives, objects with `.toJSON()`,
 * and ignores `undefined` (as well as function/symbol) object properties.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeJson(value) {
  if (value === null || value === undefined) {
    return "null";
  }

  const valueType = typeof value;
  if (valueType === "boolean") {
    return value ? "true" : "false";
  }
  if (valueType === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (valueType === "string") {
    return JSON.stringify(value);
  }
  if (valueType === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (valueType === "function" || valueType === "symbol") {
    return "null";
  }

  if (typeof value.toJSON === "function") {
    return canonicalizeJson(value.toJSON());
  }

  if (Array.isArray(value)) {
    const serializedItems = value.map((item) => {
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        return "null";
      }
      return canonicalizeJson(item);
    });
    return `[${serializedItems.join(",")}]`;
  }

  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    const propVal = value[key];
    if (propVal === undefined || typeof propVal === "function" || typeof propVal === "symbol") {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(propVal)}`);
  }
  return `{${pairs.join(",")}}`;
}

/**
 * Computes a deterministic SHA-256 lowercase hex fingerprint for a request.
 *
 * @param {{ method?: string, path?: string, body?: unknown }} [params]
 * @returns {string}
 */
export function computeRequestFingerprint({ method, path, body } = {}) {
  const canonical = canonicalizeJson({
    method: String(method || "").trim().toUpperCase(),
    path: normalizeIdempotencyPath(path),
    body: body ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Builds the canonical namespaced Redis key for an idempotent `/v1` request.
 *
 * Format: `idem:v1:${userId || "anon"}:${method.toUpperCase()}:${normalizedPath}:${idempotencyKey}`
 *
 * @param {{ userId?: string | null, method?: string, path?: string, idempotencyKey: string }} params
 * @returns {string}
 */
export function buildIdempotencyRedisKey({ userId, method, path, idempotencyKey }) {
  const normalizedUser = userId ? String(userId).trim() : "";
  const normalizedMethod = String(method || "").trim().toUpperCase();
  const normalizedPath = normalizeIdempotencyPath(path);
  return `idem:v1:${normalizedUser || "anon"}:${normalizedMethod}:${normalizedPath}:${idempotencyKey}`;
}

function resolvePositiveTtl(ttlSec, fallback) {
  return Number.isInteger(ttlSec) && ttlSec > 0 ? ttlSec : fallback;
}

function isRedisClientUsable(client) {
  return Boolean(
    client &&
      typeof client.set === "function" &&
      typeof client.get === "function" &&
      typeof client.del === "function" &&
      (client.status === undefined || client.status === "ready")
  );
}

function classifyExistingEntry(raw, key, fingerprint) {
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch (parseErr) {
    idempotencyLogger.warn(
      { event: "idempotency.corrupt_entry", key, err: parseErr?.message },
      "[Idempotency] Corrupt stored entry; failing open"
    );
    return { outcome: "acquired", key, bypassed: true };
  }

  if (!entry || typeof entry !== "object") {
    return { outcome: "acquired", key, bypassed: true };
  }

  if (entry.fingerprint !== fingerprint) {
    return { outcome: "payload_mismatch", key, entry };
  }

  if (entry.state === "in_flight") {
    return { outcome: "in_flight", key, entry };
  }

  if (entry.state === "completed") {
    return { outcome: "replay", key, entry };
  }

  return { outcome: "in_flight", key, entry };
}

/**
 * Creates a 2-phase atomic idempotency store backed by Redis with optional
 * in-memory Map fallback (defaulting to true in test environments).
 *
 * @param {{
 *   redis?: object | (() => object | null) | null,
 *   useMemoryFallback?: boolean,
 *   now?: () => number,
 * }} [options]
 */
export function createIdempotencyStore({
  redis = null,
  useMemoryFallback = redisConfig.isTestEnv,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, { raw: string, expiresAt: number }>} */
  const memoryStore = new Map();

  function getRedisClient() {
    return typeof redis === "function" ? redis() : redis;
  }

  function pruneExpiredMemory(currentTime) {
    if (memoryStore.size <= MAX_MEMORY_ENTRIES_BEFORE_PRUNE) return;
    for (const [k, record] of memoryStore.entries()) {
      if (record.expiresAt <= currentTime) {
        memoryStore.delete(k);
      }
    }
  }

  function getLiveMemoryRaw(key, currentTime) {
    const record = memoryStore.get(key);
    if (!record) return null;
    if (record.expiresAt <= currentTime) {
      memoryStore.delete(key);
      return null;
    }
    return record.raw;
  }

  /**
   * Phase 1: Atomically claim an idempotency key or classify an existing entry.
   *
   * @param {{
   *   userId?: string | null,
   *   method: string,
   *   path: string,
   *   idempotencyKey: string,
   *   fingerprint: string,
   *   inFlightTtlSec?: number,
   * }} params
   * @returns {Promise<{ outcome: "acquired" | "in_flight" | "replay" | "payload_mismatch", key: string, entry?: object, bypassed?: boolean }>}
   */
  async function acquire({
    userId,
    method,
    path,
    idempotencyKey,
    fingerprint,
    inFlightTtlSec = IDEMPOTENCY_IN_FLIGHT_TTL_SEC,
  }) {
    const key = buildIdempotencyRedisKey({ userId, method, path, idempotencyKey });
    const ttlSec = resolvePositiveTtl(inFlightTtlSec, IDEMPOTENCY_IN_FLIGHT_TTL_SEC);
    const currentTime = now();
    const inFlightPayload = JSON.stringify({
      state: "in_flight",
      fingerprint,
      created_at: currentTime,
    });

    const client = getRedisClient();
    if (isRedisClientUsable(client)) {
      try {
        const setResult = await client.set(key, inFlightPayload, "EX", ttlSec, "NX");
        if (setResult === "OK") {
          return { outcome: "acquired", key };
        }

        let raw = await client.get(key);
        if (raw === null || raw === undefined) {
          // Key expired between failed SET NX and GET — retry SET NX once
          const retryResult = await client.set(key, inFlightPayload, "EX", ttlSec, "NX");
          if (retryResult === "OK") {
            return { outcome: "acquired", key };
          }
          raw = await client.get(key);
          if (raw === null || raw === undefined) {
            return { outcome: "in_flight", key };
          }
        }

        return classifyExistingEntry(raw, key, fingerprint);
      } catch (err) {
        idempotencyLogger.warn(
          { event: "idempotency.redis_acquire_error", key, err: err?.message },
          "[Idempotency] Redis acquire error; failing open"
        );
        return { outcome: "acquired", key, bypassed: true };
      }
    }

    if (useMemoryFallback) {
      pruneExpiredMemory(currentTime);
      const existingRaw = getLiveMemoryRaw(key, currentTime);
      if (existingRaw === null) {
        memoryStore.set(key, {
          raw: inFlightPayload,
          expiresAt: currentTime + ttlSec * 1000,
        });
        return { outcome: "acquired", key };
      }
      return classifyExistingEntry(existingRaw, key, fingerprint);
    }

    idempotencyLogger.warn(
      {
        event: "idempotency.redis_unavailable",
        key,
        redisStatus: client?.status ?? "none",
      },
      "[Idempotency] Redis unavailable; failing open"
    );
    return { outcome: "acquired", key, bypassed: true };
  }

  /**
   * Phase 2 (success): Persist the completed response for 24h replay.
   *
   * @param {{
   *   key: string,
   *   fingerprint: string,
   *   statusCode: number,
   *   body: unknown,
   *   ttlSec?: number,
   * }} params
   * @returns {Promise<{ ok: boolean, key: string, bypassed?: boolean }>}
   */
  async function complete({
    key,
    fingerprint,
    statusCode,
    body,
    ttlSec = IDEMPOTENCY_COMPLETED_TTL_SEC,
  }) {
    const effectiveTtl = resolvePositiveTtl(ttlSec, IDEMPOTENCY_COMPLETED_TTL_SEC);
    const currentTime = now();
    const completedPayload = JSON.stringify({
      state: "completed",
      fingerprint,
      status_code: statusCode,
      body: body === undefined ? null : body,
      completed_at: currentTime,
    });

    const client = getRedisClient();
    if (isRedisClientUsable(client)) {
      try {
        await client.set(key, completedPayload, "EX", effectiveTtl);
        return { ok: true, key };
      } catch (err) {
        idempotencyLogger.warn(
          { event: "idempotency.redis_complete_error", key, err: err?.message },
          "[Idempotency] Redis complete error; continuing without cache persistence"
        );
        return { ok: false, key, bypassed: true };
      }
    }

    if (useMemoryFallback) {
      pruneExpiredMemory(currentTime);
      memoryStore.set(key, {
        raw: completedPayload,
        expiresAt: currentTime + effectiveTtl * 1000,
      });
      return { ok: true, key };
    }

    idempotencyLogger.warn(
      {
        event: "idempotency.redis_unavailable",
        operation: "complete",
        key,
        redisStatus: client?.status ?? "none",
      },
      "[Idempotency] Redis unavailable during complete; skipping persistence"
    );
    return { ok: false, key, bypassed: true };
  }

  /**
   * Phase 2 (failure/abort): Release the in-flight key so callers can retry immediately.
   * Never throws if the key is already absent or if Redis errors.
   *
   * @param {{ key: string }} params
   * @returns {Promise<{ ok: boolean, key: string, bypassed?: boolean }>}
   */
  async function release({ key }) {
    const client = getRedisClient();
    if (isRedisClientUsable(client)) {
      try {
        await client.del(key);
        return { ok: true, key };
      } catch (err) {
        idempotencyLogger.warn(
          { event: "idempotency.redis_release_error", key, err: err?.message },
          "[Idempotency] Redis release error; continuing"
        );
        return { ok: false, key, bypassed: true };
      }
    }

    if (useMemoryFallback) {
      memoryStore.delete(key);
      return { ok: true, key };
    }

    idempotencyLogger.warn(
      {
        event: "idempotency.redis_unavailable",
        operation: "release",
        key,
        redisStatus: client?.status ?? "none",
      },
      "[Idempotency] Redis unavailable during release; continuing"
    );
    return { ok: false, key, bypassed: true };
  }

  /**
   * Clears in-memory fallback state between test cases.
   */
  function resetForTest() {
    memoryStore.clear();
  }

  return {
    acquire,
    complete,
    release,
    resetForTest,
  };
}

export const idempotencyStore = createIdempotencyStore({
  redis: () => _defaultRedisClient,
  useMemoryFallback: redisConfig.isTestEnv,
});

export default {
  IDEMPOTENCY_KEY_REGEX,
  IDEMPOTENCY_IN_FLIGHT_TTL_SEC,
  IDEMPOTENCY_COMPLETED_TTL_SEC,
  canonicalizeJson,
  computeRequestFingerprint,
  buildIdempotencyRedisKey,
  createIdempotencyStore,
  idempotencyStore,
};
