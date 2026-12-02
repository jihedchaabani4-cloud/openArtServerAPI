/**
 * System 2: Models Management — Models Controller
 */
import {
  getCatalog,
  getCatalogEntryById,
  buildModelSchemaDto,
  estimateModelPrice,
} from "../services/catalogQueries.js";
import { getModel, ALLOWED_MODEL_TASKS } from "../registry/modelRegistry.js";
import { ModelsNotFoundError } from "../errors.js";

const PROVIDER_LEAK_RE =
  /\b(wavespeed|runwayml|runway|ltx|google|gemini|vertex|openai|fal\.ai|fal\.run|fal\.media|fal|binding\s+"[^"]+")\b/gi;

function isInternalModel(model) {
  return Boolean(model?.systemOnly || model?.visibility === "internal");
}

function getPublicModelOrThrow(modelFamily) {
  const model = getModel(modelFamily);
  if (isInternalModel(model)) {
    throw new ModelsNotFoundError(`Model "${modelFamily}" not found`, { modelFamily });
  }
  return model;
}

function safePublicControllerMessage(err, fallback) {
  const raw = typeof err?.safeMessage === "string" && err.safeMessage.trim()
    ? err.safeMessage
    : typeof err?.message === "string"
      ? err.message
      : "";
  if (!raw || PROVIDER_LEAK_RE.test(raw)) {
    PROVIDER_LEAK_RE.lastIndex = 0;
    return fallback;
  }
  return raw;
}

export function formatModelDto(m) {
  const basePricing =
    m.retailPricing ||
    (m.operations && Object.values(m.operations)[0]?.retailPricing) ||
    {};
  const pricing =
    m.defaultCost !== undefined
      ? { ...basePricing, defaultCost: m.defaultCost }
      : { ...basePricing };

  return {
    key:            m.modelFamily || m.id,
    displayName:    m.displayName,
    description:    m.description || "",
    category:       m.domain,
    tasks:          m.tasks || [],
    modalities:     m.modalities || { input: [], output: [] },
    requiredInputs: m.requiredInputs || [],
    status:         m.status || "active",
    ...(m.replacedBy ? { replacedBy: m.replacedBy } : {}),
    tier:           m.badge || "standard",
    badge:          m.badge || null,
    tags:           m.badge ? [m.badge.toLowerCase()] : [],
    pricing,
    icon:           m.iconUrl || "",
    capabilities:   m.capabilities || {},
    parameters:     m.parameters || {},
  };
}

function getPublicSchema(modelFamily, operation = null) {
  const model = getPublicModelOrThrow(modelFamily);

  if (operation && model.operations?.[operation]) {
    const opDef = model.operations[operation];
    return {
      id: model.id,
      modelFamily: model.id,
      modelId: model.id,
      operation,
      domain: model.domain,
      inputs: opDef.canonicalInputs || model.canonicalInputs || {},
      parameters: opDef.canonicalInputs || model.canonicalInputs || {},
      retailPricing: opDef.retailPricing || model.retailPricing || null,
    };
  }

  return buildModelSchemaDto(model);
}

function respondPriceEstimate(req, res) {
  const { key } = req.params;
  try {
    const model = getPublicModelOrThrow(key);
    const estimate = estimateModelPrice(model, req.body || {});
    return res.json({
      success: true,
      data: {
        credits: estimate.amount,
        currency: estimate.currency,
        pricingVersion: estimate.pricingVersion,
        manifestVersion: estimate.manifestVersion,
      },
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: safePublicControllerMessage(err, "Invalid parameters for price estimation"),
      code: err.code || "PRICING_ESTIMATION_ERROR",
    });
  }
}

export function handleGetCatalog(req, res) {
  const { task, domain, category } = req.query || {};
  const filters = {};

  if (domain) filters.domain = domain;
  if (task) filters.task = task;
  if (category) {
    if (ALLOWED_MODEL_TASKS.has(category)) {
      if (!filters.task) filters.task = category;
    } else if (!filters.domain) {
      filters.domain = category;
    }
  }

  const catalog = getCatalog(filters);
  const models = catalog.map(formatModelDto);

  const grouped = models.reduce((acc, m) => {
    (acc[m.category] = acc[m.category] || []).push(m);
    return acc;
  }, {});

  const byTask = models.reduce((acc, m) => {
    for (const t of m.tasks || []) {
      (acc[t] = acc[t] || []).push(m);
    }
    return acc;
  }, {});

  res.json({
    success: true,
    data: {
      total: models.length,
      models,
      grouped,
      byTask,
    },
  });
}

export function handleGetModelDetail(req, res) {
  const { key } = req.params;

  try {
    const model = getPublicModelOrThrow(key);
    const entry = getCatalogEntryById(model.id);
    if (entry) {
      return res.json({
        success: true,
        data: formatModelDto(entry),
      });
    }
  } catch {
    // Fall through to 404 response
  }

  const catalog = getCatalog();
  return res.status(404).json({
    success: false,
    error: `Model "${key}" not found`,
    available: catalog.map((entry) => entry.modelFamily || entry.id),
  });
}

export function handleGetModelSchema(req, res) {
  const { key } = req.params;
  try {
    const schema = getPublicSchema(key);
    return res.json({
      success: true,
      data: schema,
    });
  } catch (err) {
    return res.status(err.statusCode || 404).json({
      success: false,
      error: safePublicControllerMessage(err, `Model "${key}" not found`),
      code: err.code || "SCHEMA_ERROR",
    });
  }
}

export function handleEstimatePrice(req, res) {
  return respondPriceEstimate(req, res);
}

export function handleGetLegacySchema(req, res) {
  const { key, operation } = req.params;
  res.setHeader("Deprecation", "true");
  res.setHeader(
    "Warning",
    `299 - "GET /api/models/:key/:operation/schema is deprecated. Use GET /api/models/:key/schema instead."`
  );
  try {
    const schema = getPublicSchema(key, operation);
    return res.json({
      success: true,
      data: schema,
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: safePublicControllerMessage(err, `Model "${key}" not found`),
      code: err.code || "SCHEMA_ERROR",
    });
  }
}

export function handleEstimateLegacyPrice(req, res) {
  res.setHeader("Deprecation", "true");
  res.setHeader(
    "Warning",
    `299 - "POST /api/models/:key/:operation/estimate-price is deprecated. Use POST /api/models/:key/estimate-price instead."`
  );
  return respondPriceEstimate(req, res);
}
