/**
 * Pure per-run n8n-grade Flow Executor (fresh instance per Flow Run, Rule R21).
 *
 * Uses n8n's dynamic execution stack (`nodeExecutionStack` + `waitingExecution`) over
 * deterministic DAG topology, enabling:
 *   - Native branch reconvergence & multi-branch fan-in on every node (zero Merge hacks)
 *   - True `pairedItem` lineage resolution across Filter/Sort/Limit/Split Out/Merge/If/Switch
 *   - Zero per-node Postgres writes during execution (single atomic `finishRun` flush)
 *   - Full Worker RAM hygiene (100% cleared unconditionally in `finally`)
 *   - Isolated child `FlowExecutor` runtime for preloaded RAM sub-flows (ADR-0023)
 */
import { randomUUID } from "node:crypto";
import { createLogger } from "#shared";
import {
  MAX_RUN_NODE_EXECUTIONS,
  MAX_SUBFLOW_DEPTH,
} from "../schema/flowSchema.js";
import { computeTopologicalOrder, validateFlow as validateChildFlow } from "../schema/flowValidator.js";
import {
  FlowEngineError,
  FlowExecutionError,
  FlowForbiddenNodeError,
  FlowNotFoundError,
  FlowTimeoutError,
  FlowValidationError,
  serializeFlowError,
} from "../errors.js";
import {
  assertNoForbiddenKeys,
  deepFreeze,
  isPlainObject,
  setOwnProp,
} from "../schema/objectUtils.js";
import {
  attachNodeIdToError,
  capMessage,
  classifyNodeError,
  scrubChildNodeId,
} from "./errorClassifier.js";
import { runSingleNode } from "./nodeRunner.js";

const logger = createLogger("flow-engine");
const MAX_RUN_TIMEOUT_SECONDS = 1800;
const DEFAULT_RUN_TIMEOUT_MS = MAX_RUN_TIMEOUT_SECONDS * 1000;
const MAX_WORKFLOW_JSON_BYTES = 256 * 1024;
const NOOP_WRITE_ONLY_HISTORY = Object.freeze({
  startRun: async () => ({ persisted: false }),
  finishNode: async () => ({ persisted: false }),
  finishRun: async () => ({ persisted: false }),
});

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

function buildOutgoingEdgesMap(nodes, connections) {
  const outgoing = new Map();
  for (const node of nodes) {
    outgoing.set(node.id, []);
  }
  const safeConnections = connections && typeof connections === "object" ? connections : {};
  for (const [sourceId, channels] of Object.entries(safeConnections)) {
    const mainPorts = channels?.main;
    if (!Array.isArray(mainPorts) || !outgoing.has(sourceId)) continue;
    const list = outgoing.get(sourceId);
    for (let portIndex = 0; portIndex < mainPorts.length; portIndex += 1) {
      const targets = mainPorts[portIndex];
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        if (!target?.node || !outgoing.has(target.node)) continue;
        const inputPort = Number.isInteger(target.index) && target.index >= 0 ? target.index : 0;
        list.push({ outputPort: portIndex, targetId: target.node, inputPort });
      }
    }
  }
  return outgoing;
}

