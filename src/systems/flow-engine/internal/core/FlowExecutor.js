/**
 * Pure per-run Flow Executor (fresh instance per Flow Run).
 *
 * Holds internal WorkflowItem[] runData strictly in Worker RAM and clears 100%
 * in `finally`. Writes lifecycle outcomes strictly through the narrow write-only
 * `history` port (`startRun`, `finishNode`, `finishRun`) and never reads history.
 */
import { createLogger } from "#shared";
import { createNodeExecutionContext } from "./NodeExecutionContext.js";
import { computeTopologicalOrder } from "../schema/flowValidator.js";
import { resolveNodeParams } from "../schema/expressionResolver.js";
import {
  FlowEngineError,
  FlowExecutionError,
  FlowForbiddenNodeError,
  FlowTimeoutError,
  FlowValidationError,
  serializeFlowError,
} from "../errors.js";

const logger = createLogger("flow-engine");
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;

function computeTerminalNodeIds(nodes, connections) {
  const terminals = [];
  for (const node of nodes) {
    const mainOuts = connections?.[node.id]?.main;
    const hasOutgoing =
      Array.isArray(mainOuts) &&
      mainOuts.some((portTargets) => Array.isArray(portTargets) && portTargets.length > 0);
    if (!hasOutgoing) {
      terminals.push(node.id);
    }
  }
  return terminals;
}

export class FlowExecutor {
  constructor({ registry, models = null, clock = { now: () => Date.now() }, history, onNodeStart = null, shouldStop = null }) {
    this._registry = registry;
    this._models = models;
    this._clock = clock;
    this._history = history;
    this._onNodeStart = onNodeStart;
    this._shouldStop = shouldStop;
    this._stopRequested = false;
  }

  requestStop() {
    this._stopRequested = true;
  }

  _isStopRequested() {
    return this._stopRequested || (typeof this._shouldStop === "function" && this._shouldStop() === true);
  }

