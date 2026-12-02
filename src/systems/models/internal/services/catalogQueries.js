/**
 * Catalog & Pricing Queries
 * Unified deep Catalog projection and pricing layer without importing from public barrels.
 */

import { getRegistry } from "../registry/modelRegistry.js";
import {
  getModelSchema as getModelSchemaInternal,
  validateCanonicalInput,
  validateBindingConstraints,
} from "../schema/schemaValidator.js";
import { calculateRetailCredits } from "../pricing/pricingEngine.js";
import { resolveExecutionPlan } from "../registry/bindingResolver.js";
import { createLogger, LogEvents } from "#shared";

const modelsLogger = createLogger("models");

const IMAGE_INPUT_PARAMS = [
  "input_image",
  "images",
  "reference_images",
  "last_frame",
  "image_url",
  "mask",
];
const VIDEO_INPUT_PARAMS = ["input_video", "reference_video", "reference_videos"];
const AUDIO_INPUT_PARAMS = ["audio_urls", "audio_url", "input_audio"];
const IMAGE_OUTPUT_DOMAINS = new Set(["image", "upscale", "remove_background"]);

let cachedCatalog = null;
let cachedModelsRef = null;
let catalogCacheVersion = 0;

function hasParam(params, key) {
  return Boolean(params) && Object.prototype.hasOwnProperty.call(params, key);
}

/**
 * Auto-derives input and output modalities from model domain and canonical parameters.
 */
export function deriveModalities(domain, params = {}) {
  const input = [];
  if (hasParam(params, "prompt")) {
    input.push("text");
  }
  if (IMAGE_INPUT_PARAMS.some((k) => hasParam(params, k))) {
    input.push("image");
  }
  if (VIDEO_INPUT_PARAMS.some((k) => hasParam(params, k))) {
    input.push("video");
  }
  if (AUDIO_INPUT_PARAMS.some((k) => hasParam(params, k))) {
    input.push("audio");
  }

  const output = [];
  if (domain === "video") {
    output.push("video");
    if (hasParam(params, "generate_audio")) {
      output.push("audio");
    }
  } else if (IMAGE_OUTPUT_DOMAINS.has(domain)) {
    output.push("image");
  } else if (domain === "llm") {
    output.push("text");
  }

  return { input, output };
}

/**
 * Auto-derives required canonical parameter keys.
 */
export function deriveRequiredInputs(params = {}) {
  if (!params || typeof params !== "object") return [];
  return Object.entries(params)
    .filter(([, paramDef]) => paramDef?.required === true)
    .map(([key]) => key);
}

function buildDefaultCostInput(domain, params = {}) {
  const defaultInput = {};
  if (domain === "video") {
    if (params.duration) {
      const durVals = Array.isArray(params.duration.values)
        ? params.duration.values.map(String)
        : null;
      defaultInput.duration =
        !durVals || durVals.includes("5")
          ? 5
          : params.duration.default ?? Number(durVals[0]);
    }
    if (params.resolution) {
      const resVals = Array.isArray(params.resolution.values)
        ? params.resolution.values.map(String)
        : null;
      defaultInput.resolution =
        !resVals || resVals.includes("720p")
          ? "720p"
          : params.resolution.default ?? resVals[0];
    }
  } else if (params.quality) {
    defaultInput.quality = params.quality.default || "standard";
  }
  if (params.scale_factor) {
    defaultInput.scale_factor = params.scale_factor.default ?? 2;
  }
  return defaultInput;
}

function computeDefaultCost(model, params) {
  const defaultInput = buildDefaultCostInput(model.domain, params);
  try {
    const { model: planModel, route } = resolveExecutionPlan(model.id, defaultInput);
    validateBindingConstraints(route, defaultInput);
    return calculateRetailCredits(planModel, defaultInput, route);
  } catch {
    return null;
  }
}

function getOrBuildCatalogCache() {
  const { models } = getRegistry();
  if (cachedCatalog && cachedModelsRef === models) {
    return cachedCatalog;
  }

  const records = [];
  const byId = new Map();

  for (const [, model] of models.entries()) {
    const isSystemOnly = Boolean(model.systemOnly || model.visibility === "internal");
    const schema = model.canonicalInputs || getModelSchemaInternal(model);
    const modalities = deriveModalities(model.domain, schema);
    const requiredInputs = deriveRequiredInputs(schema);
    const defaultCost = computeDefaultCost(model, schema);

    const entry = {
      id: model.id,
      modelId: model.id,
      modelFamily: model.id,
      displayName: model.displayName,
      description: model.description || "",
      iconUrl: model.iconUrl || "",
      domain: model.domain,
      tasks: Array.isArray(model.tasks) ? [...model.tasks] : [],
      modalities,
      requiredInputs,
      badge: model.badge || null,
      defaultCost,
      parameters: schema,
      retailPricing: model.retailPricing || null,
      status: model.status || "active",
      ...(model.replacedBy ? { replacedBy: model.replacedBy } : {}),
      version: model.version || "1.0.0",
    };

    const record = { isSystemOnly, entry };
    records.push(record);
    byId.set(model.id, record);
  }

  catalogCacheVersion += 1;
  cachedCatalog = { records, byId, version: catalogCacheVersion };
  cachedModelsRef = models;
  return cachedCatalog;
}

