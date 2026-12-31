/**
 * System 7: Flow Engine — Public Tools Gateway (`#flow-engine/tools`).
 *
 * Transport-agnostic, tools-only Business System (ADR-0021 / ADR-0022).
 * Exposes flat, general capability tools without caller-role buckets:
 *   - Base single-run: `listNodeTypes`, `validateFlow`, `runFlow` (sole execution tool)
 *   - Multi-job Redis queue: `addJob`, `consumeJobs`, `getStatus`
 *   - Run history: `getRun`, `listRuns`, `deleteOldRuns`
 */
import {
  FlowEngineError,
  FlowValidationError,
  FlowForbiddenNodeError,
  FlowNotFoundError,
  FlowExecutionError,
  FlowTimeoutError,
  FlowInfrastructureError,
  isFlowEngineError,
  isTransientFlowError,
} from "../internal/errors.js";
import { NodeRegistry } from "../internal/core/NodeRegistry.js";
import { BUILTIN_NODES } from "../internal/nodes/index.js";
import { SupabaseFlowRunRepository } from "../internal/db/flowRunRepository.js";
import { RedisActiveRunsAdapter } from "../internal/services/ActiveRunsStore.js";
import { RunHistoryService } from "../internal/services/RunHistoryService.js";
import { FlowManagerService } from "../internal/services/FlowManagerService.js";
import { StuckRunSweeperService } from "../internal/services/StuckRunSweeperService.js";
import { BullMQFlowQueueAdapter, createFlowWorkerController } from "../internal/workers/flowWorker.js";

const SYSTEM_CLOCK = Object.freeze({ now: () => Date.now() });

let defaultSystem = null;

function requireDefaultSystem() {
  if (!defaultSystem) {
    throw new FlowInfrastructureError(
      "Flow engine default instance is not configured. Call createFlowEngineSystem({ ..., bindDefault: true }) at boot.",
      { code: "FLOW_ENGINE_NOT_CONFIGURED", kind: "permanent", statusCode: 500 }
    );
  }
  return defaultSystem;
}

export function createFlowEngineSystem(config = {}) {
  const {
    models = null,
    workspace = null,
    queue = undefined,
    activeRuns = undefined,
    history = undefined,
    flowLoader = null,
    clock = SYSTEM_CLOCK,
    extraNodes = [],
    bindDefault = false,
  } = config || {};

  if (!Array.isArray(extraNodes)) {
    throw new FlowInfrastructureError("extraNodes must be an array of node definitions", {
      code: "FLOW_INVALID_NODE_DEFINITION",
      kind: "permanent",
      statusCode: 500,
    });
  }

  if (flowLoader !== null && flowLoader !== undefined && typeof flowLoader !== "function") {
    throw new FlowInfrastructureError("flowLoader must be a function or null", {
      code: "FLOW_INVALID_FLOW_LOADER",
      kind: "permanent",
      statusCode: 500,
    });
  }

  const registry = new NodeRegistry([...BUILTIN_NODES, ...extraNodes]);
  // Lazy production defaults perform zero eager Redis/BullMQ/DB I/O; explicit `null` fails closed cleanly.
  const resolvedQueue = queue === undefined ? new BullMQFlowQueueAdapter() : queue;
  const resolvedActiveRuns = activeRuns === undefined ? new RedisActiveRunsAdapter() : activeRuns;
  const resolvedHistory = history === undefined ? new SupabaseFlowRunRepository() : history;
  const runHistoryService = new RunHistoryService({ repository: resolvedHistory });
  const manager = new FlowManagerService({
    registry,
    queue: resolvedQueue,
    activeRuns: resolvedActiveRuns,
    runHistoryService,
    models,
    workspace,
    flowLoader: flowLoader ?? null,
    clock,
  });
  const sweeper = new StuckRunSweeperService({
    runHistoryService,
    activeRuns: resolvedActiveRuns,
    clock,
  });
  const worker = createFlowWorkerController({
    queue: resolvedQueue,
    activeRuns: resolvedActiveRuns,
    runHistoryService,
    sweeper,
    executeFlow: (args) => manager.runFlow(args),
    clock,
  });

  const handle = Object.freeze({
    listNodeTypes: (args) => manager.listNodeTypes(args),
    validateFlow: (args) => manager.validateFlow(args),
    runFlow: (args) => manager.runFlow(args),
    addJob: (args) => manager.addJob(args),
    consumeJobs: (handlerOrOpts, maybeOpts) => worker.consumeJobs(handlerOrOpts, maybeOpts),
    getStatus: (args) => manager.getStatus(args),
    getRun: (args) => manager.getRun(args),
    listRuns: (args) => manager.listRuns(args),
    deleteOldRuns: (args) => manager.deleteOldRuns(args),
  });

  if (bindDefault === true) {
    defaultSystem = handle;
  }

  return handle;
}

export async function listNodeTypes(args) {
  return requireDefaultSystem().listNodeTypes(args);
}

export async function validateFlow(args) {
  return requireDefaultSystem().validateFlow(args);
}

export async function runFlow(args) {
  return requireDefaultSystem().runFlow(args);
}

export async function addJob(args) {
  return requireDefaultSystem().addJob(args);
}

export async function consumeJobs(handlerOrOpts, maybeOpts) {
  return requireDefaultSystem().consumeJobs(handlerOrOpts, maybeOpts);
}

export async function getStatus(args) {
  return requireDefaultSystem().getStatus(args);
}

export async function getRun(args) {
  return requireDefaultSystem().getRun(args);
}

export async function listRuns(args) {
  return requireDefaultSystem().listRuns(args);
}

export async function deleteOldRuns(args) {
  return requireDefaultSystem().deleteOldRuns(args);
}

export {
  FlowEngineError,
  FlowValidationError,
  FlowForbiddenNodeError,
  FlowNotFoundError,
  FlowExecutionError,
  FlowTimeoutError,
  FlowInfrastructureError,
  isFlowEngineError,
  isTransientFlowError,
};
