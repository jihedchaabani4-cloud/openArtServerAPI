/**
 * System 1: Generation — Internal Service Accessor
 *
 * Configured by src/container.js at bootstrap via configureGeneration().
 */
const _services = {
  generationV1Service: null,
  generationRepo: null,
  resolveProjectId: null,
  workflowDispatcher: null,
  markMediaFailed: null,
  sweepStalePlaceholders: null,
  workflowAdapters: null,
  db: null,
};

export function setGenerationServices(services = {}) {
  for (const key of Object.keys(_services)) {
    if (key in services) {
      _services[key] = services[key];
    }
  }
}

export function getGenerationServices() {
  return _services;
}

export function getGenerationV1Service() {
  return _services.generationV1Service;
}

export function getGenerationRepo() {
  return _services.generationRepo;
}

export function getResolveProjectId() {
  return _services.resolveProjectId;
}

export function getWorkflowDispatcher() {
  return _services.workflowDispatcher;
}

export function getMarkMediaFailed() {
  return _services.markMediaFailed;
}

export function getSweepStalePlaceholders() {
  return _services.sweepStalePlaceholders;
}

export function getWorkflowAdapters() {
  return _services.workflowAdapters;
}
