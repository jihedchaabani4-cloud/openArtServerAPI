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
import {
  DEFAULT_RETRY_MAX_TRIES,
  DEFAULT_RETRY_WAIT_MS,
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_RUN_NODE_EXECUTIONS,
  MAX_SUBFLOW_DEPTH,
} from "../schema/flowSchema.js";
import { computeTopologicalOrder, validateFlow as validateChildFlow } from "../schema/flowValidator.js";
import { resolveNodeParams } from "../schema/expressionResolver.js";
import {
  FlowEngineError,
  FlowExecutionError,
  FlowForbiddenNodeError,
  FlowNotFoundError,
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

const UNRECOVERABLE_ON_ERROR_CODES = new Set([
  "FLOW_FORBIDDEN_NODE",
  "FLOW_STOP_REQUESTED",
  "FLOW_RUN_TIMEOUT",
  "FLOW_UNKNOWN_NODE_TYPE",
  "FLOW_EXECUTION_BUDGET_EXCEEDED",
  "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
]);

const MAX_SUBFLOW_ERROR_MESSAGE_LENGTH = 512;
const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoForbiddenPrototypeKeys(value, callerNodeId, visited = new Set()) {
  if (value === null || typeof value !== "object") return;
  if (visited.has(value)) return;
  visited.add(value);
  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(ownKey)) {
      throw new FlowValidationError(
        `workflowJson contains forbidden prototype key "${ownKey}"`,
        {
          code: "FLOW_SUBFLOW_INVALID_TARGET",
          nodeId: callerNodeId,
          context: { key: ownKey },
        }
      );
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenPrototypeKeys(item, callerNodeId, visited);
    }
  } else if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      assertNoForbiddenPrototypeKeys(child, callerNodeId, visited);
    }
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scrubChildNodeId(rawMessage, childNodeId) {
  let msg =
    typeof rawMessage === "string" && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : "Subflow execution failed";
  if (typeof childNodeId === "string" && childNodeId.length > 0) {
    const escaped = escapeRegExp(childNodeId);
    msg = msg
      .replace(new RegExp(`Node\\s+["']${escaped}["']`, "g"), "Subflow step")
      .replace(new RegExp(`["']${escaped}["']`, "g"), "<subflow-node>")
      .replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g"), "<subflow-node>");
  }
  return msg;
}

function capMessage(msg, maxLen = MAX_SUBFLOW_ERROR_MESSAGE_LENGTH) {
  if (msg.length <= maxLen) return msg;
  return `${msg.slice(0, maxLen - 3)}...`;
}

function resolveParamsForNode(rawParams, nodeDef, evalCtx) {
  const safeParams = rawParams && typeof rawParams === "object" ? rawParams : {};
  const rawKeys =
    Array.isArray(nodeDef?.rawParamKeys) && nodeDef.rawParamKeys.length > 0
      ? new Set(nodeDef.rawParamKeys)
      : null;
  if (!rawKeys) {
    return resolveNodeParams(safeParams, evalCtx);
  }
  const toResolve = {};
  for (const [k, v] of Object.entries(safeParams)) {
    if (!rawKeys.has(k)) {
      setOwnProp(toResolve, k, v);
    }
  }
  const resolved = resolveNodeParams(toResolve, evalCtx);
  for (const k of rawKeys) {
    if (Object.prototype.hasOwnProperty.call(safeParams, k)) {
      const rawVal = safeParams[k];
      setOwnProp(
        resolved,
        k,
        rawVal !== null && typeof rawVal === "object" ? structuredClone(rawVal) : rawVal
      );
    }
  }
  return resolved;
}

function isRecoverableNodeError(classifiedErr, runSignalAborted) {
  if (runSignalAborted) return false;
  if (classifiedErr instanceof FlowForbiddenNodeError) return false;
  if (UNRECOVERABLE_ON_ERROR_CODES.has(classifiedErr?.code)) return false;
  return true;
}

function isRetryableNodeError(classifiedErr, runSignalAborted) {
  if (!isRecoverableNodeError(classifiedErr, runSignalAborted)) return false;
  if (classifiedErr?.code === "FLOW_STOPPED_WITH_ERROR" || classifiedErr?.code === "FLOW_SUBFLOW_INPUT_INVALID") {
    return false;
  }
  return classifiedErr?.kind === "transient";
}

