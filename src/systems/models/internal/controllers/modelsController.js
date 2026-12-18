/**
 * System 2: Models Management — /v1/models HTTP Controller (Internal)
 *
 * Pure HTTP adapter: validates inbound query/body with Zod, delegates to catalogQueries
 * and jsonSchemaMapper, emits canonical /v1 { data } / { data, meta } envelopes in 100%
 * snake_case with Cache-Control + deterministic weak ETag / 304 support, scrubs all
 * provider/binding terms from errors, and forwards all errors via next(err).
 */
import crypto from "node:crypto";
import { validateSchema, z } from "#shared";
import {
  queryPublicCatalog,
  getPublicCatalogRecordById,
  estimateModelPrice,
} from "../services/catalogQueries.js";
import { getModel, ALLOWED_MODEL_TASKS } from "../registry/modelRegistry.js";
import { buildJsonSchema202012 } from "../schema/jsonSchemaMapper.js";
import { ModelsNotFoundError, ModelsValidationError } from "../errors.js";

const CACHE_CONTROL_HEADER = "public, max-age=300";

const PROVIDER_LEAK_RE =
  /(?:(?<![a-z0-9])(wavespeed|higgsfield|runwayml|fal\.ai|fal\.run|fal\.media|vertex)(?![a-z0-9])|\b(runway|ltx|google|gemini|openai|fal|binding\s+"[^"]+")\b)/i;

const IMAGE_DOMAINS = new Set(["image", "upscale", "remove_background"]);
const ALLOWED_OUTPUT_MODALITIES = ["image", "video", "audio"];
const ALLOWED_INPUT_MODALITIES = ["text", "image", "video", "audio"];
const ALLOWED_CATALOG_STATUSES = ["active", "beta", "deprecated", "all"];
const ALLOWED_OPERATIONS = [...ALLOWED_MODEL_TASKS];

const ALLOWED_PARAMETER_KEYS = [
  "type",
  "required",
  "values",
  "enum",
  "default",
  "min",
  "max",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "items",
  "description",
];

const listModelsQuerySchema = z.object({
  modality: z.enum(ALLOWED_OUTPUT_MODALITIES).optional(),
  input_modality: z.enum(ALLOWED_INPUT_MODALITIES).optional(),
  operation: z.enum(ALLOWED_OPERATIONS).optional(),
  tag: z.string().trim().min(1).max(64).optional(),
  status: z.enum(ALLOWED_CATALOG_STATUSES).optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.unknown().optional(),
  cursor: z.unknown().optional(),
});

const estimateBodySchema = z
  .object({
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

function isInternalModel(model) {
  return Boolean(model?.systemOnly || model?.visibility === "internal");
}

function createModelNotFoundError(rawKey) {
  const safeKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : "";
  const candidateMessage = safeKey ? `Model "${safeKey}" not found` : "Model not found";
  const safeMessage = PROVIDER_LEAK_RE.test(candidateMessage)
    ? "Model not found"
    : candidateMessage;
  const err = new ModelsNotFoundError(safeMessage, {
    modelFamily: safeKey && !PROVIDER_LEAK_RE.test(safeKey) ? safeKey : null,
  });
  err.code = "model_not_found";
  err.safeMessage = safeMessage;
  return err;
}

function getPublicModelOrThrow(modelFamily) {
  if (typeof modelFamily !== "string" || !modelFamily.trim() || modelFamily.length > 128) {
    throw createModelNotFoundError(modelFamily);
  }
  let model;
  try {
    model = getModel(modelFamily);
  } catch {
    throw createModelNotFoundError(modelFamily);
  }
  if (!model || isInternalModel(model)) {
    throw createModelNotFoundError(modelFamily);
  }
  return model;
}

function safePublicControllerMessage(err, fallback) {
  const raw =
    typeof err?.safeMessage === "string" && err.safeMessage.trim()
      ? err.safeMessage
      : typeof err?.message === "string"
        ? err.message
        : "";
  if (!raw || PROVIDER_LEAK_RE.test(raw)) {
    return fallback;
  }
  return raw;
}

function sanitizeControllerError(err, fallback = "Invalid request parameters.") {
  if (!err || typeof err !== "object") {
    return new ModelsValidationError(fallback);
  }

  if (err.code === "UNKNOWN_MODEL_FAMILY" || err.name === "UnknownModelFamilyError") {
    return createModelNotFoundError(err.modelFamily);
  }

  const cleanMessage = safePublicControllerMessage(err, fallback);
  err.safeMessage = cleanMessage;
  if (typeof err.message !== "string" || !err.message.trim() || PROVIDER_LEAK_RE.test(err.message)) {
    err.message = cleanMessage;
  }
  if (!err.param && typeof err.field === "string" && err.field.trim()) {
    err.param = err.field.trim();
  }
  return err;
}

function sanitizePublicParameters(parameters = {}) {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return {};
  }
  const clean = {};
  for (const [paramName, paramDef] of Object.entries(parameters)) {
    if (!paramName || paramName.startsWith("_")) continue;
    if (!paramDef || typeof paramDef !== "object" || Array.isArray(paramDef)) continue;
    const picked = {};
    for (const key of ALLOWED_PARAMETER_KEYS) {
      if (paramDef[key] !== undefined) {
        picked[key] = Array.isArray(paramDef[key]) ? [...paramDef[key]] : paramDef[key];
      }
    }
    clean[paramName] = picked;
  }
  return clean;
}

function formatPricingDto(entry) {
  const basePricing =
    entry?.retailPricing ||
    (entry?.operations && Object.values(entry.operations)[0]?.retailPricing) ||
    {};

  const pricing = {
    currency:
      typeof basePricing.currency === "string" && basePricing.currency.trim()
        ? basePricing.currency
        : "credits",
    default_credits:
      typeof entry?.defaultCost === "number"
        ? entry.defaultCost
        : typeof entry?.default_credits === "number"
          ? entry.default_credits
          : typeof basePricing.fixedPrice === "number"
            ? basePricing.fixedPrice
            : typeof basePricing.table?.default === "number"
              ? basePricing.table.default
              : null,
  };

  if (typeof basePricing.fixedPrice === "number") {
    pricing.fixed_credits = basePricing.fixedPrice;
  }
  if (
    basePricing.table &&
    typeof basePricing.table === "object" &&
    !Array.isArray(basePricing.table)
  ) {
    pricing.table = { ...basePricing.table };
  }

  return pricing;
}

function computeWeakEtag(payload) {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("base64url")
    .slice(0, 22);
  return `W/"${digest}"`;
}

function isEtagMatch(ifNoneMatchHeader, etag) {
  if (typeof ifNoneMatchHeader !== "string" || !ifNoneMatchHeader.trim()) {
    return false;
  }
  const raw = ifNoneMatchHeader.trim();
  if (raw === "*") return true;

  const normalizeTag = (tag) => tag.trim().replace(/^W\//, "");
  const expected = normalizeTag(etag);
  return raw.split(",").some((candidate) => normalizeTag(candidate) === expected);
}

function sendCacheableJson(req, res, payload) {
  const etag = computeWeakEtag(payload);
  if (typeof res?.setHeader === "function") {
    res.setHeader("Cache-Control", CACHE_CONTROL_HEADER);
    res.setHeader("ETag", etag);
  } else if (typeof res?.set === "function") {
    res.set("Cache-Control", CACHE_CONTROL_HEADER);
    res.set("ETag", etag);
  }

  const ifNoneMatch =
    typeof req?.get === "function"
      ? req.get("if-none-match")
      : req?.headers?.["if-none-match"] ?? req?.headers?.["If-None-Match"];

  if (isEtagMatch(ifNoneMatch, etag)) {
    const statusRes = typeof res?.status === "function" ? res.status(304) : res;
    if (typeof statusRes?.end === "function") {
      return statusRes.end();
    }
    if (typeof statusRes?.send === "function") {
      return statusRes.send();
    }
    return statusRes;
  }

  if (typeof res?.status === "function") {
    return res.status(200).json(payload);
  }
  return res.json(payload);
}

/**
 * Formats a catalog entry or catalog record into the canonical /v1 snake_case Model DTO.
 * Zero camelCase mirrors, zero grouped/byTask duplication, zero provider leaks.
 */
export function formatModelDto(
  source,
  { includeDetails = false, capabilities = null, rules = null } = {}
) {
  const entry = source?.entry ? source.entry : source || {};
  const key = entry.id || entry.modelFamily || entry.modelId || entry.key;

  const modalities = entry.modalities || { input: [], output: [] };
  const inputModalities = Array.isArray(modalities.input) ? [...modalities.input] : [];
  const outputModalities = Array.isArray(modalities.output) ? [...modalities.output] : [];
  const modality =
    outputModalities[0] ||
    (IMAGE_DOMAINS.has(entry.domain) ? "image" : entry.domain || null);

  const rawTags = Array.isArray(source?.tags)
    ? source.tags
    : Array.isArray(entry.tags)
      ? entry.tags
      : entry.badge
        ? [String(entry.badge).trim().toLowerCase()]
        : [];
  const tags = [
    ...new Set(rawTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)),
  ];

  const resolvedCapabilities = capabilities ?? source?.capabilities ?? entry.capabilities ?? {};
  const cleanCapabilities =
    resolvedCapabilities &&
    typeof resolvedCapabilities === "object" &&
    !Array.isArray(resolvedCapabilities)
      ? { ...resolvedCapabilities }
      : {};

  const operations = Array.isArray(entry.tasks)
    ? [...entry.tasks]
    : Array.isArray(entry.operations)
      ? [...entry.operations]
      : [];

  const requiredInputs = Array.isArray(entry.requiredInputs)
    ? [...entry.requiredInputs]
    : Array.isArray(entry.required_inputs)
      ? [...entry.required_inputs]
      : [];

  const encodedKey = encodeURIComponent(key);

  const dto = {
    key,
    display_name: entry.displayName ?? entry.display_name ?? "",
    description: entry.description || "",
    modality,
    modalities: {
      input: inputModalities,
      output: outputModalities,
    },
    operations,
    tags,
    status: entry.status || "active",
    replaced_by: entry.replacedBy ?? entry.replaced_by ?? null,
    pricing: formatPricingDto(entry),
    capabilities: cleanCapabilities,
    required_inputs: requiredInputs,
    version: entry.version || "1.0.0",
    schema_url: `/v1/models/${encodedKey}/schema`,
    estimate_url: `/v1/models/${encodedKey}/estimate`,
  };

  if (includeDetails) {
    dto.parameters = sanitizePublicParameters(entry.parameters || {});
    const resolvedRules = rules ?? source?.rules ?? entry.rules ?? [];
    dto.rules = Array.isArray(resolvedRules)
      ? resolvedRules.map((rule) => ({ ...rule }))
      : [];
  }

  return dto;
}

/** GET /v1/models */
export function listModels(req, res, next) {
  try {
    const query = validateSchema(listModelsQuerySchema, req.query ?? {}, "query");
    const { records, meta } = queryPublicCatalog(query);
    const payload = {
      data: records.map((record) => formatModelDto(record)),
      meta,
    };
    return sendCacheableJson(req, res, payload);
  } catch (err) {
    return next(sanitizeControllerError(err, "Invalid catalog query parameters."));
  }
}

/** GET /v1/models/:key */
export function getModelDetail(req, res, next) {
  try {
    const { key } = req.params || {};
    const model = getPublicModelOrThrow(key);
    const record = getPublicCatalogRecordById(model.id);
    if (!record) {
      throw createModelNotFoundError(key);
    }
    const payload = {
      data: formatModelDto(record, { includeDetails: true }),
    };
    return sendCacheableJson(req, res, payload);
  } catch (err) {
    return next(sanitizeControllerError(err, "Model not found"));
  }
}

/** GET /v1/models/:key/schema */
export function getModelSchema(req, res, next) {
  try {
    const { key } = req.params || {};
    const model = getPublicModelOrThrow(key);
    const payload = {
      data: {
        model: model.id,
        version: model.version || "1.0.0",
        input_schema: buildJsonSchema202012(model),
      },
    };
    return sendCacheableJson(req, res, payload);
  } catch (err) {
    return next(sanitizeControllerError(err, "Model not found"));
  }
}

/** POST /v1/models/:key/estimate */
export function estimateModel(req, res, next) {
  try {
    const { key } = req.params || {};
    const model = getPublicModelOrThrow(key);
    const rawBody = req.body === undefined ? {} : req.body;
    const { input } = validateSchema(estimateBodySchema, rawBody, "body");
    const estimate = estimateModelPrice(model, input, {
      allowPromptPlaceholder: true,
    });

    const payload = {
      data: {
        model: model.id,
        credits: estimate.amount,
        currency: estimate.currency,
        pricing_version: estimate.pricingVersion,
        manifest_version: estimate.manifestVersion,
        normalized_input: estimate.normalizedInput,
      },
    };

    if (typeof res?.status === "function") {
      return res.status(200).json(payload);
    }
    return res.json(payload);
  } catch (err) {
    return next(sanitizeControllerError(err, "Invalid parameters for price estimation."));
  }
}
