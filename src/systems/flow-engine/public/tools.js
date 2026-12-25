/**
 * System 7: Flow Engine — Public Tools Gateway (`#flow-engine/tools`).
 *
 * Transport-agnostic, tools-only Business System (ADR-0021 / ADR-0022).
 * Zero Express routers, zero HTTP controllers, zero eager network I/O or timers.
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
    queue = undefined,
    activeRuns = undefined,
    history = undefined,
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
    clock,
  });
  const sweeper = new StuckRunSweeperService({
    runHistoryService,
    activeRuns: resolvedActiveRuns,
    clock,
  });
  const worker = createFlowWorkerController({
    registry,
    queue: resolvedQueue,
    activeRuns: resolvedActiveRuns,
    runHistoryService,
    sweeper,
    models,
    clock,
  });

  const backend = Object.freeze({
    listNodeTypes: (args) => manager.listNodeTypes(args),
    validateFlow: (args) => manager.validateFlow(args),
    startRun: (args) => manager.startRun(args),
    getStatus: (args) => manager.getStatus(args),
  });
  const historyGroup = Object.freeze({
    getRun: (args) => manager.getRun(args),
    listRuns: (args) => manager.listRuns(args),
    deleteOldRuns: (args) => manager.deleteOldRuns(args),
  });
  const workerGroup = Object.freeze({
    startFlowWorker: (opts) => worker.start(opts),
    stopFlowWorker: () => worker.stop(),
  });
  const direct = Object.freeze({
    runFlowDirect: (args) => manager.runFlowDirect(args),
  });

  const handle = Object.freeze({
    backend,
    history: historyGroup,
    worker: workerGroup,
    direct,
    listNodeTypes: backend.listNodeTypes,
    validateFlow: backend.validateFlow,
    runFlowDirect: direct.runFlowDirect,
    startRun: backend.startRun,
    getStatus: backend.getStatus,
    getRun: historyGroup.getRun,
    listRuns: historyGroup.listRuns,
    deleteOldRuns: historyGroup.deleteOldRuns,
    startFlowWorker: workerGroup.startFlowWorker,
    stopFlowWorker: workerGroup.stopFlowWorker,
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

export async function runFlowDirect(args) {
  return requireDefaultSystem().runFlowDirect(args);
}

export async function startRun(args) {
  return requireDefaultSystem().startRun(args);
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

export async function startFlowWorker(opts) {
  return requireDefaultSystem().startFlowWorker(opts);
}

export async function stopFlowWorker() {
  return requireDefaultSystem().stopFlowWorker();
}

export const backendTools = Object.freeze({
  listNodeTypes,
  validateFlow,
  startRun,
  getStatus,
});

export const historyTools = Object.freeze({
  getRun,
  listRuns,
  deleteOldRuns,
});

export const workerTools = Object.freeze({
  startFlowWorker,
  stopFlowWorker,
});

export const directTools = Object.freeze({
  runFlowDirect,
});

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
