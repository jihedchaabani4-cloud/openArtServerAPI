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
import {
  createLogger,
  LogEvents,
  encodeCursor,
  ValidationError as SharedValidationError,
} from "#shared";

const modelsLogger = createLogger("models");

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const MODEL_KEY_REGEX = /^[A-Za-z0-9._-]+$/;
const POSITIVE_INT_REGEX = /^\d+$/;
const MAX_CURSOR_LENGTH = 1024;
const DEFAULT_CATALOG_LIMIT = 50;
const MAX_CATALOG_LIMIT = 100;
const ESTIMATE_PROMPT_PLACEHOLDER = "<estimate>";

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

function compareAsciiKeys(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function deriveTags(model) {
  const tags = new Set();
  if (Array.isArray(model?.tags)) {
    for (const raw of model.tags) {
      if (typeof raw === "string" && raw.trim()) {
        tags.add(raw.trim().toLowerCase());
      }
    }
  }
  if (typeof model?.badge === "string" && model.badge.trim()) {
    tags.add(model.badge.trim().toLowerCase());
  }
  return [...tags];
}

function createInvalidCursorError(message = "Invalid pagination cursor.") {
  const err = new SharedValidationError("invalid_cursor", message, {
    statusCode: 400,
    context: { param: "cursor" },
  });
  err.param = "cursor";
  return err;
}

/**
 * Encodes a canonical model keyset pagination cursor (`{ v: 1, k: "<key>" }`).
 *
 * @param {string} modelKey
 * @returns {string}
 */
export function encodeModelCursor(modelKey) {
  if (typeof modelKey !== "string" || modelKey.length < 1 || modelKey.length > 128) {
    throw createInvalidCursorError("Cursor key must be a non-empty model key.");
  }
  return encodeCursor({ v: 1, k: modelKey });
}

/**
 * Decodes and strictly validates an opaque base64url model pagination cursor.
 * Throws SharedValidationError (400, code: "invalid_cursor", param: "cursor") on tamper.
 *
 * @param {unknown} rawCursor
 * @returns {{ v: 1, k: string }}
 */
export function decodeModelCursor(rawCursor) {
  if (
    typeof rawCursor !== "string" ||
    rawCursor.length === 0 ||
    rawCursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL_REGEX.test(rawCursor)
  ) {
    throw createInvalidCursorError();
  }

  let decodedStr;
  try {
    const buf = Buffer.from(rawCursor, "base64url");
    if (buf.length === 0 || buf.toString("base64url") !== rawCursor) {
      throw createInvalidCursorError();
    }
    decodedStr = buf.toString("utf8");
  } catch (err) {
    if (err instanceof SharedValidationError) throw err;
    throw createInvalidCursorError();
  }

  let parsed;
  try {
    parsed = JSON.parse(decodedStr);
  } catch {
    throw createInvalidCursorError();
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.v !== 1
  ) {
    throw createInvalidCursorError();
  }

  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(parsed, "v") || !Object.prototype.hasOwnProperty.call(parsed, "k")) {
    throw createInvalidCursorError();
  }

  if (
    typeof parsed.k !== "string" ||
    parsed.k.length < 1 ||
    parsed.k.length > 128 ||
    !MODEL_KEY_REGEX.test(parsed.k)
  ) {
    throw createInvalidCursorError();
  }

  return { v: 1, k: parsed.k };
}

function parseCatalogLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return DEFAULT_CATALOG_LIMIT;
  }

  let parsed = NaN;
  if (typeof rawLimit === "number" && Number.isInteger(rawLimit)) {
    parsed = rawLimit;
  } else if (typeof rawLimit === "string" && POSITIVE_INT_REGEX.test(rawLimit.trim())) {
    parsed = Number.parseInt(rawLimit.trim(), 10);
  }

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CATALOG_LIMIT) {
    const err = new SharedValidationError(
      "invalid_parameter",
      `limit must be an integer between 1 and ${MAX_CATALOG_LIMIT}.`,
      {
        statusCode: 400,
        context: { param: "limit", max: MAX_CATALOG_LIMIT },
      }
    );
    err.param = "limit";
    err.details = { max: MAX_CATALOG_LIMIT };
    throw err;
  }

  return parsed;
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
  } else if (domain === "audio") {
    output.push("audio");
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
    const capabilities =
      model.capabilities && typeof model.capabilities === "object" && !Array.isArray(model.capabilities)
        ? { ...model.capabilities }
        : {};
    const rules = Array.isArray(model.rules) ? [...model.rules] : [];
    const tags = deriveTags(model);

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

    const record = { isSystemOnly, entry, capabilities, rules, tags };
    records.push(record);
    byId.set(model.id, record);
  }

  records.sort((a, b) => compareAsciiKeys(a.entry.id, b.entry.id));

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

