/**
 * System 1: Generation & Workflows — Public Tools Gateway (#generation/tools)
 *
 * Sealed 7-export gateway. Queue dispatch lives exclusively on WorkflowDispatchService;
 * unified /v1/generations orchestration & persistence live on GenerationV1Service &
 * GenerationRepository; DAG workflow execution lives in System 7 (#workflow-engine/tools);
 * Asset CRUD & repositories live in System 4 (#media/tools).
 */

import { GenerationRepository } from "../internal/db/GenerationRepository.js";
import { WorkflowDispatchService } from "../internal/services/WorkflowDispatchService.js";
import { GenerationService } from "../internal/services/GenerationService.js";
import { GenerationRequestService } from "../internal/services/GenerationRequestService.js";
import { GenerationV1Service } from "../internal/services/GenerationV1Service.js";
import { setGenerationServices } from "../internal/services/serviceAccessor.js";

export function configureGeneration(services = {}) {
  setGenerationServices(services);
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
  GenerationRepository,
  WorkflowDispatchService,
  GenerationService,
  GenerationRequestService,
  GenerationV1Service,
};
