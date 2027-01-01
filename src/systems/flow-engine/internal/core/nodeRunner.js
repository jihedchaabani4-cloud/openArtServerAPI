/**
 * Unified single-path node execution runner for FlowExecutor (Rule R21).
 *
 * Consolidates per-item and batch node execution into ONE cohesive pipeline handling:
 *   - Parameter expression resolution (with `pairedItem` lineage + `rawParamKeys`)
 *   - Strict Zod parameter validation
 *   - Per-node timeout racing clamped to the run deadline
 *   - Configurable transient retry (`retryOnFail`, `maxTries`, `waitBetweenTries`)
 *   - Node-level `onError` (`stopWorkflow`, `continueRegularOutput`, `continueErrorOutput`)
 *   - `executeOnce`, `alwaysOutputData`, universal 0-item guard, and `maxOutputItems`
 *   - Clean extraction of `{ cleanPorts, portLineage }` without leaking `pairedItem` into DTOs
 */
import { createLogger } from "#shared";
import { createNodeExecutionContext } from "./NodeExecutionContext.js";
import {
  DEFAULT_RETRY_MAX_TRIES,
  DEFAULT_RETRY_WAIT_MS,
} from "../schema/flowSchema.js";
import { resolveNodeParams } from "../schema/expressionResolver.js";
import {
  FlowEngineError,
  FlowExecutionError,
  FlowInfrastructureError,
  FlowTimeoutError,
  FlowValidationError,
  serializeFlowError,
} from "../errors.js";
import { assertSafeKey, setOwnProp } from "../schema/objectUtils.js";
import {
  attachNodeIdToError,
  classifyNodeError,
  isRecoverableNodeError,
  isRetryableNodeError,
  sleepWithAbort,
} from "./errorClassifier.js";
import { extractPortsAndLineage, resolvePairedItemJson } from "./pairedItemResolver.js";

const logger = createLogger("flow-engine");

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

function assertOutputCap(nodeId, maxOutputItems, actualCount) {
  if (Number.isInteger(maxOutputItems) && actualCount > maxOutputItems) {
    throw new FlowValidationError(
      `Node "${nodeId}" exceeded maximum output items limit of ${maxOutputItems}`,
      {
        code: "FLOW_SUBFLOW_OUTPUT_LIMIT_EXCEEDED",
        nodeId,
        context: { maxOutputItems, actualCount },
      }
    );
  }
}

export function resolveNodeExecutionMode(nodeDef, node) {
  const rawExecutionMode =
    typeof nodeDef.executionMode === "function"
      ? nodeDef.executionMode(node)
      : (nodeDef.executionMode ?? "perItem");
  if (rawExecutionMode !== "perItem" && rawExecutionMode !== "batch") {
    throw new FlowInfrastructureError(
      `Node "${node.id}" executionMode must resolve to "perItem" or "batch"`,
      {
        code: "FLOW_INVALID_NODE_DEFINITION",
        kind: "permanent",
        statusCode: 500,
        nodeId: node.id,
      }
    );
  }
  return rawExecutionMode;
}

