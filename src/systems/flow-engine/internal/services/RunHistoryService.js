/**
 * @owns Isolated CRUD and write-only execution persistence for public.flow_runs run history.
 */
import { createLogger } from "#shared";
import { FlowInfrastructureError, FlowNotFoundError } from "../errors.js";

const logger = createLogger("flow-engine");
export const MAX_FINAL_OUTPUT_BYTES = 65_536;

function sanitizeNodeSummary(summary = {}) {
  return {
    status: summary.status === "failed" || summary.status === "skipped" ? summary.status : "completed",
    cost: Number(summary.cost || 0),
    error: summary.error
      ? {
          code: String(summary.error.code || "FLOW_EXECUTION_ERROR"),
          kind: summary.error.kind === "transient" ? "transient" : "permanent",
          message: String(summary.error.message || "Flow execution failed"),
          nodeId: summary.error.nodeId ?? null,
        }
      : null,
    startedAt: summary.startedAt ?? null,
    finishedAt: summary.finishedAt ?? null,
  };
}

function capFinalOutput(finalOutput) {
  if (finalOutput == null) return null;
  const serialized = JSON.stringify(finalOutput);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= MAX_FINAL_OUTPUT_BYTES) {
    return finalOutput;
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
    isTerminal: status === "completed" || status === "failed",
    currentNode: null,
    totalCostCredits: Number(row.total_cost_credits ?? 0),
    finalOutput: row.final_output ?? null,
    nodeSummaries,
    errorSummary: row.error_summary ?? null,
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

  async createPendingRun({ runId, userId, flowId = null, idempotencyKey = null, createdAt }) {
    const repo = this._requireRepository();
    try {
      await repo.insertPending({
        id: runId,
        userId,
        flowId,
        clientIdempotencyKey: idempotencyKey,
        createdAt,
      });
      return { persisted: true };
    } catch (err) {
      logger.error({ runId, userId, err }, "FLOW_HISTORY_CREATE_PENDING_FAILED");
      return { persisted: false };
    }
  }

  async markPendingFailedBestEffort({ runId, errorSummary, finishedAt }) {
    if (!this._repo) return { persisted: false };
    try {
      await this._repo.markFinished({
        runId,
        status: "failed",
        finalOutput: null,
        totalCostCredits: 0,
        errorSummary,
        finishedAt,
      });
      return { persisted: true };
    } catch (err) {
      logger.warn({ runId, err }, "FLOW_HISTORY_COMPENSATION_FAILED");
      return { persisted: false };
    }
  }

  async getRun({ userId, runId }) {
    const repo = this._requireRepository();
    const row = await repo.getByIdForUser({ userId, runId });
    if (!row) {
      throw new FlowNotFoundError(`Flow run "${runId}" not found`, { context: { runId } });
    }
    return normalizeRunRowToView(row);
  }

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
          await repo.recordNodeSummary({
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
          await repo.markFinished({
            runId,
            status,
            finalOutput: capFinalOutput(finalOutput),
            totalCostCredits: Number(totalCostCredits || 0),
            errorSummary,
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
