/**
 * @owns Ephemeral Redis live run-status Hash (flow:run:{runId}) and atomic SET NX EX idempotency keys for flow-engine.
 */
import { createHash } from "node:crypto";
import { sanitizeErrorSummary, sanitizeNodeSummariesMap } from "./RunHistoryService.js";

const DEFAULT_LIVE_TTL_SECONDS = 3600;
const DEFAULT_CANCEL_TTL_SECONDS = 86_400;
const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86_400;
const UPDATE_LIVE_STATUS_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
local ttl = tonumber(ARGV[1])
if #ARGV > 1 then
  redis.call('HSET', KEYS[1], unpack(ARGV, 2))
end
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
return 1
`.trim();

const RELEASE_IDEMPOTENCY_IF_MATCH_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim();

function buildRunKey(runId) {
  return `flow:run:${runId}`;
}

function buildCancelKey(runId) {
  return `flow:cancel:${runId}`;
}

function buildIdempotencyKey(userId, key) {
  const hash = createHash("sha256").update(String(key), "utf8").digest("hex");
  return `flow:idem:${userId}:${hash}`;
}

function toScalar(value) {
  return value === undefined || value === null ? "" : String(value);
}

function serializeErrorField(rawError) {
  const sanitized = sanitizeErrorSummary(rawError);
  return sanitized ? JSON.stringify(sanitized) : "";
}

function parseErrorField(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return sanitizeErrorSummary(JSON.parse(raw));
  } catch {
    return null;
  }
}

function serializeNodeSummariesField(rawSummaries) {
  if (!rawSummaries || typeof rawSummaries !== "object" || Array.isArray(rawSummaries)) {
    return "";
  }
  const clean = sanitizeNodeSummariesMap(rawSummaries);
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : "";
}

function parseNodeSummariesField(raw) {
  if (typeof raw !== "string" || !raw) return {};
  try {
    return sanitizeNodeSummariesMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

function serializeLiveRecord(runId, record = {}) {
  // Whitelist strictly lightweight status fields — never persist prompts, inputs, $trigger, or outputs in Redis.
  return {
    runId: toScalar(record.runId ?? runId),
    userId: toScalar(record.userId),
    flowId: toScalar(record.flowId),
    status: toScalar(record.status),
    currentNode: toScalar(record.currentNode),
    startedAt: toScalar(record.startedAt),
    finishedAt: toScalar(record.finishedAt),
    createdAt: toScalar(record.createdAt),
    error: serializeErrorField(record.errorSummary ?? record.error ?? null),
    nodeSummaries: serializeNodeSummariesField(record.nodeSummaries ?? null),
  };
}

function serializeLivePatch(patch = {}) {
  const fields = {};
  if (Object.prototype.hasOwnProperty.call(patch, "status")) {
    fields.status = toScalar(patch.status);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "currentNode")) {
    fields.currentNode = toScalar(patch.currentNode);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "startedAt")) {
    fields.startedAt = toScalar(patch.startedAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "finishedAt")) {
    fields.finishedAt = toScalar(patch.finishedAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "flowId")) {
    fields.flowId = toScalar(patch.flowId);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "createdAt")) {
    fields.createdAt = toScalar(patch.createdAt);
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, "errorSummary") ||
    Object.prototype.hasOwnProperty.call(patch, "error")
  ) {
    fields.error = serializeErrorField(patch.errorSummary ?? patch.error ?? null);
  }
  return fields;
}

function deserializeLiveHash(raw) {
  if (!raw || typeof raw !== "object" || Object.keys(raw).length === 0) {
    return null;
  }
  if (!raw.runId || !raw.userId || !raw.status) {
    return null;
  }
  return {
    runId: raw.runId,
    userId: raw.userId,
    flowId: raw.flowId || null,
    status: raw.status,
    currentNode: raw.currentNode || null,
    startedAt: raw.startedAt || null,
    finishedAt: raw.finishedAt || null,
    createdAt: raw.createdAt || null,
    errorSummary: parseErrorField(raw.error),
    nodeSummaries: parseNodeSummariesField(raw.nodeSummaries),
  };
}

/**
 * Lazy production Redis adapter for ActiveRunsStorePort.
 * Loads `#shared/redis` dynamically on first call so import and `createFlowEngineSystem()`
 * create zero eager TCP sockets.
 */
export class RedisActiveRunsAdapter {
  constructor({ redis = null } = {}) {
    this._redis = redis;
    this._redisPromise = null;
  }

  async _getRedis() {
    if (this._redis) return this._redis;
    if (!this._redisPromise) {
      this._redisPromise = import("#shared/redis")
        .then((mod) => {
          const conn = mod.redisConnection;
          if (!conn) {
            throw new Error("Redis connection is not available for Flow ActiveRunsStore");
          }
          this._redis = conn;
          return conn;
        })
        .catch((err) => {
          this._redisPromise = null;
          throw err;
        });
    }
    return this._redisPromise;
  }