export async function runSingleNode({
  node,
  nodeDef,
  executionMode = undefined,
  inputItems,
  inputPorts,
  inputOrigins,
  primaryInputPort,
  activeTriggerPayload,
  runData,
  nodeExecutions,
  runId,
  userId,
  clock,
  models,
  workspace,
  runController,
  effectiveDeadlineMs,
  currentRunDeadlineIsRunBudget,
  createRunTimeoutError,
  createSubflowPort,
}) {
  const onErrorMode = node.onError || "stopWorkflow";
  const effectiveInputPorts =
    node.executeOnce === true
      ? inputPorts.map((p) => (Array.isArray(p) ? p.slice(0, 1) : null))
      : inputPorts;
  const effectiveInputOrigins =
    node.executeOnce === true
      ? inputOrigins.map((p) => (Array.isArray(p) ? p.slice(0, 1) : null))
      : inputOrigins;
  const effectiveInputItems =
    node.executeOnce === true ? inputItems.slice(0, 1) : inputItems;

  const resolvedExecutionMode = executionMode ?? resolveNodeExecutionMode(nodeDef, node);
  const isPerItemExecution = resolvedExecutionMode === "perItem";

  const hasStaticOutputBounds =
    nodeDef.description?.dynamicOutputs !== true && Array.isArray(nodeDef.description?.outputs);
  const staticStandardPortCount = hasStaticOutputBounds ? nodeDef.description.outputs.length : null;

  const nodeStartClockMs = clock.now();
  const remainingMs = Math.max(1, effectiveDeadlineMs - nodeStartClockMs);
  const rawDefaultTimeout = nodeDef.description?.defaultTimeoutMs;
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

  const makeNodeTimeoutError = (cause = undefined) =>
    nodeDeadlineIsRunBudget
      ? new FlowTimeoutError("Flow run exceeded maximum timeout", {
          code: "FLOW_RUN_TIMEOUT",
          nodeId: node.id,
          ...(cause ? { cause } : {}),
        })
      : new FlowTimeoutError(`Node "${node.id}" timed out after ${nodeTimeoutMs}ms`, {
          code: "FLOW_NODE_TIMEOUT",
          nodeId: node.id,
          ...(cause ? { cause } : {}),
        });

  const onRunAbort = () => {
    const reason = runController.signal.reason;
    const abortErr =
      reason instanceof FlowEngineError
        ? attachNodeIdToError(reason, node.id)
        : createRunTimeoutError(node.id);
    rejectOnAbort(abortErr);
    nodeController.abort(abortErr);
  };

  if (runController.signal.aborted) {
    onRunAbort();
  } else {
    runController.signal.addEventListener("abort", onRunAbort, { once: true });
  }

  if (hasPerNodeTimer) {
    nodeTimer = setTimeout(() => {
      nodeTimedOut = true;
      const timeoutErr = makeNodeTimeoutError();
      rejectOnAbort(timeoutErr);
      nodeController.abort(timeoutErr);
    }, nodeTimeoutMs);
    nodeTimer.unref?.();
  }

  const normalizeCaughtError = (nodeErr) => {
    if (runController.signal.aborted) {
      const reason = runController.signal.reason;
      return reason instanceof FlowEngineError
        ? attachNodeIdToError(reason, node.id)
        : createRunTimeoutError(node.id);
    }
    if (nodeTimedOut) {
      return nodeController.signal.reason instanceof FlowTimeoutError
        ? nodeController.signal.reason
        : makeNodeTimeoutError(nodeErr);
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

  const runWithRetry = async (attemptFn) => {
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        return await attemptFn(attempt);
      } catch (attemptErr) {
        const normalized = normalizeCaughtError(attemptErr);
        const classified = classifyNodeError(normalized, node.id);
        const canRetry =
          attempt < maxTries &&
          !nodeTimedOut &&
          isRetryableNodeError(classified, runController.signal.aborted) &&
          clock.now() + waitBetweenTries < nodeDeadlineMs;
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

  const makeEvalCtx = ({ json, allInputItems, itemIndex, nowMs }) => ({
    trigger: activeTriggerPayload,
    json,
    allInputItems,
    itemIndex,
    nowMs,
    runData,
    nodeId: node.id,
    allowMissingValues: nodeDef.allowMissingExpressionValues === true,
    resolveNodeItemJson: (targetNodeId) =>
      resolvePairedItemJson({
        targetNodeId,
        startInputOrigins: effectiveInputOrigins,
        startInputPort: primaryInputPort,
        startItemIndex: itemIndex,
        nodeExecutions,
        runData,
      }),
  });

  const rawParamKeySet =
    Array.isArray(nodeDef?.rawParamKeys) && nodeDef.rawParamKeys.length > 0
      ? new Set(nodeDef.rawParamKeys)
      : null;

  const invokeUnit = async ({
    rawParams,
    unitInputItems,
    unitInputPorts,
    allInputItems = unitInputItems,
    itemIndex,
    nowMs,
  }) => {
    const resolvedRaw = resolveParamsForNode(
      rawParams,
      nodeDef,
      makeEvalCtx({
        json: unitInputItems[0]?.json,
        allInputItems,
        itemIndex,
        nowMs,
      })
    );
    const parsed = nodeDef.paramsSchema.safeParse(resolvedRaw);
    if (!parsed.success) {
      const first = parsed.error?.issues?.[0];
      throw new FlowValidationError(
        `Invalid parameters for node "${node.id}": ${first?.message || "validation failed"}`,
        { code: "FLOW_NODE_PARAMS_INVALID", nodeId: node.id }
      );
    }

    const evaluateParam = (paramKey, evalItemIndex = itemIndex) => {
      if (typeof paramKey !== "string" || paramKey.length === 0) {
        throw new FlowValidationError("evaluateParam requires a non-empty parameter key", {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId: node.id,
        });
      }
      assertSafeKey(paramKey, {
        nodeId: node.id,
        label: "evaluateParam",
        keyLabel: "parameter key",
      });
      if (rawParamKeySet?.has(paramKey)) {
        throw new FlowValidationError(`Parameter "${paramKey}" is a raw parameter and cannot be evaluated`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId: node.id,
        });
      }
      const outOfBounds =
        !Number.isInteger(evalItemIndex) ||
        evalItemIndex < 0 ||
        evalItemIndex >= allInputItems.length;
      if (outOfBounds) {
        throw new FlowValidationError(`evaluateParam itemIndex ${String(evalItemIndex)} is out of bounds`, {
          code: "FLOW_NODE_PARAMS_INVALID",
          nodeId: node.id,
        });
      }
      const safeRaw = rawParams && typeof rawParams === "object" ? rawParams : {};
      if (!Object.prototype.hasOwnProperty.call(safeRaw, paramKey) || safeRaw[paramKey] === undefined) {
        return undefined;
      }
      const targetItem = allInputItems[evalItemIndex];
      const resolvedSlice = resolveNodeParams(
        { [paramKey]: safeRaw[paramKey] },
        makeEvalCtx({
          json: targetItem?.json,
          allInputItems,
          itemIndex: evalItemIndex,
          nowMs: clock.now(),
        })
      );
      return resolvedSlice[paramKey];
    };

    return runWithRetry(() => {
      const attemptRemainingMs = Math.max(1, nodeDeadlineMs - clock.now());
      const subflowPort =
        typeof nodeDef.subflowRefExtractor === "function"
          ? createSubflowPort({
              callerNodeId: node.id,
              signal: nodeController.signal,
              nodeDeadlineMs,
              nodeDeadlineIsRunBudget,
            })
          : null;

      const ctx = createNodeExecutionContext({
        runId,
        userId,
        nodeId: node.id,
        params: parsed.data,
        inputItems: unitInputItems,
        inputPorts: unitInputPorts,
        evaluateParam,
        signal: nodeController.signal,
        timeoutMs: attemptRemainingMs,
        now: () => clock.now(),
        models,
        workspace,
        subflow: subflowPort,
      });

      const execPromise = Promise.resolve().then(() => nodeDef.execute(ctx));
      execPromise.catch(() => {});
      return Promise.race([execPromise, abortPromise]);
    });
  };

  let cleanPorts = [[]];
  let portLineage = [[]];
  let providerDurationMs = undefined;
  let recoveredErrorSummary = null;
  let routedToErrorPort = false;
  let errorPortIndex = staticStandardPortCount;
  const skippedDueToEmptyItems = effectiveInputItems.length === 0;

  try {
    if (skippedDueToEmptyItems) {
      if (onErrorMode === "continueErrorOutput") {
        errorPortIndex = staticStandardPortCount !== null ? staticStandardPortCount : 1;
        cleanPorts = Array.from({ length: errorPortIndex + 1 }, () => []);
        portLineage = Array.from({ length: errorPortIndex + 1 }, () => []);
      }
    } else if (isPerItemExecution) {
      const aggregatedPorts = [];
      const aggregatedLineage = [];
      const errorItems = [];
      const errorLineage = [];
      let maxStandardPorts = 0;

      const emitRecoveredError = (errItemIndex, serializedErr) => {
        const errItemLineage = [{ item: errItemIndex, input: primaryInputPort }];
        if (onErrorMode === "continueRegularOutput") {
          if (aggregatedPorts.length === 0) {
            aggregatedPorts.push([]);
            aggregatedLineage.push([]);
          }
          assertOutputCap(node.id, nodeDef.maxOutputItems, aggregatedPorts[0].length + 1);
          aggregatedPorts[0].push({ json: { error: serializedErr } });
          aggregatedLineage[0].push(errItemLineage);
        } else if (onErrorMode === "continueErrorOutput") {
          assertOutputCap(node.id, nodeDef.maxOutputItems, errorItems.length + 1);
          errorItems.push({ json: { error: serializedErr } });
          errorLineage.push(errItemLineage);
          routedToErrorPort = true;
        }
      };

      for (let itemIndex = 0; itemIndex < effectiveInputItems.length; itemIndex += 1) {
        const nowBeforeItem = clock.now();
        if (runController.signal.aborted || nowBeforeItem >= effectiveDeadlineMs) {
          const reason = runController.signal.reason;
          if (reason instanceof FlowEngineError) {
            throw attachNodeIdToError(reason, node.id);
          }
          throw createRunTimeoutError(node.id);
        }

        const currentItem = effectiveInputItems[itemIndex];
        let pendingResult = null;

        try {
          if (nodeTimedOut || nowBeforeItem >= nodeDeadlineMs) {
            nodeTimedOut = true;
            throw makeNodeTimeoutError();
          }

          const itemResult = await invokeUnit({
            rawParams: node.params ?? {},
            unitInputItems: [currentItem],
            unitInputPorts: [[currentItem]],
            allInputItems: effectiveInputItems,
            itemIndex,
            nowMs: nowBeforeItem,
          });

          if (typeof itemResult?.providerDurationMs === "number" && Number.isFinite(itemResult.providerDurationMs)) {
            providerDurationMs = (providerDurationMs ?? 0) + itemResult.providerDurationMs;
          }

          pendingResult = extractPortsAndLineage(itemResult?.outputs, {
            defaultItemIndex: itemIndex,
            defaultInputPort: primaryInputPort,
            forceDefaultLineage: true,
          });
        } catch (itemErr) {
          const normalizedErr = normalizeCaughtError(itemErr);
          const classifiedErr = classifyNodeError(normalizedErr, node.id);
          if (
            onErrorMode === "stopWorkflow" ||
            !isRecoverableNodeError(classifiedErr, runController.signal.aborted)
          ) {
            throw normalizedErr;
          }
          const serializedErr = serializeFlowError(classifiedErr, node.id);
          recoveredErrorSummary = serializedErr;
          emitRecoveredError(itemIndex, serializedErr);
          if (nodeTimedOut) {
            for (let rem = itemIndex + 1; rem < effectiveInputItems.length; rem += 1) {
              emitRecoveredError(rem, serializedErr);
            }
            break;
          }
        }

        // Enforce maxOutputItems outside per-item catch so cardinality caps always abort cleanly.
        if (pendingResult !== null) {
          if (pendingResult.cleanPorts.length > maxStandardPorts) {
            maxStandardPorts = pendingResult.cleanPorts.length;
          }
          while (aggregatedPorts.length < pendingResult.cleanPorts.length) {
            aggregatedPorts.push([]);
            aggregatedLineage.push([]);
          }
          for (let p = 0; p < pendingResult.cleanPorts.length; p += 1) {
            assertOutputCap(
              node.id,
              nodeDef.maxOutputItems,
              aggregatedPorts[p].length + pendingResult.cleanPorts[p].length
            );
            aggregatedPorts[p].push(...pendingResult.cleanPorts[p]);
            aggregatedLineage[p].push(...pendingResult.portLineage[p]);
          }
        }
      }

      if (onErrorMode === "continueErrorOutput") {
        errorPortIndex =
          staticStandardPortCount !== null ? staticStandardPortCount : Math.max(1, maxStandardPorts);
        while (aggregatedPorts.length < errorPortIndex) {
          aggregatedPorts.push([]);
          aggregatedLineage.push([]);
        }
        aggregatedPorts[errorPortIndex] = errorItems;
        aggregatedLineage[errorPortIndex] = errorLineage;
      }

      cleanPorts = aggregatedPorts.length > 0 ? aggregatedPorts : [[]];
      portLineage = aggregatedLineage.length > 0 ? aggregatedLineage : [[]];
    } else {
      try {
        const result = await invokeUnit({
          rawParams: node.params ?? {},
          unitInputItems: effectiveInputItems,
          unitInputPorts: effectiveInputPorts,
          allInputItems: effectiveInputItems,
          itemIndex: 0,
          nowMs: clock.now(),
        });

        providerDurationMs =
          typeof result?.providerDurationMs === "number" && Number.isFinite(result.providerDurationMs)
            ? result.providerDurationMs
            : undefined;

        const extracted = extractPortsAndLineage(result?.outputs, {
          defaultItemIndex: null,
          defaultInputPort: primaryInputPort,
        });
        for (let p = 0; p < extracted.cleanPorts.length; p += 1) {
          assertOutputCap(node.id, nodeDef.maxOutputItems, extracted.cleanPorts[p].length);
        }
        cleanPorts = extracted.cleanPorts;
        portLineage = extracted.portLineage;

        if (onErrorMode === "continueErrorOutput") {
          errorPortIndex =
            staticStandardPortCount !== null ? staticStandardPortCount : Math.max(1, cleanPorts.length);
          while (cleanPorts.length < errorPortIndex) {
            cleanPorts.push([]);
            portLineage.push([]);
          }
          cleanPorts[errorPortIndex] = [];
          portLineage[errorPortIndex] = [];
        }
      } catch (nodeErr) {
        const normalizedErr = normalizeCaughtError(nodeErr);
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
          cleanPorts = [[{ json: { error: serializedErr } }]];
          portLineage = [[[{ item: 0, input: primaryInputPort }]]];
        } else if (onErrorMode === "continueErrorOutput") {
          errorPortIndex = staticStandardPortCount !== null ? staticStandardPortCount : 1;
          cleanPorts = Array.from({ length: errorPortIndex }, () => []);
          portLineage = Array.from({ length: errorPortIndex }, () => []);
          cleanPorts[errorPortIndex] = [{ json: { error: serializedErr } }];
          portLineage[errorPortIndex] = [[{ item: 0, input: primaryInputPort }]];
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
      ? Math.min(errorPortIndex, cleanPorts.length)
      : cleanPorts.length;

  let hasAnyStandardOutput = false;
  for (let p = 0; p < standardPortEnd; p += 1) {
    if (Array.isArray(cleanPorts[p]) && cleanPorts[p].length > 0) {
      hasAnyStandardOutput = true;
      break;
    }
  }

  if (node.alwaysOutputData === true && !routedToErrorPort && standardPortEnd > 0 && !hasAnyStandardOutput) {
    cleanPorts[0] = [{ json: {} }];
    portLineage[0] = [null];
  }

  return {
    cleanPorts,
    portLineage,
    standardPortEnd,
    hasAnyStandardOutput,
    providerDurationMs,
    recoveredErrorSummary,
    routedToErrorPort,
    skippedDueToEmptyItems,
  };
}
