/**
 * @owns Isolated 4-op CRUD and write-only execution persistence for public.flow_runs run history.
 */
import { createLogger, parsePaginationParams } from "#shared";
import { FlowEngineError, FlowInfrastructureError, FlowNotFoundError, FlowValidationError } from "../errors.js";
import { FORBIDDEN_PROTOTYPE_KEYS, setOwnProp } from "../schema/objectUtils.js";

const logger = createLogger("flow-engine");
export const MAX_FINAL_OUTPUT_BYTES = 65_536;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);
const STRIPPED_INTERNAL_OUTPUT_KEYS = new Set(["$trigger", "$json", "$node", "$input"]);
const DEFAULT_FINISH_RETRY_DELAYS_MS = Object.freeze([200, 600]);
const MAX_OUTPUT_SANITIZE_VISITS = 32_768;
const MAX_OUTPUT_SANITIZE_DEPTH = 64;
const TRANSIENT_PGRST_CODES = new Set(["PGRST000", "PGRST001", "PGRST002", "PGRST003"]);

function isTransientFinishError(err) {
  if (!err || typeof err !== "object") return true;
  if (err instanceof TypeError) return false;
  if (err.retryable === false) return false;
  const code = typeof err.code === "string" ? err.code : "";
  if (/^(22|23|42)/.test(code)) return false;
  if (code.startsWith("PGRST") && !TRANSIENT_PGRST_CODES.has(code)) return false;
  const status = err.statusCode ?? err.status ?? err.response?.status ?? null;
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  return true;
}

function sleepJittered(baseMs) {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return Promise.resolve();
  const jitterFactor = 0.8 + Math.random() * 0.4;
  const delay = Math.max(1, Math.round(baseMs * jitterFactor));
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delay);
    timer.unref?.();
  });
}

function wrapRepositoryError(err, message, code) {
  if (err instanceof FlowEngineError) {
    return err;
  }
  return new FlowInfrastructureError(message, {
    code,
    kind: "transient",
    statusCode: 503,
    cause: err,
  });
}

function normalizeRequiredString(value, fieldName, code) {
  if (typeof value !== "string" || !value.trim()) {
    throw new FlowValidationError(`${fieldName} must be a non-empty string`, { code });
  }
  return value.trim();
}

function normalizeOlderThanIso(olderThan) {
  if (olderThan instanceof Date) {
    if (Number.isNaN(olderThan.getTime())) {
      throw new FlowValidationError("olderThan must be a valid ISO timestamp or Date", {
        code: "FLOW_INVALID_OLDER_THAN",
      });
    }
    return olderThan.toISOString();
  }
  if (typeof olderThan !== "string" || !olderThan.trim()) {
    throw new FlowValidationError("olderThan must be a valid ISO timestamp or Date", {
      code: "FLOW_INVALID_OLDER_THAN",
    });
  }
  const parsed = Date.parse(olderThan);
  if (Number.isNaN(parsed)) {
    throw new FlowValidationError("olderThan must be a valid ISO timestamp or Date", {
      code: "FLOW_INVALID_OLDER_THAN",
    });
  }
  return new Date(parsed).toISOString();
}

export function sanitizeErrorSummary(error) {
  if (!error || typeof error !== "object") return null;
  return {
    code: String(error.code || "FLOW_EXECUTION_ERROR"),
    kind: error.kind === "transient" ? "transient" : "permanent",
    message: String(error.message || "Flow execution failed"),
    nodeId: error.nodeId ?? null,
  };
}

export function sanitizeNodeSummariesMap(rawSummaries) {
  if (!rawSummaries || typeof rawSummaries !== "object" || Array.isArray(rawSummaries)) {
    return {};
  }
  const clean = {};
  for (const [nodeId, summary] of Object.entries(rawSummaries)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(nodeId)) continue;
    setOwnProp(clean, nodeId, sanitizeNodeSummary(summary));
  }
  return clean;
}

