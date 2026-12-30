/**
 * Pure per-run Flow Executor (fresh instance per Flow Run).
 *
 * Holds internal WorkflowItem[] runData strictly in Worker RAM and clears 100%
 * in `finally`. Writes lifecycle outcomes strictly through the narrow write-only
 * `history` port (`startRun`, `finishNode`, `finishRun`) and never reads history.
 */
import { randomUUID } from "node:crypto";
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
const MAX_RUN_TIMEOUT_SECONDS = 1800;
const DEFAULT_RUN_TIMEOUT_MS = MAX_RUN_TIMEOUT_SECONDS * 1000;
const NOOP_WRITE_ONLY_HISTORY = Object.freeze({
  startRun: async () => ({ persisted: false }),
  finishNode: async () => ({ persisted: false }),
  finishRun: async () => ({ persisted: false }),
});

const TIMEOUT_ERROR_CODES = new Set([
  "PROVIDER_TIMEOUT",
  "FLOW_TIMEOUT",
  "FLOW_NODE_TIMEOUT",
  "FLOW_RUN_TIMEOUT",
  "TIMEOUT",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_TRANSIENT_ERROR",
  "PROVIDER_REQUEST_ERROR",
  "RESOURCE_EXHAUSTED",
  "UNAVAILABLE",
  "ABORT_ERR",
]);

