/**
 * @owns Isolated 4-op CRUD and write-only execution persistence for public.flow_runs run history.
 */
import { createLogger, parsePaginationParams } from "#shared";
import { FlowInfrastructureError, FlowNotFoundError, FlowValidationError } from "../errors.js";

const logger = createLogger("flow-engine");
export const MAX_FINAL_OUTPUT_BYTES = 65_536;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);
const DISALLOWED_PERSISTED_KEYS = new Set([
  "$trigger",
  "prompt",
  "systemPrompt",
  "systemInstruction",
  "input",
  "inputs",
  "params",
  "rawPayload",
]);

function assertNonEmptyString(value, fieldName, code) {
  if (typeof value !== "string" || !value.trim()) {
    throw new FlowValidationError(`${fieldName} must be a non-empty string`, { code });
  }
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

function sanitizeNodeSummary(summary = {}) {
  return {
    status: summary.status === "failed" || summary.status === "skipped" ? summary.status : "completed",
    cost: Number(summary.cost || 0),
    error: sanitizeErrorSummary(summary.error),
    startedAt: summary.startedAt ?? null,
    finishedAt: summary.finishedAt ?? null,
  };
}

function stripDisallowedKeys(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripDisallowedKeys(item, seen));
  }

  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (DISALLOWED_PERSISTED_KEYS.has(key)) continue;
    out[key] = stripDisallowedKeys(child, seen);
  }
  return out;
}

