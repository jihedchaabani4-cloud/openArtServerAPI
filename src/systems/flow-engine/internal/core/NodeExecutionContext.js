/**
 * Sealed per-node execution context.
 *
 * Exposes ONLY plain resolved params, run/user/node identity, input items,
 * AbortSignal, timeoutMs, scoped logger, and scoped models & workspace ports.
 * Never exposes history, activeRuns, queue, runData, or DB/Redis clients.
 */
import { createLogger } from "#shared";

const baseLogger = createLogger("flow-engine");

export function createNodeExecutionContext({
  runId,
  userId,
  nodeId,
  params = {},
  inputItems = [],
  inputPorts = null,
  evaluateParam = null,
  signal,
  timeoutMs,
  now = () => Date.now(),
  models = null,
  workspace = null,
  subflow = null,
}) {
  const safeItems = Object.freeze(Array.isArray(inputItems) ? [...inputItems] : []);
  const safePorts = Object.freeze(
    Array.isArray(inputPorts)
      ? inputPorts.map((p) => (p === null ? null : Object.freeze(Array.isArray(p) ? [...p] : [])))
      : [safeItems]
  );
  const safeParams = Object.freeze({ ...(params && typeof params === "object" ? params : {}) });
  const nodeLogger = baseLogger.child({ runId, userId, nodeId });
  const clockNow = typeof now === "function" ? now : () => Date.now();

  return Object.freeze({
    runId,
    userId,
    nodeId,
    params: safeParams,
    signal,
    timeoutMs,
    now: clockNow,
    logger: nodeLogger,
    models: models ?? null,
    workspace: workspace ?? null,
    ...(subflow ? { subflow } : {}),
    evaluateParam(paramKey, itemIndex = 0) {
      if (typeof evaluateParam !== "function") {
        throw new Error(`evaluateParam is not available on node "${nodeId}"`);
      }
      return evaluateParam(paramKey, itemIndex);
    },
    getInputItems(inputIndex) {
      if (inputIndex === undefined) {
        return safeItems;
      }
      return safePorts[inputIndex] ?? Object.freeze([]);
    },
    getInputItem(index = 0, inputIndex) {
      const items = inputIndex === undefined ? safeItems : (safePorts[inputIndex] ?? []);
      return items[index] ?? null;
    },
    getInputPorts() {
      return safePorts;
    },
  });
}