  async execute({
    runId,
    userId,
    flowId = null,
    snapshot,
    input = {},
    allowSystemNodes = false,
    idempotencyKey = null,
    signal = null,
  }) {
    const runData = new Map();
    const nodeSummaries = {};
    const startedMs = this._clock.now();
    const startedAt = new Date(startedMs).toISOString();
    const timeoutMs = (snapshot?.settings?.timeoutSeconds ?? 1800) * 1000 || DEFAULT_RUN_TIMEOUT_MS;
    const deadlineMs = startedMs + timeoutMs;

    const runController = new AbortController();
    let timeoutTimer = null;
    const onExternalAbort = () => runController.abort(signal.reason);

    if (signal) {
      if (signal.aborted) {
        runController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      runController.abort(new FlowTimeoutError("Flow run exceeded maximum timeout", { code: "FLOW_RUN_TIMEOUT" }));
    }, timeoutMs);
    timeoutTimer.unref?.();

    let currentNodeId = null;
    let currentNodeStartedAt = null;

    try {
      await this._history.startRun({ runId, userId, flowId, status: "running", startedAt, idempotencyKey });
      logger.info({ runId, userId }, "FLOW_RUN_STARTED");

      const nodes = snapshot.nodes || [];
      const connections = snapshot.connections || {};
      const { orderedIds, nodeById, directUpstream } = computeTopologicalOrder(nodes, connections);
      const orderedNodes = orderedIds.map((id) => nodeById.get(id));

      for (const node of orderedNodes) {
        if (this._isStopRequested()) {
          throw new FlowExecutionError("Flow run stop requested", {
            code: "FLOW_STOP_REQUESTED",
            kind: "permanent",
            nodeId: node.id,
          });
        }

        if (runController.signal.aborted) {
          throw runController.signal.reason instanceof FlowEngineError
            ? runController.signal.reason
            : new FlowTimeoutError("Flow run aborted or timed out", { code: "FLOW_RUN_TIMEOUT", nodeId: node.id });
        }

        currentNodeId = node.id;
        currentNodeStartedAt = new Date(this._clock.now()).toISOString();

        if (typeof this._onNodeStart === "function") {
          try {
            await this._onNodeStart(node.id);
          } catch (hookErr) {
            logger.warn({ runId, nodeId: node.id, err: hookErr }, "FLOW_ON_NODE_START_FAILED");
          }
        }

        const nodeDef = this._registry.get(node.type, node.typeVersion);
        if (!nodeDef) {
          throw new FlowValidationError(`Unknown node type "${node.type}@${node.typeVersion}"`, {
            code: "FLOW_UNKNOWN_NODE_TYPE",
            nodeId: node.id,
          });
        }
        if (nodeDef.description.visibility === "system" && allowSystemNodes !== true) {
          throw new FlowForbiddenNodeError(
            `Node "${node.id}" uses system node "${node.type}@${node.typeVersion}" which requires allowSystemNodes: true`,
            { nodeId: node.id }
          );
        }

        const upstreamId = directUpstream.get(node.id) ?? null;
        const triggerPayload = input && typeof input === "object" ? input : {};
        const inputItems = upstreamId ? runData.get(upstreamId) || [] : [{ json: triggerPayload }];

        const resolvedRawParams = resolveNodeParams(node.params ?? {}, {
          trigger: triggerPayload,
          json: inputItems[0]?.json,
          runData,
          nodeId: node.id,
        });

        const parsedParams = nodeDef.paramsSchema.safeParse(resolvedRawParams);
        if (!parsedParams.success) {
          const first = parsedParams.error?.issues?.[0];
          throw new FlowValidationError(
            `Invalid parameters for node "${node.id}": ${first?.message || "validation failed"}`,
            { code: "FLOW_NODE_PARAMS_INVALID", nodeId: node.id }
          );
        }

        const remainingMs = Math.max(1, deadlineMs - this._clock.now());
        const ctx = createNodeExecutionContext({
          runId,
          userId,
          nodeId: node.id,
          params: parsedParams.data,
          inputItems,
          signal: runController.signal,
          timeoutMs: remainingMs,
          models: this._models,
        });

        const result = await nodeDef.execute(ctx);
        const outputItems = Array.isArray(result?.outputs?.[0]) ? result.outputs[0] : [];
        runData.set(node.id, outputItems);

        const nodeFinishedAt = new Date(this._clock.now()).toISOString();
        const summary = {
          status: "completed",
          cost: 0,
          error: null,
          startedAt: currentNodeStartedAt,
          finishedAt: nodeFinishedAt,
        };
        nodeSummaries[node.id] = summary;

        await this._history.finishNode({ runId, nodeId: node.id, ...summary });
        currentNodeId = null;
        currentNodeStartedAt = null;
      }

      const terminalIds = computeTerminalNodeIds(nodes, connections);
      const finalOutput = {};
      for (const tid of terminalIds) {
        const items = runData.get(tid);
        if (Array.isArray(items) && items.length > 0 && items[0]?.json !== undefined) {
          finalOutput[tid] = structuredClone(items[0].json);
        }
      }

      const finishedAt = new Date(this._clock.now()).toISOString();
      const finishRes = await this._history.finishRun({
        runId,
        status: "completed",
        finalOutput,
        totalCostCredits: 0,
        errorSummary: null,
        finishedAt,
      });

      logger.info({ runId, userId, status: "completed" }, "FLOW_RUN_COMPLETED");
      return {
        runId,
        status: "completed",
        finalOutput,
        nodeSummaries,
        errorSummary: null,
        startedAt,
        finishedAt,
        totalCostCredits: 0,
        historyPersisted: Boolean(finishRes?.persisted),
      };
    } catch (err) {
      const finishedAt = new Date(this._clock.now()).toISOString();
      const errorSummary = serializeFlowError(err, currentNodeId);

      if (currentNodeId) {
        const failedNodeSummary = {
          status: "failed",
          cost: 0,
          error: errorSummary,
          startedAt: currentNodeStartedAt,
          finishedAt,
        };
        nodeSummaries[currentNodeId] = failedNodeSummary;
        await this._history.finishNode({ runId, nodeId: currentNodeId, ...failedNodeSummary });
      }

      const finishRes = await this._history.finishRun({
        runId,
        status: "failed",
        finalOutput: null,
        totalCostCredits: 0,
        errorSummary,
        finishedAt,
      });

      logger.warn({ runId, userId, nodeId: currentNodeId, errorCode: errorSummary.code }, "FLOW_RUN_FAILED");
      return {
        runId,
        status: "failed",
        finalOutput: null,
        nodeSummaries,
        errorSummary,
        startedAt,
        finishedAt,
        totalCostCredits: 0,
        historyPersisted: Boolean(finishRes?.persisted),
      };
    } finally {
      // Unconditionally wipe all intermediate node payloads from Worker RAM (ADR-0022).
      for (const items of runData.values()) {
        if (Array.isArray(items)) items.length = 0;
      }
      runData.clear();

      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