function sleepWithAbort(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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

  _createSubflowPort({
    runId,
    userId,
    callerNodeId,
    signal,
    nodeDeadlineMs,
    nodeDeadlineIsRunBudget,
    depth,
    stepBudget,
    preloadedSubflows,
  }) {
    const self = this;

    return Object.freeze({
      async run({ workflowId, workflowJson, input, items } = {}) {
        const hasWorkflowId = workflowId !== undefined && workflowId !== null;
        const hasWorkflowJson = workflowJson !== undefined && workflowJson !== null;

        if (hasWorkflowId === hasWorkflowJson) {
          throw new FlowValidationError(
            "Subflow execution requires exactly one of workflowId or workflowJson",
            {
              code: "FLOW_SUBFLOW_INVALID_TARGET",
              nodeId: callerNodeId,
            }
          );
        }

        const childDepth = depth + 1;
        if (childDepth > MAX_SUBFLOW_DEPTH) {
          throw new FlowValidationError(
            `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
            {
              code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
              nodeId: callerNodeId,
              context: { maxDepth: MAX_SUBFLOW_DEPTH, depth: childDepth },
            }
          );
        }

        let childFlow;
        let childTrust;
        let childAllowSystemNodes;
        let subflowTarget;

        if (hasWorkflowId) {
          if (typeof workflowId !== "string" || workflowId.trim().length === 0) {
            throw new FlowValidationError("Subflow workflowId must be a non-empty string", {
              code: "FLOW_SUBFLOW_INVALID_TARGET",
              nodeId: callerNodeId,
            });
          }
          const normalizedId = workflowId.trim();
          const byId = preloadedSubflows?.byId;
          if (!byId || !Object.prototype.hasOwnProperty.call(byId, normalizedId)) {
            throw new FlowNotFoundError(`Preloaded subflow "${normalizedId}" not found`, {
              code: "FLOW_SUBFLOW_NOT_FOUND",
              nodeId: callerNodeId,
              context: { workflowId: normalizedId },
            });
          }
          const entry = byId[normalizedId];
          childFlow = entry.flow;
          childTrust = entry.trust === "platform" ? "platform" : "user";
          childAllowSystemNodes = childTrust === "platform";
          subflowTarget = normalizedId;
        } else {
          let candidateFlow = workflowJson;
          if (typeof workflowJson === "string") {
            const byteLen = Buffer.byteLength(workflowJson, "utf8");
            if (byteLen > MAX_WORKFLOW_JSON_BYTES) {
              throw new FlowValidationError(
                `workflowJson exceeds maximum allowed size of ${MAX_WORKFLOW_JSON_BYTES} UTF-8 bytes`,
                {
                  code: "FLOW_SUBFLOW_INVALID_TARGET",
                  nodeId: callerNodeId,
                  context: { maxBytes: MAX_WORKFLOW_JSON_BYTES, actualBytes: byteLen },
                }
              );
            }
            try {
              candidateFlow = JSON.parse(workflowJson);
            } catch (parseErr) {
              throw new FlowValidationError("Invalid workflowJson string: failed to parse JSON", {
                code: "FLOW_SUBFLOW_INVALID_TARGET",
                nodeId: callerNodeId,
                cause: parseErr,
              });
            }
          }
          if (!isPlainObject(candidateFlow)) {
            throw new FlowValidationError(
              "workflowJson must be a plain FlowDocument object or JSON string",
              {
                code: "FLOW_SUBFLOW_INVALID_TARGET",
                nodeId: callerNodeId,
              }
            );
          }
          // Prototype-key scan runs OUTSIDE JSON.parse's try/catch so security errors are never masked.
          assertNoForbiddenPrototypeKeys(candidateFlow, callerNodeId);
          let validatedChild;
          try {
            validatedChild = validateChildFlow(candidateFlow, {
              registry: self._registry,
              allowSystemNodes: false,
            });
          } catch (childValErr) {
            if (childValErr instanceof FlowForbiddenNodeError) {
              throw new FlowForbiddenNodeError("Subflow attempted to execute a forbidden system node", {
                code: "FLOW_FORBIDDEN_NODE",
                nodeId: callerNodeId,
              });
            }
            if (childValErr instanceof FlowEngineError) {
              throw new FlowValidationError(
                `Invalid inline subflow: ${scrubChildNodeId(childValErr.message, childValErr.nodeId)}`,
                {
                  code: childValErr.code,
                  nodeId: callerNodeId,
                }
              );
            }
            throw childValErr;
          }
          childFlow = validatedChild.flow;
          childTrust = "user";
          childAllowSystemNodes = false;
          subflowTarget = "inline";
        }

        let childTriggerInput;
        let childInitialItems;
        if (items !== undefined && items !== null) {
          if (!Array.isArray(items)) {
            throw new FlowValidationError("Subflow items must be an array", {
              code: "FLOW_INVALID_INPUT",
              nodeId: callerNodeId,
            });
          }
          childInitialItems = items.map((it) => ({
            json: it?.json !== undefined ? structuredClone(it.json) : {},
          }));
          childTriggerInput = isPlainObject(childInitialItems[0]?.json)
            ? structuredClone(childInitialItems[0].json)
            : {};
        } else {
          const rawInput = input === undefined ? {} : input;
          if (!isPlainObject(rawInput)) {
            throw new FlowValidationError("Subflow input must be a plain JSON object", {
              code: "FLOW_INVALID_INPUT",
              nodeId: callerNodeId,
            });
          }
          childTriggerInput = structuredClone(rawInput);
          childInitialItems = [{ json: structuredClone(rawInput) }];
        }

        const childExecutor = new FlowExecutor({
          registry: self._registry,
          models: self._models,
          workspace: self._workspace,
          clock: self._clock,
          history: NOOP_WRITE_ONLY_HISTORY,
          onNodeStart: null,
          shouldStop: () => self._isStopRequested(),
        });

        const childResult = await childExecutor.execute({
          runId,
          userId,
          flowId: null,
          snapshot: childFlow,
          preloadedSubflows,
          input: deepFreeze(childTriggerInput),
          initialItems: deepFreeze(childInitialItems),
          allowSystemNodes: childAllowSystemNodes,
          signal,
          depth: childDepth,
          stepBudget,
          deadlineMs: nodeDeadlineMs,
          deadlineIsRunBudget: nodeDeadlineIsRunBudget,
          isSubflow: true,
        });

        if (childResult.status === "failed") {
          const childErr = childResult.errorSummary || {
            code: "FLOW_EXECUTION_ERROR",
            kind: "permanent",
            message: "Subflow execution failed",
            nodeId: null,
          };

          logger.warn(
            {
              runId,
              userId,
              parentNodeId: callerNodeId,
              subflowTarget,
              subflowDepth: childDepth,
              childNodeId: childErr.nodeId ?? null,
              childErrorCode: childErr.code ?? "FLOW_EXECUTION_ERROR",
              childErrorKind: childErr.kind ?? "permanent",
              childErrorMessage: childErr.message ?? "Subflow execution failed",
            },
            "FLOW_SUBFLOW_EXECUTION_FAILED"
          );

          if (childErr.code === "FLOW_RUN_TIMEOUT") {
            throw new FlowTimeoutError("Flow run exceeded maximum timeout", {
              code: "FLOW_RUN_TIMEOUT",
              nodeId: callerNodeId,
            });
          }
          if (childErr.code === "FLOW_STOP_REQUESTED") {
            throw new FlowExecutionError("Flow run stop requested", {
              code: "FLOW_STOP_REQUESTED",
              kind: "permanent",
              nodeId: callerNodeId,
            });
          }
          if (childErr.code === "FLOW_FORBIDDEN_NODE") {
            throw new FlowForbiddenNodeError("Subflow attempted to execute a forbidden system node", {
              code: "FLOW_FORBIDDEN_NODE",
              nodeId: callerNodeId,
            });
          }
          if (childErr.code === "FLOW_EXECUTION_BUDGET_EXCEEDED") {
            throw new FlowExecutionError(
              `Flow run exceeded maximum execution budget of ${stepBudget.max} node steps`,
              {
                code: "FLOW_EXECUTION_BUDGET_EXCEEDED",
                kind: "permanent",
                statusCode: 422,
                nodeId: callerNodeId,
              }
            );
          }

          const kind = childErr.kind === "transient" ? "transient" : "permanent";
          const statusCode = kind === "transient" ? 502 : 422;
          const scrubbed = scrubChildNodeId(childErr.message, childErr.nodeId);
          const isCallerFacingChildError =
            childErr.code === "FLOW_STOPPED_WITH_ERROR" ||
            childErr.code === "FLOW_SUBFLOW_INPUT_INVALID";
          const message =
            childTrust === "platform" && !isCallerFacingChildError
              ? capMessage(`Subflow "${subflowTarget}" failed (${childErr.code || "FLOW_EXECUTION_ERROR"})`)
              : capMessage(`Subflow "${subflowTarget}" failed: ${scrubbed}`);

          throw new FlowExecutionError(message, {
            code: "FLOW_SUBFLOW_FAILED",
            kind,
            statusCode,
            nodeId: callerNodeId,
          });
        }

        return Array.isArray(childResult.outputItems) ? childResult.outputItems : [];
      },
    });
  }

  async execute({
    runId = randomUUID(),
    userId = null,
    flowId = null,
    snapshot,
    preloadedSubflows = null,
    input = {},
    initialItems = null,
    allowSystemNodes = false,
    idempotencyKey = null,
    signal = null,
    depth = 0,
    stepBudget = { count: 0, max: MAX_RUN_NODE_EXECUTIONS },
    deadlineMs = null,
    deadlineIsRunBudget = true,
    isSubflow = false,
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
    const ownTimeoutMs = boundedTimeoutSeconds * 1000 || DEFAULT_RUN_TIMEOUT_MS;
    const ownDeadlineMs = startedMs + ownTimeoutMs;
    const clampedToParentBudget = deadlineMs != null && deadlineMs <= ownDeadlineMs;
    const effectiveDeadlineMs = deadlineMs != null ? Math.min(ownDeadlineMs, deadlineMs) : ownDeadlineMs;
    const effectiveTimeoutMs = Math.max(1, effectiveDeadlineMs - startedMs);
    const currentRunDeadlineIsRunBudget = isSubflow
      ? clampedToParentBudget && deadlineIsRunBudget === true
      : true;

    const createRunTimeoutError = (nodeId = null) =>
      isSubflow && !currentRunDeadlineIsRunBudget
        ? new FlowTimeoutError("Subflow exceeded its configured timeout", {
            code: "FLOW_NODE_TIMEOUT",
            nodeId,
          })
        : new FlowTimeoutError("Flow run exceeded maximum timeout", {
            code: "FLOW_RUN_TIMEOUT",
            nodeId,
          });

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

    if (effectiveDeadlineMs <= startedMs) {
      if (!runController.signal.aborted) {
        runController.abort(createRunTimeoutError());
      }
    } else {
      timeoutTimer = setTimeout(() => {
        runController.abort(createRunTimeoutError());
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();
    }

    let orderedNodes = [];
    let currentNodeId = null;
    let currentNodeStartedAt = null;

    try {
      await this._history.startRun({ runId, userId, flowId, status: "running", startedAt, idempotencyKey });
      logger.info(
        { runId, userId, ...(isSubflow ? { isSubflow: true, subflowDepth: depth } : {}) },
        "FLOW_RUN_STARTED"
      );

      const nodes = snapshot.nodes || [];
      const connections = snapshot.connections || {};
      const terminalIds = computeTerminalNodeIds(nodes, connections);
      const terminalSet = new Set(terminalIds);
      let lastActiveTerminalNodeId = null;

      const { orderedIds, nodeById, incomingEdges } = computeTopologicalOrder(nodes, connections, {
        registry: this._registry,
      });
      orderedNodes = orderedIds.map((id) => nodeById.get(id));
      let activeTriggerPayload = input && typeof input === "object" ? input : {};
      let activeInitialItems = Array.isArray(initialItems) ? initialItems : null;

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

        if (runController.signal.aborted || this._clock.now() >= effectiveDeadlineMs) {
          const reason = runController.signal.reason;
          if (reason instanceof FlowEngineError) {
            throw reason.nodeId
              ? reason
              : new FlowTimeoutError(reason.message, { code: reason.code, nodeId: node.id, cause: reason });
          }
          throw createRunTimeoutError(node.id);
        }

        const edges = incomingEdges.get(node.id) || [];
        let inputPorts = null;
        let inputItems = [];

        if (edges.length === 0) {
          if (Array.isArray(activeInitialItems)) {
            inputItems = activeInitialItems.map((it) => ({
              json: it?.json !== undefined ? structuredClone(it.json) : {},
            }));
          } else {
            inputItems = [{ json: activeTriggerPayload }];
          }
          inputPorts = [inputItems];
        } else {
          let maxInputPort = 0;
          const wiredInputPorts = new Set();
          for (const edge of edges) {
            wiredInputPorts.add(edge.inputPort);
            if (edge.inputPort > maxInputPort) maxInputPort = edge.inputPort;
          }
          const collectedPorts = Array.from({ length: maxInputPort + 1 }, (_, idx) =>
            wiredInputPorts.has(idx) ? [] : null
          );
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
          inputItems =
            collectedPorts.find((p) => Array.isArray(p) && p.length > 0) ||
            collectedPorts.find((p) => Array.isArray(p)) ||
            [];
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

        if (node.disabled === true) {
          const passThrough = inputItems.map((it) => ({
            json: it?.json !== undefined ? structuredClone(it.json) : {},
          }));
          portOutputs.set(node.id, { isBranch: true, ports: [passThrough] });
          runData.set(node.id, passThrough);
          if (terminalSet.has(node.id) && passThrough.length > 0) {
            lastActiveTerminalNodeId = node.id;
          }
          const disabledSummary = {
            status: "skipped",
            cost: 0,
            error: null,
            startedAt: null,
            finishedAt: null,
          };
          setOwnProp(nodeSummaries, node.id, disabledSummary);
          await this._history.finishNode({ runId, nodeId: node.id, ...disabledSummary });
          currentNodeId = null;
          currentNodeStartedAt = null;
          continue;
        }

        stepBudget.count += 1;
        if (stepBudget.count > stepBudget.max) {
          throw new FlowExecutionError(
            `Flow run exceeded maximum execution budget of ${stepBudget.max} node steps`,
            {
              code: "FLOW_EXECUTION_BUDGET_EXCEEDED",
              kind: "permanent",
              statusCode: 422,
              nodeId: node.id,
              context: { maxSteps: stepBudget.max, executedSteps: stepBudget.count },
            }
          );
        }

        const onErrorMode = node.onError || "stopWorkflow";
        const effectiveInputItems =
          node.executeOnce === true && inputItems.length > 1 ? [inputItems[0]] : inputItems;
        const effectiveInputPorts =
          node.executeOnce === true && inputItems.length > 1 ? [effectiveInputItems] : inputPorts;
        const wantsPerItem =
          typeof nodeDef.isPerItem === "function"
            ? nodeDef.isPerItem(node) === true
            : nodeDef.runPerItem === true;
        const isPerItemExecution =
          node.executeOnce !== true && wantsPerItem && effectiveInputItems.length > 1;
        const hasStaticOutputBounds =
          nodeDef.description?.dynamicOutputs !== true && Array.isArray(nodeDef.description?.outputs);
        const staticStandardPortCount = hasStaticOutputBounds ? nodeDef.description.outputs.length : null;

        const nodeStartClockMs = this._clock.now();
        const remainingMs = Math.max(1, effectiveDeadlineMs - nodeStartClockMs);
        const rawDefaultTimeout = nodeDef.defaultTimeoutMs ?? nodeDef.description?.defaultTimeoutMs;
        const nodeDefaultTimeoutMs =
          typeof rawDefaultTimeout === "number" && Number.isFinite(rawDefaultTimeout) && rawDefaultTimeout > 0
            ? rawDefaultTimeout
            : null;
        const rawParamTimeout = node.params?.timeoutMs;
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
        const nodeDeadlineMs = Math.min(effectiveDeadlineMs, nodeStartClockMs + nodeTimeoutMs);
        const nodeDeadlineIsRunBudget =
          (!hasPerNodeTimer || clampedToRunBudget) && currentRunDeadlineIsRunBudget;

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
              : createRunTimeoutError(node.id);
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
            const timeoutErr =
              clampedToRunBudget && currentRunDeadlineIsRunBudget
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

        const normalizeNodeCaughtError = (nodeErr) => {
          if (runController.signal.aborted && runController.signal.reason instanceof FlowEngineError) {
            const reason = runController.signal.reason;
            return reason.nodeId
              ? reason
              : new FlowTimeoutError(reason.message, { code: reason.code, nodeId: node.id, cause: nodeErr });
          }
          if (nodeTimedOut) {
            return nodeController.signal.reason instanceof FlowTimeoutError
              ? nodeController.signal.reason
              : new FlowTimeoutError(
                  clampedToRunBudget && currentRunDeadlineIsRunBudget
                    ? "Flow run exceeded maximum timeout"
                    : `Node "${node.id}" timed out after ${nodeTimeoutMs}ms`,
                  {
                    code: clampedToRunBudget && currentRunDeadlineIsRunBudget ? "FLOW_RUN_TIMEOUT" : "FLOW_NODE_TIMEOUT",
                    nodeId: node.id,
                    cause: nodeErr,
                  }
                );
          }
          return nodeErr;
        };

        const nodeRetryMeta = nodeDef.description?.retry;
        const retryEnabled =
          node.retryOnFail !== undefined
            ? node.retryOnFail === true
            : nodeRetryMeta?.retryOnFail === true;
        const maxTries = retryEnabled
          ? (node.maxTries ?? nodeRetryMeta?.maxTries ?? DEFAULT_RETRY_MAX_TRIES)
          : 1;
        const waitBetweenTries = retryEnabled
          ? (node.waitBetweenTries ?? nodeRetryMeta?.waitBetweenTries ?? DEFAULT_RETRY_WAIT_MS)
          : 0;

        const runWithNodeRetry = async (attemptFn) => {
          let attempt = 0;
          while (true) {
            attempt += 1;
            try {
              return await attemptFn(attempt);
            } catch (attemptErr) {
              const normalized = normalizeNodeCaughtError(attemptErr);
              const classified = classifyNodeError(normalized, node.id);
              const canRetry =
                attempt < maxTries &&
                !nodeTimedOut &&
                !this._isStopRequested() &&
                isRetryableNodeError(classified, runController.signal.aborted) &&
                this._clock.now() + waitBetweenTries < nodeDeadlineMs;
              if (!canRetry) {
                throw attemptErr;
              }
              logger.warn(
                {
                  runId,
                  userId,
                  nodeId: node.id,
                  nodeType: node.type,
                  attempt,
                  maxTries,
                  waitBetweenTries,
                  errorCode: classified.code,
                },
                "FLOW_NODE_RETRY"
              );
              await sleepWithAbort(waitBetweenTries, nodeController.signal);
            }
          }
        };

        const nodeStartPerf = performance.now();
        let rawPorts = [[]];
        let isBranch = false;
        let providerDurationMs = undefined;
        let recoveredErrorSummary = null;
        let routedToErrorPort = false;
        let errorPortIndex = staticStandardPortCount;
        const skippedDueToEmptyItems =
          nodeDef.skipOnEmptyItems === true && effectiveInputItems.length === 0;

        try {
          if (skippedDueToEmptyItems) {
            rawPorts = [[]];
            isBranch = true;
            if (onErrorMode === "continueErrorOutput") {
              errorPortIndex = staticStandardPortCount !== null ? staticStandardPortCount : 1;
              rawPorts = Array.from({ length: errorPortIndex + 1 }, () => []);
            }
          } else if (isPerItemExecution) {
            const aggregatedPorts = [];
            const errorItems = [];
            let maxStandardPorts = 0;

            for (let itemIndex = 0; itemIndex < effectiveInputItems.length; itemIndex += 1) {
              if (this._isStopRequested()) {
                throw new FlowExecutionError("Flow run stop requested", {
                  code: "FLOW_STOP_REQUESTED",
                  kind: "permanent",
                  nodeId: node.id,
                });
              }

              if (runController.signal.aborted || this._clock.now() >= effectiveDeadlineMs) {
                const reason = runController.signal.reason;
                if (reason instanceof FlowEngineError) {
                  throw reason.nodeId
                    ? reason
                    : new FlowTimeoutError(reason.message, {
                        code: reason.code,
                        nodeId: node.id,
                        cause: reason,
                      });
                }
                throw createRunTimeoutError(node.id);
              }

              const currentItem = effectiveInputItems[itemIndex];
              let pendingItemPorts = null;
              try {
                const nowBeforeItem = this._clock.now();
                if (nodeTimedOut || nowBeforeItem >= nodeDeadlineMs) {
                  nodeTimedOut = true;
                  throw new FlowTimeoutError(
                    clampedToRunBudget && currentRunDeadlineIsRunBudget
                      ? "Flow run exceeded maximum timeout"
                      : `Node "${node.id}" timed out after ${nodeTimeoutMs}ms`,
                    {
                      code:
                        clampedToRunBudget && currentRunDeadlineIsRunBudget
                          ? "FLOW_RUN_TIMEOUT"
                          : "FLOW_NODE_TIMEOUT",
                      nodeId: node.id,
                    }
                  );
                }

                const itemResolvedRawParams = resolveParamsForNode(node.params ?? {}, nodeDef, {
                  trigger: activeTriggerPayload,
                  json: currentItem?.json,
                  allInputItems: effectiveInputItems,
                  itemIndex,
                  nowMs: nowBeforeItem,
                  runData,
                  nodeId: node.id,
                  allowMissingValues: nodeDef.allowMissingExpressionValues === true,
                });

                const itemParsedParams = nodeDef.paramsSchema.safeParse(itemResolvedRawParams);
                if (!itemParsedParams.success) {
                  const first = itemParsedParams.error?.issues?.[0];
                  throw new FlowValidationError(
                    `Invalid parameters for node "${node.id}": ${first?.message || "validation failed"}`,
                    { code: "FLOW_NODE_PARAMS_INVALID", nodeId: node.id }
                  );
                }

                const itemResult = await runWithNodeRetry(() => {
                  const attemptRemainingMs = Math.max(1, nodeDeadlineMs - this._clock.now());
                  const itemSubflow =
                    nodeDef.usesSubflow === true
                      ? this._createSubflowPort({
                          runId,
                          userId,
                          callerNodeId: node.id,
                          signal: nodeController.signal,
                          nodeDeadlineMs,
                          nodeDeadlineIsRunBudget,
                          depth,
                          stepBudget,
                          preloadedSubflows,
                        })
                      : null;

                  const itemCtx = createNodeExecutionContext({
                    runId,
                    userId,
                    nodeId: node.id,
                    params: itemParsedParams.data,
                    inputItems: [currentItem],
                    inputPorts: [[currentItem]],
                    signal: nodeController.signal,
                    timeoutMs: attemptRemainingMs,
                    models: this._models,
                    workspace: this._workspace,
                    subflow: itemSubflow,
                  });

                  const execPromise = Promise.resolve().then(() => nodeDef.execute(itemCtx));
                  execPromise.catch(() => {});
                  return Promise.race([execPromise, abortPromise]);
                });

                if (
                  typeof itemResult?.providerDurationMs === "number" &&
                  Number.isFinite(itemResult.providerDurationMs)
                ) {
                  providerDurationMs = (providerDurationMs ?? 0) + itemResult.providerDurationMs;
                }

                pendingItemPorts = Array.isArray(itemResult?.outputs)
                  ? itemResult.outputs.map((p) => (Array.isArray(p) ? p : []))
                  : [[]];
                if (itemResult?.kind === "branch" || pendingItemPorts.length > 1) {
                  isBranch = true;
                }
              } catch (itemErr) {
                const normalizedErr = normalizeNodeCaughtError(itemErr);
                const classifiedErr = classifyNodeError(normalizedErr, node.id);
                if (
                  onErrorMode === "stopWorkflow" ||
                  !isRecoverableNodeError(classifiedErr, runController.signal.aborted)
                ) {
                  throw normalizedErr;
                }
                const serializedErr = serializeFlowError(classifiedErr, node.id);
                recoveredErrorSummary = serializedErr;
                if (onErrorMode === "continueRegularOutput") {
                  if (aggregatedPorts.length === 0) {
                    aggregatedPorts.push([]);
                  }
                  if (
                    Number.isInteger(nodeDef.maxOutputItems) &&
                    aggregatedPorts[0].length + 1 > nodeDef.maxOutputItems
                  ) {
                    throw new FlowValidationError(
                      `Node "${node.id}" exceeded maximum output items limit of ${nodeDef.maxOutputItems}`,
                      {
                        code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
                        nodeId: node.id,
                        context: {
                          maxOutputItems: nodeDef.maxOutputItems,
                          actualCount: aggregatedPorts[0].length + 1,
                        },
                      }
                    );
                  }
                  aggregatedPorts[0].push({ json: { error: serializedErr } });
                } else if (onErrorMode === "continueErrorOutput") {
                  if (
                    Number.isInteger(nodeDef.maxOutputItems) &&
                    errorItems.length + 1 > nodeDef.maxOutputItems
                  ) {
                    throw new FlowValidationError(
                      `Node "${node.id}" exceeded maximum output items limit of ${nodeDef.maxOutputItems}`,
                      {
                        code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
                        nodeId: node.id,
                        context: {
                          maxOutputItems: nodeDef.maxOutputItems,
                          actualCount: errorItems.length + 1,
                        },
                      }
                    );
                  }
                  errorItems.push({ json: { error: serializedErr } });
                  routedToErrorPort = true;
                }
                if (nodeTimedOut) {
                  break;
                }
              }

              // Enforce maxOutputItems outside per-item catch so cardinality caps always abort cleanly.
              if (pendingItemPorts !== null) {
                if (pendingItemPorts.length > maxStandardPorts) {
                  maxStandardPorts = pendingItemPorts.length;
                }
                while (aggregatedPorts.length < pendingItemPorts.length) {
                  aggregatedPorts.push([]);
                }
                for (let p = 0; p < pendingItemPorts.length; p += 1) {
                  if (
                    Number.isInteger(nodeDef.maxOutputItems) &&
                    aggregatedPorts[p].length + pendingItemPorts[p].length > nodeDef.maxOutputItems
                  ) {
                    throw new FlowValidationError(
                      `Node "${node.id}" exceeded maximum output items limit of ${nodeDef.maxOutputItems}`,
                      {
                        code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
                        nodeId: node.id,
                        context: {
                          maxOutputItems: nodeDef.maxOutputItems,
                          actualCount: aggregatedPorts[p].length + pendingItemPorts[p].length,
                        },
                      }
                    );
                  }
                  aggregatedPorts[p].push(...pendingItemPorts[p]);
                }
                if (aggregatedPorts.length > 1) {
                  isBranch = true;
                }
              }
            }

            if (onErrorMode === "continueErrorOutput") {
              errorPortIndex =
                staticStandardPortCount !== null ? staticStandardPortCount : Math.max(1, maxStandardPorts);
              while (aggregatedPorts.length < errorPortIndex) {
                aggregatedPorts.push([]);
              }
              aggregatedPorts[errorPortIndex] = errorItems;
              isBranch = true;
            }
            rawPorts = aggregatedPorts.length > 0 ? aggregatedPorts : [[]];
          } else {
            try {
              const batchParamKey =
                typeof nodeDef.mapBatchInputsParam === "string" &&
                effectiveInputItems.length > 1 &&
                node.params &&
                Object.prototype.hasOwnProperty.call(node.params, nodeDef.mapBatchInputsParam) &&
                node.params[nodeDef.mapBatchInputsParam] !== undefined
                  ? nodeDef.mapBatchInputsParam
                  : null;

              let batchInputItems = effectiveInputItems;
              let batchInputPorts = effectiveInputPorts;
              let paramsToResolve = node.params ?? {};

              if (batchParamKey) {
                const rawBatchParam = node.params[batchParamKey];
                const mappedItems = [];
                for (let bi = 0; bi < effectiveInputItems.length; bi += 1) {
                  const resolvedSlice = resolveNodeParams(
                    { [batchParamKey]: rawBatchParam },
                    {
                      trigger: activeTriggerPayload,
                      json: effectiveInputItems[bi]?.json,
                      allInputItems: effectiveInputItems,
                      itemIndex: bi,
                      nowMs: this._clock.now(),
                      runData,
                      nodeId: node.id,
                      allowMissingValues: nodeDef.allowMissingExpressionValues === true,
                    }
                  );
                  const mappedVal = resolvedSlice[batchParamKey];
                  const validatedVal =
                    typeof nodeDef.validateMappedBatchInput === "function"
                      ? nodeDef.validateMappedBatchInput(mappedVal, node.id)
                      : mappedVal;
                  mappedItems.push({ json: validatedVal });
                }
                batchInputItems = mappedItems;
                batchInputPorts = [mappedItems];
                paramsToResolve = {};
                for (const [k, v] of Object.entries(node.params)) {
                  if (k !== batchParamKey) {
                    setOwnProp(paramsToResolve, k, v);
                  }
                }
              }

              const resolvedRawParams = resolveParamsForNode(paramsToResolve, nodeDef, {
                trigger: activeTriggerPayload,
                json: batchInputItems[0]?.json,
                allInputItems: batchInputItems,
                itemIndex: 0,
                nowMs: this._clock.now(),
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

              const result = await runWithNodeRetry(() => {
                const attemptRemainingMs = Math.max(1, nodeDeadlineMs - this._clock.now());
                const nodeSubflow =
                  nodeDef.usesSubflow === true
                    ? this._createSubflowPort({
                        runId,
                        userId,
                        callerNodeId: node.id,
                        signal: nodeController.signal,
                        nodeDeadlineMs,
                        nodeDeadlineIsRunBudget,
                        depth,
                        stepBudget,
                        preloadedSubflows,
                      })
                    : null;

                const ctx = createNodeExecutionContext({
                  runId,
                  userId,
                  nodeId: node.id,
                  params: parsedParams.data,
                  inputItems: batchInputItems,
                  inputPorts: batchInputPorts,
                  signal: nodeController.signal,
                  timeoutMs: attemptRemainingMs,
                  models: this._models,
                  workspace: this._workspace,
                  subflow: nodeSubflow,
                });

                const execPromise = Promise.resolve().then(() => nodeDef.execute(ctx));
                execPromise.catch(() => {});
                return Promise.race([execPromise, abortPromise]);
              });

              providerDurationMs =
                typeof result?.providerDurationMs === "number" && Number.isFinite(result.providerDurationMs)
                  ? result.providerDurationMs
                  : undefined;

              rawPorts = Array.isArray(result?.outputs)
                ? result.outputs.map((p) => (Array.isArray(p) ? p : []))
                : [[]];
              if (Number.isInteger(nodeDef.maxOutputItems)) {
                for (let p = 0; p < rawPorts.length; p += 1) {
                  if (rawPorts[p].length > nodeDef.maxOutputItems) {
                    throw new FlowValidationError(
                      `Node "${node.id}" exceeded maximum output items limit of ${nodeDef.maxOutputItems}`,
                      {
                        code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
                        nodeId: node.id,
                        context: {
                          maxOutputItems: nodeDef.maxOutputItems,
                          actualCount: rawPorts[p].length,
                        },
                      }
                    );
                  }
                }
              }
              isBranch = result?.kind === "branch" || rawPorts.length > 1;

              if (onErrorMode === "continueErrorOutput") {
                errorPortIndex =
                  staticStandardPortCount !== null ? staticStandardPortCount : Math.max(1, rawPorts.length);
                while (rawPorts.length < errorPortIndex) {
                  rawPorts.push([]);
                }
                rawPorts[errorPortIndex] = [];
                isBranch = true;
              }
            } catch (nodeErr) {
              const normalizedErr = normalizeNodeCaughtError(nodeErr);
              const classifiedErr = classifyNodeError(normalizedErr, node.id);
              if (
                onErrorMode === "stopWorkflow" ||
                !isRecoverableNodeError(classifiedErr, runController.signal.aborted)
              ) {
                throw normalizedErr;
              }
              const serializedErr = serializeFlowError(classifiedErr, node.id);
              recoveredErrorSummary = serializedErr;
              if (onErrorMode === "continueRegularOutput") {
                rawPorts = [[{ json: { error: serializedErr } }]];
                isBranch = false;
              } else if (onErrorMode === "continueErrorOutput") {
                errorPortIndex = staticStandardPortCount !== null ? staticStandardPortCount : 1;
                rawPorts = Array.from({ length: errorPortIndex }, () => []);
                rawPorts[errorPortIndex] = [{ json: { error: serializedErr } }];
                isBranch = true;
                routedToErrorPort = true;
              }
            }
          }
        } finally {
          if (nodeTimer) clearTimeout(nodeTimer);
          runController.signal.removeEventListener("abort", onRunAbort);
        }

        const standardPortEnd =
          onErrorMode === "continueErrorOutput" && typeof errorPortIndex === "number"
            ? Math.min(errorPortIndex, rawPorts.length)
            : rawPorts.length;

        let hasAnyStandardOutput = false;
        for (let p = 0; p < standardPortEnd; p += 1) {
          if (Array.isArray(rawPorts[p]) && rawPorts[p].length > 0) {
            hasAnyStandardOutput = true;
            break;
          }
        }

        if (node.alwaysOutputData === true && !routedToErrorPort && standardPortEnd > 0 && !hasAnyStandardOutput) {
          rawPorts[0] = [{ json: {} }];
        }

        const durationMs = Math.max(0, Math.round(performance.now() - nodeStartPerf));
        portOutputs.set(node.id, { isBranch, ports: rawPorts });

        const standardFlattened = [];
        for (let p = 0; p < standardPortEnd; p += 1) {
          if (Array.isArray(rawPorts[p]) && rawPorts[p].length > 0) {
            standardFlattened.push(...rawPorts[p]);
          }
        }
        runData.set(
          node.id,
          standardFlattened.length > 0 ? standardFlattened : standardPortEnd > 0 ? (rawPorts[0] || []) : []
        );

        if (
          nodeDef.updatesTriggerPayload === true &&
          !routedToErrorPort &&
          !skippedDueToEmptyItems &&
          Array.isArray(rawPorts[0]) &&
          rawPorts[0].length > 0 &&
          isPlainObject(rawPorts[0][0]?.json)
        ) {
          activeTriggerPayload = deepFreeze(structuredClone(rawPorts[0][0].json));
          if (Array.isArray(activeInitialItems)) {
            activeInitialItems = rawPorts[0].map((it) => ({
              json: it?.json !== undefined ? structuredClone(it.json) : {},
            }));
          }
        }

        if (
          terminalSet.has(node.id) &&
          (!skippedDueToEmptyItems || hasAnyStandardOutput || node.alwaysOutputData === true)
        ) {
          lastActiveTerminalNodeId = node.id;
        }

        const nodeFinishedAt = new Date(this._clock.now()).toISOString();
        const summary = {
          status: "completed",
          cost: 0,
          error: recoveredErrorSummary,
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
            ...(isSubflow ? { isSubflow: true, subflowDepth: depth } : {}),
          },
          "FLOW_NODE_COMPLETED"
        );

        await this._history.finishNode({ runId, nodeId: node.id, ...summary });
        currentNodeId = null;
        currentNodeStartedAt = null;
      }

      if (isSubflow) {
        const subflowOutputItems = lastActiveTerminalNodeId
          ? structuredClone(runData.get(lastActiveTerminalNodeId) || [])
          : [];
        const finishedAt = new Date(this._clock.now()).toISOString();
        logger.info(
          { runId, userId, status: "completed", isSubflow: true, subflowDepth: depth },
          "FLOW_RUN_COMPLETED"
        );
        return {
          runId,
          status: "completed",
          outputItems: subflowOutputItems,
          errorSummary: null,
          startedAt,
          finishedAt,
        };
      }

      const finalOutput = {};
      for (const tid of terminalIds) {
        const items = runData.get(tid);
        if (Array.isArray(items) && items.length === 1 && items[0]?.json !== undefined) {
          setOwnProp(finalOutput, tid, structuredClone(items[0].json));
        } else if (Array.isArray(items) && items.length > 1) {
          setOwnProp(
            finalOutput,
            tid,
            items.map((it) => (it?.json !== undefined ? structuredClone(it.json) : null))
          );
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
        {
          runId,
          userId,
          nodeId: currentNodeId,
          errorCode: errorSummary.code,
          errorKind: errorSummary.kind,
          ...(isSubflow ? { isSubflow: true, subflowDepth: depth } : {}),
        },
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
