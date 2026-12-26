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
  signal,
  timeoutMs,
  models = null,
  workspace = null,
}) {
  const safeItems = Object.freeze(Array.isArray(inputItems) ? [...inputItems] : []);
  const safeParams = Object.freeze({ ...(params && typeof params === "object" ? params : {}) });
  const nodeLogger = baseLogger.child({ runId, userId, nodeId });

  return Object.freeze({
    runId,
    userId,
    nodeId,
    params: safeParams,
    signal,
    timeoutMs,
    logger: nodeLogger,
    models: models ?? null,
    workspace: workspace ?? null,
    getInputItems() {
      return safeItems;
    },
    getInputItem(index = 0) {
      return safeItems[index] ?? null;
    },
  });
}