export function invalidateCatalogCache() {
  cachedCatalog = null;
  cachedModelsRef = null;
}

export function getCatalogCacheVersion() {
  return getOrBuildCatalogCache().version;
}

export function getCatalogEntryById(modelId, { includeSystem = false } = {}) {
  const cache = getOrBuildCatalogCache();
  const record = cache.byId.get(modelId);
  if (!record) return null;
  if (!includeSystem && record.isSystemOnly) return null;
  return record.entry;
}

/**
 * Returns catalog of available models matching optional filters.
 * Exposes a safe, frontend-ready Model contract without leaking provider internals.
 * Single canonical parameter representation: parameters.
 */
export function getCatalog(filters = {}) {
  const { records } = getOrBuildCatalogCache();
  const entries = [];

  for (const record of records) {
    // Filter out system-only models by default unless explicitly requested
    if (!filters.includeSystem && !filters.systemOnly && record.isSystemOnly) continue;
    if (filters.systemOnly && !record.isSystemOnly) continue;

    const { entry } = record;
    if (filters.domain && entry.domain !== filters.domain) continue;
    if (filters.task && !entry.tasks.includes(filters.task)) continue;
    if (filters.status && entry.status !== filters.status) continue;

    entries.push(entry);
  }

  return entries;
}

/**
 * Builds canonical schema DTO for a single resolved model without triggering full catalog cost fan-out.
 */
export function buildModelSchemaDto(model) {
  const schema = getModelSchemaInternal(model);
  return {
    id: model.id,
    modelId: model.id,
    modelFamily: model.id,
    displayName: model.displayName,
    description: model.description || "",
    domain: model.domain,
    tasks: Array.isArray(model.tasks) ? [...model.tasks] : [],
    modalities: deriveModalities(model.domain, schema),
    requiredInputs: deriveRequiredInputs(schema),
    badge: model.badge || null,
    parameters: schema,
    rules: Array.isArray(model.rules) ? [...model.rules] : [],
    retailPricing: model.retailPricing || null,
    status: model.status || "active",
    ...(model.replacedBy ? { replacedBy: model.replacedBy } : {}),
    version: model.version || "1.0.0",
  };
}

/**
 * Validates raw canonical input and computes a retail price estimate DTO for a resolved model.
 */
export function estimateModelPrice(model, rawInput = {}, options = {}) {
  const schema = getModelSchemaInternal(model);
  const cleanInput = validateCanonicalInput(
    { parameters: schema, rules: model.rules || [] },
    rawInput
  );
  const { model: planModel, route } = resolveExecutionPlan(model.id, cleanInput, options);
  validateBindingConstraints(route, cleanInput);
  const amount = calculateRetailCredits(planModel, cleanInput, route);
  return {
    amount,
    currency: "credits",
    pricingVersion: "fixed_retail",
    manifestVersion: planModel?.version || "1.0.0",
  };
}

/**
 * Computes fixed retail credit cost for a model based on semantic parameters.
 *
 * MODEL-FIRST ARCHITECTURE:
 * External callers supply ONLY modelFamily and canonical semantic input.
 * The configured provider and its execution route are resolved entirely internally.
 * Guarantees quote implementation === execution implementation.
 *
 * @param {string} modelFamily
 * @param {object} cleanInput
 * @param {object} [options={}]
 * @returns {number|object} Integer credit cost or quote object
 */
export function calculateCost(modelFamily, cleanInput = {}, options = {}) {
  const { model, route, planIdentity } = resolveExecutionPlan(modelFamily, cleanInput, options);
  validateBindingConstraints(route, cleanInput);
  const cost = calculateRetailCredits(model, cleanInput, route);

  modelsLogger.info(
    {
      modelFamily,
      providerId: route.providerId,
      routeId: route.id || route.routeId || "default",
      credits: cost,
      planIdentity: planIdentity?.id,
      event: LogEvents.MODELS_COST_CALCULATED,
    },
    `Cost calculated: ${cost} credits for ${modelFamily} via ${route.providerId}`
  );

  if (options.returnQuote || options.includePlanIdentity) {
    return {
      credits: cost,
      planIdentity: planIdentity?.id || null,
      planDetails: planIdentity || null,
    };
  }

  return cost;
}