export function getPublicCatalogRecordById(modelId) {
  const cache = getOrBuildCatalogCache();
  const record = cache.byId.get(modelId);
  if (!record || record.isSystemOnly) return null;
  return record;
}

function matchesCatalogFilters(record, filters = {}) {
  const { entry } = record;

  if (filters.domain && entry.domain !== filters.domain) return false;

  const operation = filters.operation || filters.task;
  if (operation && !entry.tasks.includes(operation)) return false;

  if (filters.modality && !entry.modalities.output.includes(filters.modality)) return false;

  if (filters.input_modality && !entry.modalities.input.includes(filters.input_modality)) return false;

  if (typeof filters.tag === "string" && filters.tag.trim()) {
    const normalizedTag = filters.tag.trim().toLowerCase();
    if (!record.tags.includes(normalizedTag)) return false;
  }

  if (filters.status && filters.status !== "all" && entry.status !== filters.status) {
    return false;
  }

  if (typeof filters.q === "string" && filters.q.trim()) {
    const needle = filters.q.trim().toLowerCase();
    const haystack = `${entry.id}\n${entry.displayName || ""}\n${entry.description || ""}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }

  return true;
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

    if (!matchesCatalogFilters(record, filters)) continue;

    entries.push(record.entry);
  }

  return entries;
}

/**
 * Queries the public model catalog with 3-axis filtering (`modality`, `input_modality`,
 * `operation`, `tag`, `status`, `q`) and opaque keyset cursor pagination (`{ v: 1, k }`).
 *
 * @param {object} [filters={}]
 * @returns {{ records: object[], meta: { limit: number, has_more: boolean, next_cursor: string | null, total: number } }}
 */
export function queryPublicCatalog(filters = {}) {
  const safeFilters = filters && typeof filters === "object" ? filters : {};
  const limit = parseCatalogLimit(safeFilters.limit);

  const rawCursor = safeFilters.cursor;
  const decodedCursor =
    rawCursor !== undefined && rawCursor !== null && rawCursor !== ""
      ? decodeModelCursor(rawCursor)
      : null;

  const effectiveFilters = {
    modality: safeFilters.modality,
    input_modality: safeFilters.input_modality,
    operation: safeFilters.operation,
    tag: safeFilters.tag,
    status: safeFilters.status || "active",
    q: safeFilters.q,
  };

  const { records } = getOrBuildCatalogCache();
  const matched = [];
  for (const record of records) {
    if (record.isSystemOnly) continue;
    if (!matchesCatalogFilters(record, effectiveFilters)) continue;
    matched.push(record);
  }

  const total = matched.length;
  const afterCursor = decodedCursor
    ? matched.filter((record) => compareAsciiKeys(record.entry.id, decodedCursor.k) > 0)
    : matched;

  const pageRecords = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > limit;
  const nextCursor =
    hasMore && pageRecords.length > 0
      ? encodeModelCursor(pageRecords[pageRecords.length - 1].entry.id)
      : null;

  return {
    records: pageRecords,
    meta: {
      limit,
      has_more: hasMore,
      next_cursor: nextCursor,
      total,
    },
  };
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
  const safeInput =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  const schema = getModelSchemaInternal(model);

  const isPromptMissing =
    safeInput.prompt === undefined || safeInput.prompt === null || safeInput.prompt === "";
  const substitutedPrompt = Boolean(
    options.allowPromptPlaceholder === true &&
      schema.prompt?.required === true &&
      isPromptMissing
  );

  const validationInput = substitutedPrompt
    ? { ...safeInput, prompt: ESTIMATE_PROMPT_PLACEHOLDER }
    : safeInput;

  const cleanInput = validateCanonicalInput(
    { parameters: schema, rules: model.rules || [] },
    validationInput
  );
  const { model: planModel, route } = resolveExecutionPlan(model.id, cleanInput, options);
  validateBindingConstraints(route, cleanInput);
  const amount = calculateRetailCredits(planModel, cleanInput, route);

  const normalizedInput = { ...cleanInput };
  if (substitutedPrompt) {
    delete normalizedInput.prompt;
  }

  return {
    amount,
    currency: "credits",
    pricingVersion: "fixed_retail",
    manifestVersion: planModel?.version || "1.0.0",
    normalizedInput,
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
