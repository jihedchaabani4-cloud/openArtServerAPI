/**
 * @owns Flow run intake, start-time snapshot freezing, queue dispatch, and live-to-history status lookup.
 */
import { randomUUID } from "node:crypto";
import { createLogger, getCleanContext } from "#shared";
import { parseFlowDocument } from "../schema/flowSchema.js";
import {
  FlowForbiddenNodeError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
  serializeFlowError,
} from "../errors.js";

const logger = createLogger("flow-engine");
const LIVE_STATUS_TTL_SECONDS = 3600;

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

function normalizeLiveToView(live) {
  const status = live.status;
  return {
    runId: live.runId,
    userId: live.userId,
    flowId: live.flowId ?? null,
    status,
    isTerminal: status === "completed" || status === "failed",
    currentNode: live.currentNode ?? null,
    totalCostCredits: 0,
    finalOutput: null,
    nodeSummaries: {},
    errorSummary: live.errorSummary ?? null,
    startedAt: live.startedAt ?? null,
    finishedAt: live.finishedAt ?? null,
    createdAt: live.createdAt ?? null,
  };
}

export class FlowManagerService {
  constructor({ registry, queue = null, activeRuns = null, runHistoryService, clock = { now: () => Date.now() } }) {
    this._registry = registry;
    this._queue = queue;
    this._activeRuns = activeRuns;
    this._history = runHistoryService;
    this._clock = clock;
  }

  _requirePortsForStart() {
    if (!this._queue) {
      throw new FlowInfrastructureError("Flow queue port is not configured", {
        code: "FLOW_QUEUE_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    if (!this._activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
    this._history.assertConfigured();
  }

  async startRun({ userId, flow, input = {}, idempotencyKey = null, allowSystemNodes = false } = {}) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (input !== null && (typeof input !== "object" || Array.isArray(input))) {
      throw new FlowValidationError("input must be a plain JSON object", { code: "FLOW_INVALID_INPUT" });
    }

    this._requirePortsForStart();

    const parsedFlow = parseFlowDocument(flow);
    for (const node of parsedFlow.nodes) {
      const def = this._registry.get(node.type, node.typeVersion);
      if (!def) {
        throw new FlowValidationError(`Unknown node type "${node.type}@${node.typeVersion}"`, {
          code: "FLOW_UNKNOWN_NODE_TYPE",
          nodeId: node.id,
        });
      }
      if (def.description.visibility === "system" && allowSystemNodes !== true) {
        throw new FlowForbiddenNodeError(
          `Node "${node.id}" uses system node "${node.type}@${node.typeVersion}" which requires allowSystemNodes: true`,
          { nodeId: node.id }
        );
      }
    }

    const runId = randomUUID();
    const nowIso = new Date(this._clock.now()).toISOString();
    const frozenSnapshot = deepFreeze(structuredClone(parsedFlow));
    const frozenInput = deepFreeze(structuredClone(input ?? {}));

    await this._activeRuns.setLiveStatus(
      runId,
      {
        runId,
        userId,
        flowId: null,
        status: "pending",
        currentNode: null,
        startedAt: null,
        finishedAt: null,
        createdAt: nowIso,
        errorSummary: null,
      },
      LIVE_STATUS_TTL_SECONDS
    );

    await this._history.createPendingRun({
      runId,
      userId,
      flowId: null,
      idempotencyKey: idempotencyKey ?? null,
      createdAt: nowIso,
    });

    try {
      await this._queue.enqueue({
        runId,
        userId,
        flowId: null,
        snapshot: frozenSnapshot,
        input: frozenInput,
        idempotencyKey: idempotencyKey ?? null,
        enqueuedAt: nowIso,
        traceContext: getCleanContext(),
      });
    } catch (err) {
      // Compensate immediately so caller can safely retry without dangling live state.
      try {
        await this._activeRuns.deleteLiveStatus(runId);
      } catch (cleanupErr) {
        logger.warn({ runId, userId, err: cleanupErr }, "FLOW_ENQUEUE_COMPENSATION_LIVE_DELETE_FAILED");
      }

      const enqueueErr = new FlowInfrastructureError("Failed to enqueue flow run", {
        code: "FLOW_ENQUEUE_FAILED",
        kind: "transient",
        statusCode: 503,
        cause: err,
      });

      await this._history.markPendingFailedBestEffort({
        runId,
        errorSummary: serializeFlowError(enqueueErr),
        finishedAt: new Date(this._clock.now()).toISOString(),
      });

      logger.error({ runId, userId, err }, "FLOW_RUN_ENQUEUE_FAILED");
      throw enqueueErr;
    }

    logger.info({ runId, userId }, "FLOW_RUN_ENQUEUED");
    return { runId, status: "pending", deduplicated: false };
  }

  async getStatus({ userId, runId } = {}) {
    if (typeof userId !== "string" || !userId.trim()) {
      throw new FlowValidationError("userId must be a non-empty string", { code: "FLOW_INVALID_USER_ID" });
    }
    if (typeof runId !== "string" || !runId.trim()) {
      throw new FlowValidationError("runId must be a non-empty string", { code: "FLOW_INVALID_RUN_ID" });
    }
    if (!this._activeRuns) {
      throw new FlowInfrastructureError("Flow activeRuns store port is not configured", {
        code: "FLOW_ACTIVE_RUNS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }

    let live = null;
    try {
      live = await this._activeRuns.getLiveStatus(runId);
    } catch (err) {
      logger.warn({ runId, userId, err }, "FLOW_ACTIVE_RUNS_READ_FAILED_FALLBACK_HISTORY");
    }

    if (live) {
      if (live.userId !== userId) {
        throw new FlowNotFoundError(`Flow run "${runId}" not found`, { context: { runId } });
      }
      if (live.status === "completed" || live.status === "failed") {
        // Terminal Redis record exists only when DB finishRun failed transiently; prefer durable history first.
        try {
          return await this._history.getRun({ userId, runId });
        } catch (err) {
          if (err instanceof FlowNotFoundError) {
            return normalizeLiveToView(live);
          }
          logger.warn({ runId, userId, err }, "FLOW_HISTORY_FALLBACK_TO_LIVE_TERMINAL");
          return normalizeLiveToView(live);
        }
      }
      return normalizeLiveToView(live);
    }

    return this._history.getRun({ userId, runId });
  }
}
