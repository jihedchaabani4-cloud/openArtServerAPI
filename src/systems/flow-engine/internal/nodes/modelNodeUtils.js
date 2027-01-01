/**
 * Pure model-node helpers shared across AI & media generation/upscale nodes.
 *
 * Strictly pure under Rule R21 (imports ONLY `../errors.js` and `../schema/objectUtils.js`).
 */
import { FlowValidationError } from "../errors.js";
import { FORBIDDEN_PROTOTYPE_KEYS, setOwnProp } from "../schema/objectUtils.js";

export const INACTIVE_MODEL_STATUSES = Object.freeze(new Set(["maintenance", "deprecated", "disabled"]));

export const BASE_RESERVED_CONFIG_KEYS = Object.freeze([
  "model",
  "output_count",
  "batch_size",
  "timeoutMs",
  ...FORBIDDEN_PROTOTYPE_KEYS,
]);

export function extractTextOutput(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object") {
    if (typeof res.content === "string") return res.content;
    if (typeof res.text === "string") return res.text;
    if (typeof res.raw === "string") return res.raw;
  }
  return "";
}

function extractUrlFromEntry(item) {
  if (typeof item === "string" && item.trim()) {
    return item.trim();
  }
  if (item && typeof item === "object") {
    const rawUrl = item.url || item.videoUri || item.videoUrl || item.imageUri || item.uri || item.src;
    if (typeof rawUrl === "string" && rawUrl.trim()) {
      return rawUrl.trim();
    }
  }
  return null;
}

export function extractFirstMediaUrl(res, preferredFields = ["images", "videos"]) {
  if (!res || typeof res !== "object") return null;

  for (const field of preferredFields) {
    const topList = Array.isArray(res[field]) ? res[field] : [];
    for (const item of topList) {
      const url = extractUrlFromEntry(item);
      if (url) return url;
    }
    const nestedList = Array.isArray(res.data?.[field]) ? res.data[field] : [];
    for (const item of nestedList) {
      const url = extractUrlFromEntry(item);
      if (url) return url;
    }
  }

  if (typeof res.data?.url === "string" && res.data.url.trim()) {
    return res.data.url.trim();
  }
  if (typeof res.url === "string" && res.url.trim()) {
    return res.url.trim();
  }
  return null;
}

export function maybeMapModelValidationError(
  err,
  modelId,
  nodeId,
  { nodeType = "model", label = "Model", validationCode = "FLOW_MODEL_PARAMS_INVALID", fallbackToInvalid = false } = {}
) {
  if (err instanceof FlowValidationError) return err;
  const fallback = () =>
    fallbackToInvalid
      ? new FlowValidationError(
          err instanceof Error && err.message
            ? err.message
            : label === "Model"
              ? `Invalid model "${modelId}"`
              : `Invalid ${label} model "${modelId}"`,
          { code: "FLOW_MODEL_INVALID", statusCode: 400, nodeId, context: { modelId }, cause: err }
        )
      : null;
  if (!err || typeof err !== "object") return fallback();

  const name = err.name || "";
  if (err.code === "MODEL_DOMAIN_MISMATCH") {
    return new FlowValidationError(err.message || `Model "${modelId}" is not eligible for ${nodeType}`, {
      code: "FLOW_MODEL_DOMAIN_MISMATCH",
      statusCode: 400,
      nodeId,
      context: { modelId },
      cause: err,
    });
  }
  if (err.statusCode === 404 || name === "ModelsNotFoundError" || name === "ModelNotFoundError") {
    return new FlowValidationError(err.message || `${label} model "${modelId}" not found`, {
      code: "FLOW_MODEL_NOT_FOUND",
      statusCode: 404,
      nodeId,
      context: { modelId },
      cause: err,
    });
  }
  if (
    name === "ModelsValidationError" ||
    name === "ValidationError" ||
    name === "UnknownParameterError" ||
    name === "InvalidEnumValueError" ||
    name === "UnsupportedCapabilityError" ||
    err.statusCode === 400
  ) {
    return new FlowValidationError(err.message || `Invalid config for "${modelId}"`, {
      code: validationCode,
      statusCode: 400,
      nodeId,
      context: { modelId, ...(err.code ? { upstreamCode: err.code } : {}) },
      cause: err,
    });
  }
  return fallback();
}

export function resolveModelSchema(modelsPort, modelId, nodeId, opts = {}) {
  const label = opts.label || "Model";
  if (typeof modelsPort?.getModelSchema === "function") {
    try {
      return modelsPort.getModelSchema(modelId);
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, modelId, nodeId, opts);
      if (mapped) throw mapped;
      throw err;
    }
  }
  if (typeof modelsPort?.getCatalog === "function") {
    const catalog = modelsPort.getCatalog({ includeSystem: true }) || [];
    const found = catalog.find((m) => m.id === modelId || m.modelId === modelId) || null;
    if (!found) {
      throw new FlowValidationError(`${label} model "${modelId}" not found`, {
        code: "FLOW_MODEL_NOT_FOUND",
        statusCode: 404,
        nodeId,
        context: { modelId },
      });
    }
    return found;
  }
  return null;
}

export function assertModelActive(modelSchema, modelId, nodeId, label = "Model") {
  if (!modelSchema) return;
  const status = modelSchema.status || "active";
  if (INACTIVE_MODEL_STATUSES.has(status)) {
    throw new FlowValidationError(`${label} model "${modelId}" is currently ${status} and unavailable`, {
      code: "FLOW_MODEL_INVALID",
      statusCode: 400,
      nodeId,
      context: { modelId, status },
    });
  }
}

export function filterConfigForModel(rawConfig, modelParameters, reservedKeys) {
  const safeConfig = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const filtered = {};
  const droppedKeys = [];

  for (const [key, value] of Object.entries(safeConfig)) {
    if (reservedKeys && reservedKeys.has(key)) {
      droppedKeys.push(key);
      continue;
    }
    if (modelParameters && !Object.prototype.hasOwnProperty.call(modelParameters, key)) {
      droppedKeys.push(key);
      continue;
    }
    if (value === undefined) continue;
    if (value === null && modelParameters?.[key]?.required !== true) {
      continue;
    }
    setOwnProp(filtered, key, value);
  }

  return { filtered, droppedKeys };
}