function classifyNodeError(err, nodeId) {
  if (err instanceof FlowEngineError) {
    return err;
  }

  const rawCode =
    typeof err?.code === "string" && err.code
      ? err.code
      : typeof err?.cause?.code === "string" && err.cause.code
        ? err.cause.code
        : "";
  const status = err?.statusCode ?? err?.status ?? err?.response?.status ?? null;
  const message = err instanceof Error && err.message ? err.message : "Flow node execution failed";

  if (TIMEOUT_ERROR_CODES.has(rawCode) || status === 504 || err?.name === "TimeoutError") {
    return new FlowTimeoutError(message, {
      code: "FLOW_NODE_TIMEOUT",
      nodeId,
      cause: err,
    });
  }

  let isTransient = false;
  if (err?.retryable === false) {
    isTransient = false;
  } else if (err?.retryable === true) {
    isTransient = true;
  } else if (status === 429 || (typeof status === "number" && status >= 500 && status <= 599)) {
    isTransient = true;
  } else if (TRANSIENT_ERROR_CODES.has(rawCode) || err?.name === "AbortError") {
    isTransient = true;
  }

  return new FlowExecutionError(message, {
    code: "FLOW_EXECUTION_ERROR",
    kind: isTransient ? "transient" : "permanent",
    statusCode: isTransient ? 502 : 422,
    nodeId,
    context: {
      ...(rawCode ? { upstreamCode: rawCode } : {}),
      ...(typeof status === "number" ? { upstreamStatus: status } : {}),
    },
    cause: err,
  });
}

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function computeTerminalNodeIds(nodes, connections) {
  const terminals = [];
  const safeConnections = connections && typeof connections === "object" ? connections : {};
  for (const node of nodes) {
    const mainOuts = Object.prototype.hasOwnProperty.call(safeConnections, node.id)
      ? safeConnections[node.id]?.main
      : undefined;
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
  constructor({
    registry,
    models = null,
    workspace = null,
    clock = { now: () => Date.now() },
    history = NOOP_WRITE_ONLY_HISTORY,
    onNodeStart = null,
    shouldStop = null,
  }) {
    this._registry = registry;
    this._models = models;
    this._workspace = workspace;
    this._clock = clock;
    this._history = history || NOOP_WRITE_ONLY_HISTORY;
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
    runId = randomUUID(),
    userId = null,
    flowId = null,
    snapshot,
    input = {},
    allowSystemNodes = false,
    idempotencyKey = null,
    signal = null,
  }) {
    const runData = new Map();
    const portOutputs = new Map();
    const skippedNodes = new Set();
    const nodeSummaries = {};
    const startedMs = this._clock.now();
    const startedAt = new Date(startedMs).toISOString();
    const rawTimeoutSeconds = snapshot?.settings?.timeoutSeconds;
    const boundedTimeoutSeconds =
      typeof rawTimeoutSeconds === "number" && Number.isFinite(rawTimeoutSeconds) && rawTimeoutSeconds > 0
        ? Math.min(rawTimeoutSeconds, MAX_RUN_TIMEOUT_SECONDS)
        : MAX_RUN_TIMEOUT_SECONDS;
    const timeoutMs = boundedTimeoutSeconds * 1000 || DEFAULT_RUN_TIMEOUT_MS;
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

    let orderedNodes = [];
    let currentNodeId = null;
    let currentNodeStartedAt = null;

    try {
      await this._history.startRun({ runId, userId, flowId, status: "running", startedAt, idempotencyKey });
      logger.info({ runId, userId }, "FLOW_RUN_STARTED");

      const nodes = snapshot.nodes || [];
      const connections = snapshot.connections || {};
      const { orderedIds, nodeById, incomingEdges } = computeTopologicalOrder(nodes, connections, {
        registry: this._registry,
      });
      orderedNodes = orderedIds.map((id) => nodeById.get(id));

      for (const node of orderedNodes) {
        currentNodeId = node.id;
        currentNodeStartedAt = new Date(this._clock.now()).toISOString();

        if (this._isStopRequested()) {
          throw new FlowExecutionError("Flow run stop requested", {
            code: "FLOW_STOP_REQUESTED",
            kind: "permanent",
            nodeId: node.id,
          });
        }

        if (runController.signal.aborted || this._clock.now() >= deadlineMs) {
          const reason = runController.signal.reason;
          throw reason instanceof FlowEngineError
            ? reason.nodeId
              ? reason
              : new FlowTimeoutError(reason.message, { code: reason.code, nodeId: node.id, cause: reason })
            : new FlowTimeoutError("Flow run aborted or timed out", { code: "FLOW_RUN_TIMEOUT", nodeId: node.id });
        }

        const edges = incomingEdges.get(node.id) || [];
        let inputPorts = null;
        let inputItems = [];
        const triggerPayload = input && typeof input === "object" ? input : {};

        if (edges.length === 0) {
          inputItems = [{ json: triggerPayload }];
          inputPorts = [inputItems];
        } else {
          let maxInputPort = 0;
          for (const edge of edges) {
            if (edge.inputPort > maxInputPort) maxInputPort = edge.inputPort;
          }
          const collectedPorts = Array.from({ length: maxInputPort + 1 }, () => []);
          let activeEdgeCount = 0;

          for (const edge of edges) {
            const upstreamEntry = portOutputs.get(edge.sourceId);
            const incomingFromPort = Array.isArray(upstreamEntry?.ports?.[edge.outputPort])
              ? upstreamEntry.ports[edge.outputPort]
              : [];
            const edgeInactive =
              skippedNodes.has(edge.sourceId) ||
              (upstreamEntry?.isBranch === true && incomingFromPort.length === 0);

            if (!edgeInactive) {
              activeEdgeCount += 1;
              collectedPorts[edge.inputPort].push(...incomingFromPort);
            }
          }

          if (activeEdgeCount === 0) {
            skippedNodes.add(node.id);
            portOutputs.set(node.id, { isBranch: true, ports: [] });
            runData.set(node.id, []);
            const skippedSummary = {
              status: "skipped",
              cost: 0,
              error: null,
              startedAt: null,
              finishedAt: null,
            };
            setOwnProp(nodeSummaries, node.id, skippedSummary);
            await this._history.finishNode({ runId, nodeId: node.id, ...skippedSummary });
            currentNodeId = null;
            currentNodeStartedAt = null;
            continue;
          }

          inputPorts = collectedPorts;
          inputItems = collectedPorts.find((p) => p.length > 0) || collectedPorts[0] || [];
        }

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

        const resolvedRawParams = resolveNodeParams(node.params ?? {}, {
          trigger: triggerPayload,
          json: inputItems[0]?.json,
          runData,
          nodeId: node.id,
          allowMissingValues: nodeDef.allowMissingExpressionValues === true,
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
        const rawDefaultTimeout = nodeDef.defaultTimeoutMs ?? nodeDef.description?.defaultTimeoutMs;
        const nodeDefaultTimeoutMs =
          typeof rawDefaultTimeout === "number" && Number.isFinite(rawDefaultTimeout) && rawDefaultTimeout > 0
            ? rawDefaultTimeout
            : null;
        const rawParamTimeout = resolvedRawParams?.timeoutMs;
        const paramTimeoutMs =
          typeof rawParamTimeout === "number" && Number.isFinite(rawParamTimeout) && rawParamTimeout > 0
            ? rawParamTimeout
            : null;

        const perNodeLimitMs =
          nodeDefaultTimeoutMs !== null && paramTimeoutMs !== null
            ? Math.min(nodeDefaultTimeoutMs, paramTimeoutMs)
            : (nodeDefaultTimeoutMs ?? paramTimeoutMs);
        const clampedToRunBudget = perNodeLimitMs !== null && remainingMs <= perNodeLimitMs;
        const nodeTimeoutMs = perNodeLimitMs !== null ? Math.min(remainingMs, perNodeLimitMs) : remainingMs;
        const hasPerNodeTimer = perNodeLimitMs !== null;

        const nodeController = new AbortController();
        let nodeTimer = null;
        let nodeTimedOut = false;
        let rejectOnAbort;
        const abortPromise = new Promise((_, reject) => {
          rejectOnAbort = reject;
        });
        abortPromise.catch(() => {});

        const onRunAbort = () => {
          const reason = runController.signal.reason;
          const abortErr =
            reason instanceof FlowEngineError
              ? reason.nodeId
                ? reason
                : new FlowTimeoutError(reason.message, { code: reason.code, nodeId: node.id, cause: reason })
              : new FlowTimeoutError("Flow run aborted or timed out", {
                  code: "FLOW_RUN_TIMEOUT",
                  nodeId: node.id,
                  cause: reason,
                });
          nodeController.abort(abortErr);
          rejectOnAbort(abortErr);
        };

        if (runController.signal.aborted) {
          onRunAbort();
        } else {
          runController.signal.addEventListener("abort", onRunAbort, { once: true });
        }

        if (hasPerNodeTimer) {
          nodeTimer = setTimeout(() => {
            nodeTimedOut = true;
            const timeoutErr = clampedToRunBudget
              ? new FlowTimeoutError("Flow run exceeded maximum timeout", {
                  code: "FLOW_RUN_TIMEOUT",
                  nodeId: node.id,
                })
              : new FlowTimeoutError(`Node "${node.id}" timed out after ${nodeTimeoutMs}ms`, {
                  code: "FLOW_NODE_TIMEOUT",
                  nodeId: node.id,
                });
            nodeController.abort(timeoutErr);
            rejectOnAbort(timeoutErr);
          }, nodeTimeoutMs);
          nodeTimer.unref?.();
        }

        const ctx = createNodeExecutionContext({
          runId,
          userId,
          nodeId: node.id,
          params: parsedParams.data,
          inputItems,
          inputPorts,
          signal: nodeController.signal,
          timeoutMs: nodeTimeoutMs,
          models: this._models,
          workspace: this._workspace,
        });

        const nodeStartPerf = performance.now();
        let result;
        try {
          const execPromise = Promise.resolve().then(() => nodeDef.execute(ctx));
          execPromise.catch(() => {});
          result = await Promise.race([execPromise, abortPromise]);
        } catch (nodeErr) {
          if (runController.signal.aborted && runController.signal.reason instanceof FlowEngineError) {
            const reason = runController.signal.reason;
            throw reason.nodeId
              ? reason
              : new FlowTimeoutError(reason.message, { code: reason.code, nodeId: node.id, cause: nodeErr });
          }
          if (nodeTimedOut) {
            throw nodeController.signal.reason instanceof FlowTimeoutError
              ? nodeController.signal.reason
              : new FlowTimeoutError(
                  clampedToRunBudget
                    ? "Flow run exceeded maximum timeout"
                    : `Node "${node.id}" timed out after ${nodeTimeoutMs}ms`,
                  {
                    code: clampedToRunBudget ? "FLOW_RUN_TIMEOUT" : "FLOW_NODE_TIMEOUT",
                    nodeId: node.id,
                    cause: nodeErr,
                  }
                );
          }
          throw nodeErr;
        } finally {
          if (nodeTimer) clearTimeout(nodeTimer);
          runController.signal.removeEventListener("abort", onRunAbort);
        }

        const durationMs = Math.max(0, Math.round(performance.now() - nodeStartPerf));
        const providerDurationMs =
          typeof result?.providerDurationMs === "number" && Number.isFinite(result.providerDurationMs)
            ? result.providerDurationMs
            : undefined;

        const rawPorts = Array.isArray(result?.outputs)
          ? result.outputs.map((p) => (Array.isArray(p) ? p : []))
          : [[]];
        const isBranch = result?.kind === "branch" || rawPorts.length > 1;
        portOutputs.set(node.id, { isBranch, ports: rawPorts });
        const firstActivePort = rawPorts.find((p) => p.length > 0) || rawPorts[0] || [];
        runData.set(node.id, firstActivePort);

        const nodeFinishedAt = new Date(this._clock.now()).toISOString();
        const summary = {
          status: "completed",
          cost: 0,
          error: null,
          startedAt: currentNodeStartedAt,
          finishedAt: nodeFinishedAt,
        };
        setOwnProp(nodeSummaries, node.id, summary);

        logger.info(
          {
            runId,
            userId,
            nodeId: node.id,
            nodeType: node.type,
            durationMs,
            ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
          },
          "FLOW_NODE_COMPLETED"
        );

        await this._history.finishNode({ runId, nodeId: node.id, ...summary });
        currentNodeId = null;
        currentNodeStartedAt = null;
      }

      const terminalIds = computeTerminalNodeIds(nodes, connections);
      const finalOutput = {};
      for (const tid of terminalIds) {
        const items = runData.get(tid);
        if (Array.isArray(items) && items.length > 0 && items[0]?.json !== undefined) {
          setOwnProp(finalOutput, tid, structuredClone(items[0].json));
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
      const classifiedErr = classifyNodeError(err, currentNodeId);
      const errorSummary = serializeFlowError(classifiedErr, currentNodeId);

      if (currentNodeId) {
        const failedNodeSummary = {
          status: "failed",
          cost: 0,
          error: errorSummary,
          startedAt: currentNodeStartedAt,
          finishedAt,
        };
        setOwnProp(nodeSummaries, currentNodeId, failedNodeSummary);
        await this._history.finishNode({ runId, nodeId: currentNodeId, ...failedNodeSummary });
      }

      for (const remainingNode of orderedNodes) {
        if (!Object.prototype.hasOwnProperty.call(nodeSummaries, remainingNode.id)) {
          const skippedSummary = {
            status: "skipped",
            cost: 0,
            error: null,
            startedAt: null,
            finishedAt: null,
          };
          setOwnProp(nodeSummaries, remainingNode.id, skippedSummary);
          await this._history.finishNode({ runId, nodeId: remainingNode.id, ...skippedSummary });
        }
      }

      const finishRes = await this._history.finishRun({
        runId,
        status: "failed",
        finalOutput: null,
        totalCostCredits: 0,
        errorSummary,
        finishedAt,
      });

      logger.warn(
        { runId, userId, nodeId: currentNodeId, errorCode: errorSummary.code, errorKind: errorSummary.kind },
        "FLOW_RUN_FAILED"
      );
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
      for (const entry of portOutputs.values()) {
        if (Array.isArray(entry?.ports)) {
          for (const port of entry.ports) {
            if (Array.isArray(port)) port.length = 0;
          }
          entry.ports.length = 0;
        }
      }
      portOutputs.clear();
      skippedNodes.clear();

      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