function createEmptyWaitingState(wiredEdges) {
  let maxInputPort = 0;
  const wiredPorts = new Set();
  for (const edge of wiredEdges) {
    wiredPorts.add(edge.inputPort);
    if (edge.inputPort > maxInputPort) maxInputPort = edge.inputPort;
  }
  return {
    ports: Array.from({ length: maxInputPort + 1 }, (_, idx) => (wiredPorts.has(idx) ? [] : null)),
    origins: Array.from({ length: maxInputPort + 1 }, (_, idx) => (wiredPorts.has(idx) ? [] : null)),
    activeDeliveries: 0,
  };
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
          assertNoForbiddenKeys(candidateFlow, {
            nodeId: callerNodeId,
            label: "workflowJson",
            code: "FLOW_SUBFLOW_INVALID_TARGET",
          });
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
    const accumulatedOutputs = new Map();
    const nodeExecutions = new Map();
    const waitingExecution = new Map();
    const nodeExecutionStack = [];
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
      const outgoingEdges = buildOutgoingEdgesMap(nodes, connections);
      const topoIndex = new Map();
      for (let i = 0; i < orderedIds.length; i += 1) {
        topoIndex.set(orderedIds[i], i);
      }
      orderedNodes = orderedIds.map((id) => nodeById.get(id));

      let activeTriggerPayload = input && typeof input === "object" ? input : {};
      let activeInitialItems = Array.isArray(initialItems) ? initialItems : null;

      // Seed n8n-style dynamic execution stack with root nodes (0 incoming connections).
      for (const node of orderedNodes) {
        const edges = incomingEdges.get(node.id) || [];
        if (edges.length === 0) {
          nodeExecutionStack.push({
            nodeId: node.id,
            topo: topoIndex.get(node.id),
            isRoot: true,
            inputPorts: null,
            inputOrigins: null,
          });
        }
      }

      const enqueueDownstream = (sourceId, sourceRunIndex, cleanPorts, isBranch) => {
        const outs = outgoingEdges.get(sourceId) || [];
        for (const edge of outs) {
          const portItems = Array.isArray(cleanPorts[edge.outputPort]) ? cleanPorts[edge.outputPort] : [];
          const portActive = portItems.length > 0 || !isBranch;
          if (!portActive) continue;

          const targetNode = nodeById.get(edge.targetId);
          if (!targetNode) continue;
          const targetDef = this._registry.get(targetNode.type, targetNode.typeVersion);
          const originsForEdge = portItems.map((_, idx) => ({
            sourceId,
            sourceRunIndex,
            sourceOutputPort: edge.outputPort,
            sourceItemIndex: idx,
          }));

          if (targetDef?.allowMultipleInputs === true) {
            let waiting = waitingExecution.get(edge.targetId);
            if (!waiting) {
              waiting = createEmptyWaitingState(incomingEdges.get(edge.targetId) || []);
              waitingExecution.set(edge.targetId, waiting);
            }
            if (Array.isArray(waiting.ports[edge.inputPort])) {
              waiting.ports[edge.inputPort].push(...portItems);
              waiting.origins[edge.inputPort].push(...originsForEdge);
              waiting.activeDeliveries += 1;
            }
          } else {
            nodeExecutionStack.push({
              nodeId: edge.targetId,
              topo: topoIndex.get(edge.targetId),
              isRoot: false,
              inputPorts: [portItems],
              inputOrigins: [originsForEdge],
            });
          }
        }
      };

      const popNextTask = () => {
        let bestStackPos = -1;
        let bestStackTopo = Infinity;
        for (let i = 0; i < nodeExecutionStack.length; i += 1) {
          if (nodeExecutionStack[i].topo < bestStackTopo) {
            bestStackTopo = nodeExecutionStack[i].topo;
            bestStackPos = i;
          }
        }

        let bestWaitingId = null;
        let bestWaitingTopo = Infinity;
        for (const waitingId of waitingExecution.keys()) {
          const t = topoIndex.get(waitingId);
          if (t < bestWaitingTopo) {
            bestWaitingTopo = t;
            bestWaitingId = waitingId;
          }
        }

        if (bestWaitingId !== null && bestWaitingTopo < bestStackTopo) {
          const waiting = waitingExecution.get(bestWaitingId);
          waitingExecution.delete(bestWaitingId);
          return {
            nodeId: bestWaitingId,
            topo: bestWaitingTopo,
            isRoot: false,
            inputPorts: waiting.ports,
            inputOrigins: waiting.origins,
          };
        }

        if (bestStackPos >= 0) {
          return nodeExecutionStack.splice(bestStackPos, 1)[0];
        }

        return null;
      };

      let task;
      while ((task = popNextTask()) !== null) {
        const node = nodeById.get(task.nodeId);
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
            throw attachNodeIdToError(reason, node.id);
          }
          throw createRunTimeoutError(node.id);
        }

        let inputPorts;
        let inputOrigins;
        let inputItems;
        let primaryInputPort = 0;

        if (task.isRoot) {
          if (Array.isArray(activeInitialItems)) {
            inputItems = activeInitialItems.map((it) => ({
              json: it?.json !== undefined ? structuredClone(it.json) : {},
            }));
          } else {
            inputItems = [{ json: activeTriggerPayload }];
          }
          inputPorts = [inputItems];
          inputOrigins = [inputItems.map(() => null)];
        } else {
          inputPorts = task.inputPorts;
          inputOrigins = task.inputOrigins;
          const nonEmptyPortIdx = inputPorts.findIndex((p) => Array.isArray(p) && p.length > 0);
          if (nonEmptyPortIdx >= 0) {
            primaryInputPort = nonEmptyPortIdx;
            inputItems = inputPorts[nonEmptyPortIdx];
          } else {
            const firstWiredIdx = inputPorts.findIndex((p) => Array.isArray(p));
            primaryInputPort = firstWiredIdx >= 0 ? firstWiredIdx : 0;
            inputItems = firstWiredIdx >= 0 ? inputPorts[firstWiredIdx] : [];
          }
        }

        if (typeof this._onNodeStart === "function") {
          try {
            await this._onNodeStart(node.id);
          } catch (hookErr) {
            logger.warn({ runId, nodeId: node.id, err: hookErr }, "FLOW_ON_NODE_START_FAILED");
          }
          if (this._isStopRequested()) {
            throw new FlowExecutionError("Flow run stop requested", {
              code: "FLOW_STOP_REQUESTED",
              kind: "permanent",
              nodeId: node.id,
            });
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

        let runsList = nodeExecutions.get(node.id);
        if (!runsList) {
          runsList = [];
          nodeExecutions.set(node.id, runsList);
        }
        const runIndex = runsList.length;

        if (node.disabled === true) {
          const passThrough = inputItems.map((it) => ({
            json: it?.json !== undefined ? structuredClone(it.json) : {},
          }));
          const passLineage = passThrough.map((_, idx) => [{ item: idx, input: primaryInputPort }]);
          runsList.push({
            nodeId: node.id,
            runIndex,
            inputOrigins,
            outputPorts: [passThrough],
            outputLineage: [passLineage],
          });
          runData.set(node.id, passThrough);
          const acc = accumulatedOutputs.get(node.id) || [];
          acc.push(...passThrough);
          accumulatedOutputs.set(node.id, acc);

          if (terminalSet.has(node.id) && passThrough.length > 0) {
            lastActiveTerminalNodeId = node.id;
          }
          if (!Object.prototype.hasOwnProperty.call(nodeSummaries, node.id)) {
            setOwnProp(nodeSummaries, node.id, {
              status: "skipped",
              cost: 0,
              error: null,
              startedAt: null,
              finishedAt: null,
            });
          }
          enqueueDownstream(node.id, runIndex, [passThrough], true);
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

        const nodeStartPerf = performance.now();
        const stepOutcome = await runSingleNode({
          node,
          nodeDef,
          inputItems,
          inputPorts,
          inputOrigins,
          primaryInputPort,
          activeTriggerPayload,
          runData,
          nodeExecutions,
          runId,
          userId,
          clock: this._clock,
          models: this._models,
          workspace: this._workspace,
          runController,
          effectiveDeadlineMs,
          currentRunDeadlineIsRunBudget,
          createRunTimeoutError,
          isStopRequested: () => this._isStopRequested(),
          createSubflowPort: ({ callerNodeId, signal: childSig, nodeDeadlineMs, nodeDeadlineIsRunBudget }) =>
            this._createSubflowPort({
              runId,
              userId,
              callerNodeId,
              signal: childSig,
              nodeDeadlineMs,
              nodeDeadlineIsRunBudget,
              depth,
              stepBudget,
              preloadedSubflows,
            }),
        });

        const {
          cleanPorts,
          portLineage,
          isBranch,
          standardPortEnd,
          hasAnyStandardOutput,
          providerDurationMs,
          recoveredErrorSummary,
          routedToErrorPort,
          skippedDueToEmptyItems,
        } = stepOutcome;

        const durationMs = Math.max(0, Math.round(performance.now() - nodeStartPerf));
        runsList.push({
          nodeId: node.id,
          runIndex,
          inputOrigins,
          outputPorts: cleanPorts,
          outputLineage: portLineage,
        });

        const standardFlattened = [];
        for (let p = 0; p < standardPortEnd; p += 1) {
          if (Array.isArray(cleanPorts[p]) && cleanPorts[p].length > 0) {
            standardFlattened.push(...cleanPorts[p]);
          }
        }
        const runOutputItems =
          standardFlattened.length > 0 ? standardFlattened : standardPortEnd > 0 ? (cleanPorts[0] || []) : [];
        runData.set(node.id, runOutputItems);

        const acc = accumulatedOutputs.get(node.id) || [];
        acc.push(...runOutputItems);
        accumulatedOutputs.set(node.id, acc);

        if (
          nodeDef.updatesTriggerPayload === true &&
          !routedToErrorPort &&
          !skippedDueToEmptyItems &&
          Array.isArray(cleanPorts[0]) &&
          cleanPorts[0].length > 0 &&
          isPlainObject(cleanPorts[0][0]?.json)
        ) {
          activeTriggerPayload = deepFreeze(structuredClone(cleanPorts[0][0].json));
          if (Array.isArray(activeInitialItems)) {
            activeInitialItems = cleanPorts[0].map((it) => ({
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
        const existingSummary = Object.prototype.hasOwnProperty.call(nodeSummaries, node.id)
          ? nodeSummaries[node.id]
          : null;
        const summary = {
          status: "completed",
          cost: (existingSummary?.cost || 0) + 0,
          error: recoveredErrorSummary ?? existingSummary?.error ?? null,
          startedAt: existingSummary?.startedAt ?? currentNodeStartedAt,
          finishedAt: nodeFinishedAt,
        };
        setOwnProp(nodeSummaries, node.id, summary);

        logger.info(
          {
            runId,
            userId,
            nodeId: node.id,
            nodeType: node.type,
            runIndex,
            durationMs,
            ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
            ...(isSubflow ? { isSubflow: true, subflowDepth: depth } : {}),
          },
          "FLOW_NODE_COMPLETED"
        );

        enqueueDownstream(node.id, runIndex, cleanPorts, isBranch);
        currentNodeId = null;
        currentNodeStartedAt = null;
      }

      // Mark any unvisited nodes (on inactive branches) as skipped strictly in RAM.
      for (const node of orderedNodes) {
        if (!Object.prototype.hasOwnProperty.call(nodeSummaries, node.id)) {
          setOwnProp(nodeSummaries, node.id, {
            status: "skipped",
            cost: 0,
            error: null,
            startedAt: null,
            finishedAt: null,
          });
        }
      }

      if (isSubflow) {
        const subflowOutputItems = lastActiveTerminalNodeId
          ? structuredClone(accumulatedOutputs.get(lastActiveTerminalNodeId) || [])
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
        const items = accumulatedOutputs.get(tid);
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
        nodeSummaries,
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
        setOwnProp(nodeSummaries, currentNodeId, {
          status: "failed",
          cost: 0,
          error: errorSummary,
          startedAt: currentNodeStartedAt,
          finishedAt,
        });
      }

      for (const remainingNode of orderedNodes) {
        if (!Object.prototype.hasOwnProperty.call(nodeSummaries, remainingNode.id)) {
          setOwnProp(nodeSummaries, remainingNode.id, {
            status: "skipped",
            cost: 0,
            error: null,
            startedAt: null,
            finishedAt: null,
          });
        }
      }

      const finishRes = await this._history.finishRun({
        runId,
        status: "failed",
        finalOutput: null,
        nodeSummaries,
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
      // Unconditionally wipe all intermediate node payloads and lineage from Worker RAM (ADR-0022/0024).
      for (const items of runData.values()) {
        if (Array.isArray(items)) items.length = 0;
      }
      runData.clear();
      for (const items of accumulatedOutputs.values()) {
        if (Array.isArray(items)) items.length = 0;
      }
      accumulatedOutputs.clear();
      for (const runs of nodeExecutions.values()) {
        if (Array.isArray(runs)) {
          for (const rec of runs) {
            if (Array.isArray(rec.outputPorts)) {
              for (const port of rec.outputPorts) {
                if (Array.isArray(port)) port.length = 0;
              }
              rec.outputPorts.length = 0;
            }
            if (Array.isArray(rec.outputLineage)) rec.outputLineage.length = 0;
            if (Array.isArray(rec.inputOrigins)) rec.inputOrigins.length = 0;
          }
          runs.length = 0;
        }
      }
      nodeExecutions.clear();
      waitingExecution.clear();
      nodeExecutionStack.length = 0;

      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