export function buildAllSkippedNodeSummaries(nodes) {
  const summaries = {};
  if (!Array.isArray(nodes)) return summaries;
  for (const node of nodes) {
    const id = typeof node?.id === "string" ? node.id : "";
    if (!id || FORBIDDEN_PROTOTYPE_KEYS.has(id)) continue;
    setOwnProp(summaries, id, {
      status: "skipped",
      cost: 0,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
  }
  return summaries;
}

function sanitizeNodeSummary(summary = {}) {
  return {
    status: summary.status === "failed" || summary.status === "skipped" ? summary.status : "completed",
    cost: Number(summary.cost || 0),
    error: sanitizeErrorSummary(summary.error),
    startedAt: summary.startedAt ?? null,
    finishedAt: summary.finishedAt ?? null,
  };
}

function stripDisallowedKeys(
  value,
  seen = new WeakSet(),
  budget = { visits: 0, exceeded: false },
  depth = 0
) {
  if (budget.exceeded) return null;
  budget.visits += 1;
  if (budget.visits > MAX_OUTPUT_SANITIZE_VISITS || depth > MAX_OUTPUT_SANITIZE_DEPTH) {
    budget.exceeded = true;
    return null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = [];
      for (let i = 0; i < value.length; i += 1) {
        arr.push(stripDisallowedKeys(value[i], seen, budget, depth + 1));
        if (budget.exceeded) return null;
      }
      return arr;
    }

    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (STRIPPED_INTERNAL_OUTPUT_KEYS.has(key) || FORBIDDEN_PROTOTYPE_KEYS.has(key)) continue;
      setOwnProp(out, key, stripDisallowedKeys(child, seen, budget, depth + 1));
      if (budget.exceeded) return null;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeAndCapFinalOutput(finalOutput) {
  if (finalOutput == null) return null;
  const budget = { visits: 0, exceeded: false };
  const cleaned = stripDisallowedKeys(finalOutput, new WeakSet(), budget, 0);
  if (budget.exceeded) {
    return {
      _truncated: true,
      maxBytes: MAX_FINAL_OUTPUT_BYTES,
      originalBytes: MAX_FINAL_OUTPUT_BYTES + 1,
    };
  }
  const serialized = JSON.stringify(cleaned);
  if (serialized === undefined) return null;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= MAX_FINAL_OUTPUT_BYTES) {
    return cleaned;
  }
  return {
    _truncated: true,
    maxBytes: MAX_FINAL_OUTPUT_BYTES,
    originalBytes: bytes,
  };
}

export function normalizeRunRowToView(row) {
  const status = row.status;
  const rawSummaries = row.node_summaries && typeof row.node_summaries === "object" ? row.node_summaries : {};
  const nodeSummaries = {};
  for (const [nodeId, s] of Object.entries(rawSummaries)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(nodeId)) continue;
    setOwnProp(nodeSummaries, nodeId, sanitizeNodeSummary(s));
  }
  return {
    runId: row.id,
    userId: row.user_id,
    flowId: row.flow_id ?? null,
    status,
    isTerminal: TERMINAL_STATUSES.has(status),
    currentNode: null,
    totalCostCredits: Number(row.total_cost_credits ?? 0),
    finalOutput: row.final_output ?? null,
    nodeSummaries,
    errorSummary: sanitizeErrorSummary(row.error_summary),
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    createdAt: row.created_at ?? null,
  };
}

export function normalizeRunRowToSummary(row) {
  const status = row.status;
  return {
    runId: row.id,
    userId: row.user_id,
    flowId: row.flow_id ?? null,
    status,
    isTerminal: TERMINAL_STATUSES.has(status),
    totalCostCredits: Number(row.total_cost_credits ?? 0),
    errorSummary: sanitizeErrorSummary(row.error_summary),
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    createdAt: row.created_at ?? null,
  };
}

export class RunHistoryService {
  constructor({ repository = null, finishRetryDelaysMs = DEFAULT_FINISH_RETRY_DELAYS_MS } = {}) {
    this._repo = repository;
    this._finishRetryDelaysMs = Array.isArray(finishRetryDelaysMs)
      ? finishRetryDelaysMs
      : DEFAULT_FINISH_RETRY_DELAYS_MS;
  }

  assertConfigured() {
    this._requireRepository();
  }

  _requireRepository() {
    if (!this._repo) {
      throw new FlowInfrastructureError(
        "Flow history repository port is not configured",
        { code: "FLOW_HISTORY_PORT_UNAVAILABLE", kind: "permanent", statusCode: 500 }
      );
    }
    return this._repo;
  }

  // --- Add ---

  async startRun({
    runId,
    userId,
    flowId = null,
    idempotencyKey = null,
    status = "pending",
    startedAt = null,
    createdAt = null,
  }) {
    const repo = this._requireRepository();
    try {
      await repo.insertRun({
        id: runId,
        userId,
        flowId,
        clientIdempotencyKey: idempotencyKey,
        status,
        startedAt,
        createdAt,
      });
      return { persisted: true, duplicate: false };
    } catch (err) {
      if (String(err?.code) === "23505") {
        return { persisted: false, duplicate: true };
      }
      logger.error({ runId, userId, err }, "FLOW_HISTORY_CREATE_PENDING_FAILED");
      return { persisted: false, duplicate: false };
    }
  }

  // --- Update ---

  async finishRun({
    runId,
    status,
    finalOutput = null,
    nodeSummaries = undefined,
    totalCostCredits = 0,
    errorSummary = null,
    finishedAt,
    clearIdempotencyKey = false,
  }) {
    const repo = this._requireRepository();
    const payload = {
      runId,
      status,
      finalOutput: sanitizeAndCapFinalOutput(finalOutput),
      ...(nodeSummaries !== undefined ? { nodeSummaries: sanitizeNodeSummariesMap(nodeSummaries) } : {}),
      totalCostCredits: Number(totalCostCredits || 0),
      errorSummary: sanitizeErrorSummary(errorSummary),
      finishedAt,
      clearIdempotencyKey: clearIdempotencyKey === true,
    };

    const maxRetries = this._finishRetryDelaysMs.length;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const updated = await repo.finalizeRun(payload);
        if (!updated) {
          logger.error({ runId, status }, "FLOW_HISTORY_FINISH_RUN_NOT_UPDATED");
          return { persisted: false };
        }
        return { persisted: true };
      } catch (err) {
        if (attempt < maxRetries && isTransientFinishError(err)) {
          logger.warn(
            { runId, status, attempt: attempt + 1, maxAttempts: maxRetries + 1, err },
            "FLOW_HISTORY_FINISH_RUN_RETRY"
          );
          await sleepJittered(this._finishRetryDelaysMs[attempt]);
          continue;
        }
        throw err;
      }
    }
    return { persisted: false };
  }

  async markPendingFailedBestEffort({ runId, errorSummary, finishedAt, clearIdempotencyKey = true }) {
    if (!this._repo) return { persisted: false };
    try {
      const updated = await this._repo.finalizeRun({
        runId,
        status: "failed",
        finalOutput: null,
        totalCostCredits: 0,
        errorSummary: sanitizeErrorSummary(errorSummary),
        finishedAt,
        clearIdempotencyKey: clearIdempotencyKey === true,
      });
      return { persisted: Boolean(updated) };
    } catch (err) {
      logger.warn({ runId, err }, "FLOW_HISTORY_COMPENSATION_FAILED");
      return { persisted: false };
    }
  }

  supportsPerRunStuckSweep() {
    return Boolean(
      typeof this._repo?.findStuckRunningRunIds === "function" &&
      typeof this._repo?.markStuckRunById === "function"
    );
  }

  async findStuckRunningRunIds({ cutoffIso, limit = 100 }) {
    const repo = this._requireRepository();
    try {
      const ids = await repo.findStuckRunningRunIds({ cutoffIso, limit });
      return Array.isArray(ids) ? ids : [];
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to find stuck running flow runs", "FLOW_HISTORY_SWEEP_FAILED");
    }
  }

  async markStuckRunById({ runId, cutoffIso, finishedAt, errorSummary }) {
    const repo = this._requireRepository();
    try {
      return Boolean(
        await repo.markStuckRunById({
          runId,
          cutoffIso,
          finishedAt,
          errorSummary: sanitizeErrorSummary(errorSummary),
        })
      );
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to mark stuck flow run as failed", "FLOW_HISTORY_SWEEP_FAILED");
    }
  }

  supportsPendingZombieSweep() {
    return Boolean(
      typeof this._repo?.findStuckPendingRuns === "function" &&
      typeof this._repo?.markStuckPendingById === "function"
    );
  }

  async findStuckPendingRuns({ cutoffIso, limit = 100 }) {
    const repo = this._requireRepository();
    try {
      const rows = await repo.findStuckPendingRuns({ cutoffIso, limit });
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to find stuck pending flow runs", "FLOW_HISTORY_SWEEP_FAILED");
    }
  }

  async markStuckPendingById({ runId, cutoffIso, finishedAt, errorSummary }) {
    const repo = this._requireRepository();
    try {
      return Boolean(
        await repo.markStuckPendingById({
          runId,
          cutoffIso,
          finishedAt,
          errorSummary: sanitizeErrorSummary(errorSummary),
        })
      );
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to mark stuck pending flow run as failed", "FLOW_HISTORY_SWEEP_FAILED");
    }
  }

  async markStuckFailed({ cutoffIso, finishedAt, errorSummary }) {
    const repo = this._requireRepository();
    let res;
    try {
      res = await repo.markStuckRunningAsFailed({
        cutoffIso,
        finishedAt,
        errorSummary: sanitizeErrorSummary(errorSummary),
      });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to mark stuck flow runs as failed", "FLOW_HISTORY_SWEEP_FAILED");
    }
    const runIds = Array.isArray(res?.runIds) ? res.runIds : [];
    return { sweptCount: runIds.length, runIds };
  }

  // --- Read ---

  async getRun({ userId, runId } = {}) {
    const normalizedUserId = normalizeRequiredString(userId, "userId", "FLOW_INVALID_USER_ID");
    const normalizedRunId = normalizeRequiredString(runId, "runId", "FLOW_INVALID_RUN_ID");
    const repo = this._requireRepository();
    let row;
    try {
      row = await repo.findById({ userId: normalizedUserId, runId: normalizedRunId });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to read flow run history", "FLOW_HISTORY_READ_FAILED");
    }
    if (!row) {
      throw new FlowNotFoundError(`Flow run "${normalizedRunId}" not found`, { context: { runId: normalizedRunId } });
    }
    return normalizeRunRowToView(row);
  }

  async listRuns({ userId, cursor = null, limit = 20 } = {}) {
    const normalizedUserId = normalizeRequiredString(userId, "userId", "FLOW_INVALID_USER_ID");
    const repo = this._requireRepository();

    if (cursor !== null && cursor !== undefined && typeof cursor !== "string") {
      throw new FlowValidationError("Invalid pagination cursor.", {
        code: "FLOW_INVALID_CURSOR",
        statusCode: 400,
      });
    }
    if (typeof cursor === "string" && cursor.length === 0) {
      throw new FlowValidationError("Invalid pagination cursor.", {
        code: "FLOW_INVALID_CURSOR",
        statusCode: 400,
      });
    }
    if (limit !== undefined && limit !== null && typeof limit === "string" && limit.trim() === "") {
      throw new FlowValidationError("limit must be an integer between 1 and 100.", {
        code: "FLOW_INVALID_LIMIT",
        statusCode: 400,
      });
    }

    let parsed;
    try {
      parsed = parsePaginationParams(
        { cursor: cursor ?? undefined, limit: limit ?? undefined },
        { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
      );
    } catch (err) {
      throw new FlowValidationError(err?.message || "Invalid pagination parameters", {
        code: err?.code === "invalid_cursor" ? "FLOW_INVALID_CURSOR" : "FLOW_INVALID_LIMIT",
        statusCode: 400,
        context: err?.context || {},
        cause: err,
      });
    }

    let result;
    try {
      result = await repo.listByUser({
        userId: normalizedUserId,
        cursor: parsed.decodedCursor,
        limit: parsed.limit,
      });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to list flow run history", "FLOW_HISTORY_LIST_FAILED");
    }

    return {
      items: (result?.items || []).map(normalizeRunRowToSummary),
      nextCursor: result?.nextCursor ?? null,
      hasMore: Boolean(result?.hasMore),
    };
  }

  async findByIdempotencyKey({ userId, idempotencyKey } = {}) {
    const normalizedUserId = normalizeRequiredString(userId, "userId", "FLOW_INVALID_USER_ID");
    if (idempotencyKey == null) return null;
    const repo = this._requireRepository();
    let row;
    try {
      row = await repo.findByIdempotencyKey({
        userId: normalizedUserId,
        clientIdempotencyKey: idempotencyKey,
      });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to look up flow run by idempotency key", "FLOW_HISTORY_READ_FAILED");
    }
    return row ? normalizeRunRowToView(row) : null;
  }

  // --- Delete ---

  async deleteOldRuns({ olderThan } = {}) {
    const olderThanIso = normalizeOlderThanIso(olderThan);
    const repo = this._requireRepository();
    let res;
    try {
      res = await repo.deleteTerminalOlderThan({ olderThan: olderThanIso });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to delete old flow runs", "FLOW_HISTORY_DELETE_FAILED");
    }
    return { deletedCount: Number(res?.deletedCount || 0) };
  }

  // --- Narrow Write-Only Projection for FlowExecutor ---

  asWriteOnlyPort() {
    const self = this;

    return Object.freeze({
      async startRun({ runId, userId, flowId = null, startedAt, idempotencyKey = null }) {
        if (!self._repo) return { persisted: false };
        try {
          await self._repo.markRunning({
            runId,
            userId,
            flowId,
            startedAt,
            clientIdempotencyKey: idempotencyKey,
          });
          return { persisted: true };
        } catch (err) {
          logger.error({ runId, userId, err }, "FLOW_HISTORY_START_RUN_FAILED");
          return { persisted: false };
        }
      },

      async finishRun(args) {
        if (!self._repo) return { persisted: false };
        try {
          return await self.finishRun(args);
        } catch (err) {
          logger.error({ runId: args?.runId, status: args?.status, err }, "FLOW_HISTORY_FINISH_RUN_FAILED");
          return { persisted: false };
        }
      },
    });
  }
}
