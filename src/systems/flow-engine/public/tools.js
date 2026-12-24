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
import { RunHistoryService } from "../internal/services/RunHistoryService.js";
import { FlowManagerService } from "../internal/services/FlowManagerService.js";
import { createFlowWorkerController } from "../internal/workers/flowWorker.js";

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
    queue = null,
    activeRuns = null,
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
  // Lazy default repository performs zero eager DB I/O; explicit `history: null` fails closed.
  const resolvedHistory = history === undefined ? new SupabaseFlowRunRepository() : history;
  const runHistoryService = new RunHistoryService({ repository: resolvedHistory });
  const manager = new FlowManagerService({
    registry,
    queue,
    activeRuns,
    runHistoryService,
    clock,
  });
  const worker = createFlowWorkerController({
    registry,
    queue,
    activeRuns,
    runHistoryService,
    models,
    clock,
  });

  const handle = Object.freeze({
    startRun: (args) => manager.startRun(args),
    getStatus: (args) => manager.getStatus(args),
    getRun: (args) => manager.getRun(args),
    listRuns: (args) => manager.listRuns(args),
    deleteOldRuns: (args) => manager.deleteOldRuns(args),
    startFlowWorker: (opts) => worker.start(opts),
    stopFlowWorker: () => worker.stop(),
  });

  if (bindDefault === true) {
    defaultSystem = handle;
  }

  return handle;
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