function sanitizeAndCapFinalOutput(finalOutput) {
  if (finalOutput == null) return null;
  const cleaned = stripDisallowedKeys(finalOutput);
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
    nodeSummaries[nodeId] = sanitizeNodeSummary(s);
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
  constructor({ repository = null } = {}) {
    this._repo = repository;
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

  async finishNode({ runId, nodeId, status, cost = 0, error = null, startedAt = null, finishedAt = null }) {
    const repo = this._requireRepository();
    await repo.updateNodeSummary({
      runId,
      nodeId,
      summary: sanitizeNodeSummary({ status, cost, error, startedAt, finishedAt }),
    });
    return { persisted: true };
  }

  async finishRun({
    runId,
    status,
    finalOutput = null,
    totalCostCredits = 0,
    errorSummary = null,
    finishedAt,
    clearIdempotencyKey = false,
  }) {
    const repo = this._requireRepository();
    await repo.finalizeRun({
      runId,
      status,
      finalOutput: sanitizeAndCapFinalOutput(finalOutput),
      totalCostCredits: Number(totalCostCredits || 0),
      errorSummary: sanitizeErrorSummary(errorSummary),
      finishedAt,
      clearIdempotencyKey: clearIdempotencyKey === true,
    });
    return { persisted: true };
  }

  async markPendingFailedBestEffort({ runId, errorSummary, finishedAt, clearIdempotencyKey = true }) {
    if (!this._repo) return { persisted: false };
    try {
      await this._repo.finalizeRun({
        runId,
        status: "failed",
        finalOutput: null,
        totalCostCredits: 0,
        errorSummary: sanitizeErrorSummary(errorSummary),
        finishedAt,
        clearIdempotencyKey: clearIdempotencyKey === true,
      });
      return { persisted: true };
    } catch (err) {
      logger.warn({ runId, err }, "FLOW_HISTORY_COMPENSATION_FAILED");
      return { persisted: false };
    }
  }

  async markStuckFailed({ cutoffIso, finishedAt, errorSummary }) {
    const repo = this._requireRepository();
    const res = await repo.markStuckRunningAsFailed({
      cutoffIso,
      finishedAt,
      errorSummary: sanitizeErrorSummary(errorSummary),
    });
    const runIds = Array.isArray(res?.runIds) ? res.runIds : [];
    return { sweptCount: runIds.length, runIds };
  }

  // --- Read ---

  async getRun({ userId, runId } = {}) {
    assertNonEmptyString(userId, "userId", "FLOW_INVALID_USER_ID");
    assertNonEmptyString(runId, "runId", "FLOW_INVALID_RUN_ID");
    const repo = this._requireRepository();
    const row = await repo.findById({ userId, runId });
    if (!row) {
      throw new FlowNotFoundError(`Flow run "${runId}" not found`, { context: { runId } });
    }
    return normalizeRunRowToView(row);
  }

  async listRuns({ userId, cursor = null, limit = 20 } = {}) {
    assertNonEmptyString(userId, "userId", "FLOW_INVALID_USER_ID");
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

    const result = await repo.listByUser({
      userId,
      cursor: parsed.decodedCursor,
      limit: parsed.limit,
    });

    return {
      items: (result?.items || []).map(normalizeRunRowToSummary),
      nextCursor: result?.nextCursor ?? null,
      hasMore: Boolean(result?.hasMore),
    };
  }

  async findByIdempotencyKey({ userId, idempotencyKey } = {}) {
    assertNonEmptyString(userId, "userId", "FLOW_INVALID_USER_ID");
    if (idempotencyKey == null) return null;
    const repo = this._requireRepository();
    const row = await repo.findByIdempotencyKey({
      userId,
      clientIdempotencyKey: idempotencyKey,
    });
    return row ? normalizeRunRowToView(row) : null;
  }

  // --- Delete ---

  async deleteRun({ userId, runId } = {}) {
    assertNonEmptyString(userId, "userId", "FLOW_INVALID_USER_ID");
    assertNonEmptyString(runId, "runId", "FLOW_INVALID_RUN_ID");
    const repo = this._requireRepository();

    const row = await repo.findById({ userId, runId });
    if (!row) {
      throw new FlowNotFoundError(`Flow run "${runId}" not found`, { context: { runId } });
    }
    if (!TERMINAL_STATUSES.has(row.status)) {
      throw new FlowValidationError(
        `Cannot delete active flow run "${runId}" with status "${row.status}"`,
        { code: "FLOW_RUN_DELETE_ACTIVE_FORBIDDEN", statusCode: 409, context: { runId, status: row.status } }
      );
    }

    const res = await repo.deleteById({ userId, runId });
    if (res?.deleted === true) {
      return { deleted: true, runId };
    }
    throw new FlowValidationError(
      `Flow run "${runId}" could not be deleted because it is no longer terminal`,
      { code: "FLOW_RUN_DELETE_ACTIVE_FORBIDDEN", statusCode: 409, context: { runId } }
    );
  }

  async deleteOldRuns({ olderThan } = {}) {
    const olderThanIso = normalizeOlderThanIso(olderThan);
    const repo = this._requireRepository();
    const res = await repo.deleteTerminalOlderThan({ olderThan: olderThanIso });
    return { deletedCount: Number(res?.deletedCount || 0) };
  }

  // --- Narrow Write-Only Projection for FlowExecutor ---

  asWriteOnlyPort() {
    const getRepo = () => this._repo;

    return Object.freeze({
      async startRun({ runId, userId, flowId = null, startedAt, idempotencyKey = null }) {
        const repo = getRepo();
        if (!repo) return { persisted: false };
        try {
          await repo.markRunning({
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

      async finishNode({ runId, nodeId, status, cost = 0, error = null, startedAt = null, finishedAt = null }) {
        const repo = getRepo();
        if (!repo) return { persisted: false };
        try {
          await repo.updateNodeSummary({
            runId,
            nodeId,
            summary: sanitizeNodeSummary({ status, cost, error, startedAt, finishedAt }),
          });
          return { persisted: true };
        } catch (err) {
          logger.error({ runId, nodeId, err }, "FLOW_HISTORY_FINISH_NODE_FAILED");
          return { persisted: false };
        }
      },

      async finishRun({ runId, status, finalOutput = null, totalCostCredits = 0, errorSummary = null, finishedAt }) {
        const repo = getRepo();
        if (!repo) return { persisted: false };
        try {
          await repo.finalizeRun({
            runId,
            status,
            finalOutput: sanitizeAndCapFinalOutput(finalOutput),
            totalCostCredits: Number(totalCostCredits || 0),
            errorSummary: sanitizeErrorSummary(errorSummary),
            finishedAt,
          });
          return { persisted: true };
        } catch (err) {
          logger.error({ runId, status, err }, "FLOW_HISTORY_FINISH_RUN_FAILED");
          return { persisted: false };
        }
      },
    });
  }
}