  async setLiveStatus(runId, record, ttlSeconds = DEFAULT_LIVE_TTL_SECONDS) {
    const redis = await this._getRedis();
    const key = buildRunKey(runId);
    const fields = serializeLiveRecord(runId, record);
    if (Number.isInteger(ttlSeconds) && ttlSeconds > 0 && typeof redis.multi === "function") {
      const results = await redis.multi().hset(key, fields).expire(key, ttlSeconds).exec();
      const firstErr = results?.find(([err]) => Boolean(err))?.[0];
      if (firstErr) throw firstErr;
      return;
    }
    await redis.hset(key, fields);
    if (Number.isInteger(ttlSeconds) && ttlSeconds > 0) {
      await redis.expire(key, ttlSeconds);
    }
  }

  async getLiveStatus(runId) {
    const redis = await this._getRedis();
    const raw = await redis.hgetall(buildRunKey(runId));
    return deserializeLiveHash(raw);
  }

  async updateLiveStatus(runId, patch, ttlSeconds = null) {
    const redis = await this._getRedis();
    const key = buildRunKey(runId);
    const fields = serializeLivePatch(patch);
    const kvArgs = [];
    for (const [field, value] of Object.entries(fields)) {
      kvArgs.push(field, value);
    }
    const ttlArg = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? String(ttlSeconds) : "0";
    if (kvArgs.length === 0 && ttlArg === "0") return;

    await redis.eval(UPDATE_LIVE_STATUS_LUA, 1, key, ttlArg, ...kvArgs);
  }

  async deleteLiveStatus(runId) {
    const redis = await this._getRedis();
    await redis.del(buildRunKey(runId));
  }

  async getIdempotency(userId, key) {
    const redis = await this._getRedis();
    const existingRunId = await redis.get(buildIdempotencyKey(userId, key));
    return existingRunId || null;
  }

  async setIdempotency(userId, key, runId, ttlSeconds = DEFAULT_IDEMPOTENCY_TTL_SECONDS) {
    const redis = await this._getRedis();
    const redisKey = buildIdempotencyKey(userId, key);
    const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_IDEMPOTENCY_TTL_SECONDS;
    await redis.set(redisKey, runId, "EX", ttl);
  }

  async claimIdempotency(userId, key, runId, ttlSeconds = DEFAULT_IDEMPOTENCY_TTL_SECONDS) {
    const redis = await this._getRedis();
    const redisKey = buildIdempotencyKey(userId, key);
    const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_IDEMPOTENCY_TTL_SECONDS;

    const result = await redis.set(redisKey, runId, "EX", ttl, "NX");
    if (result === "OK") {
      return { claimed: true, existingRunId: null };
    }

    let existingRunId = await redis.get(redisKey);
    if (!existingRunId) {
      // Key expired between failed SET NX and GET — retry claim once.
      const retry = await redis.set(redisKey, runId, "EX", ttl, "NX");
      if (retry === "OK") {
        return { claimed: true, existingRunId: null };
      }
      existingRunId = await redis.get(redisKey);
    }

    return { claimed: false, existingRunId: existingRunId || null };
  }

  async releaseIdempotency(userId, key, expectedRunId = null) {
    const redis = await this._getRedis();
    const redisKey = buildIdempotencyKey(userId, key);
    if (typeof expectedRunId === "string" && expectedRunId.length > 0) {
      await redis.eval(RELEASE_IDEMPOTENCY_IF_MATCH_LUA, 1, redisKey, expectedRunId);
      return;
    }
    await redis.del(redisKey);
  }

  async requestCancel(runId, ttlSeconds = DEFAULT_CANCEL_TTL_SECONDS) {
    const redis = await this._getRedis();
    const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_CANCEL_TTL_SECONDS;
    await redis.set(buildCancelKey(runId), "1", "EX", ttl);
  }

  async isCancelRequested(runId) {
    const redis = await this._getRedis();
    const val = await redis.get(buildCancelKey(runId));
    return val === "1";
  }

  async getCancelledRunIds(runIds = []) {
    if (!Array.isArray(runIds) || runIds.length === 0) return [];
    const redis = await this._getRedis();
    const values = await redis.mget(...runIds.map(buildCancelKey));
    return runIds.filter((_, idx) => values[idx] === "1");
  }

  async clearCancel(runId) {
    const redis = await this._getRedis();
    await redis.del(buildCancelKey(runId));
  }
}

export const ActiveRunsStore = RedisActiveRunsAdapter;
export default RedisActiveRunsAdapter;
