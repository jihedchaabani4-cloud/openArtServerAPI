/**
 * System 1: Generation & Workflows — Public Tools Gateway (#generation/tools)
 *
 * Sealed 7-export gateway. Queue dispatch lives exclusively on WorkflowDispatchService;
 * DAG workflow execution lives in System 9 (#workflow-engine/tools).
 */

import { WorkflowDispatchService } from "../internal/services/WorkflowDispatchService.js";
import { GenerationService } from "../internal/services/GenerationService.js";
import { GenerationRequestService } from "../internal/services/GenerationRequestService.js";
import { WorkflowService, WorkflowRepository, configureAssets } from "#media/tools";
import { setGenerationServices } from "../internal/services/serviceAccessor.js";

export function configureGeneration(services = {}) {
  setGenerationServices(services);
  const assetServices = {};
  if ("workflowService" in services) assetServices.workflowService = services.workflowService;
  if ("trashService" in services) assetServices.trashService = services.trashService;
  if ("projectReadService" in services) assetServices.projectReadService = services.projectReadService;
  if ("db" in services) assetServices.db = services.db;
  if (Object.keys(assetServices).length > 0) {
    configureAssets(assetServices);
  }
}

/**
 * Lazily starts the dedicated BullMQ generation worker and reservation reaper.
 * Kept dynamic so importing `#generation/tools` from `src/container.js` in the
 * HTTP API process (`index.js`) does not start background workers.
 */
export async function startGenerationWorker() {
  const mod = await import("../internal/workers/worker.js");
  return mod.useCaseWorker || mod.default;
}

export {
  WorkflowDispatchService,
  GenerationService,
  GenerationRequestService,
  WorkflowService,
  WorkflowRepository,
};
