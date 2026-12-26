/**
 * Built-in Image Generation Public Node (`media.image@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import):
 *   - Exposes 3 parameters: `prompt`, `config` (containing `model` + model
 *     generation parameters), and optional `media` (strictly a list of http(s) URLs).
 *   - Does NOT validate model-specific generation config; delegates directly to
 *     `#models/tools` `runModel`.
 *   - Returns ONLY `{ url, status }` (no saving to Workspace/Storage).
 */
import { z } from "#shared";
import { FlowExecutionError, FlowInfrastructureError, FlowValidationError } from "../errors.js";

export const DEFAULT_IMAGE_TIMEOUT_MS = 180_000;

const HTTP_URL_SCHEMA = z
  .string()
  .trim()
  .url("Each media entry must be a valid URL")
  .refine((v) => /^https?:\/\//i.test(v), "Each media entry must be an http(s) URL");

function extractFirstImageUrl(res) {
  const rawList =
    Array.isArray(res?.images) && res.images.length > 0
      ? res.images
      : Array.isArray(res?.data?.images) && res.data.images.length > 0
        ? res.data.images
        : [];

  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      return item.trim();
    }
    if (item && typeof item === "object") {
      const rawUrl = item.url || item.imageUri || item.uri || item.src;
      if (typeof rawUrl === "string" && rawUrl.trim()) {
        return rawUrl.trim();
      }
    }
  }

  if (typeof res?.data?.url === "string" && res.data.url.trim()) {
    return res.data.url.trim();
  }
  if (typeof res?.url === "string" && res.url.trim()) {
    return res.url.trim();
  }
  return null;
}

function findCatalogEntry(modelsPort, modelId) {
  if (typeof modelsPort?.getCatalog !== "function") return null;
  const catalog = modelsPort.getCatalog({ includeSystem: true }) || [];
  return catalog.find((m) => m.id === modelId || m.modelId === modelId) || null;
}

function maybeMapModelValidationError(err, modelId, nodeId) {
  if (!err || typeof err !== "object") return null;
  const name = err.name || "";
  if (err.statusCode === 404 || name === "ModelsNotFoundError" || name === "ModelNotFoundError") {
    return new FlowValidationError(err.message || `Image model "${modelId}" not found`, {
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
    return new FlowValidationError(err.message || `Invalid generation parameters for "${modelId}"`, {
      code: "FLOW_MODEL_PARAMS_INVALID",
      statusCode: 400,
      nodeId,
      context: { modelId, ...(err.code ? { upstreamCode: err.code } : {}) },
      cause: err,
    });
  }
  return null;
}

export const imageNode = {
  defaultTimeoutMs: DEFAULT_IMAGE_TIMEOUT_MS,

  description: {
    name: "media.image",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Generate Image",
    category: "media",
    summary:
      "Generates an image via the models port (runModel) using prompt, config (model + model params), and optional media URL list. Returns { url, status } only.",
    capabilities: ["models.image"],
    defaultTimeoutMs: DEFAULT_IMAGE_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Image Output" }],
    properties: [
      {
        key: "prompt",
        displayName: "Prompt",
        type: "string",
        multiline: true,
        supportsExpressions: true,
        required: true,
      },
      {
        key: "config",
        displayName: "Generation Config (model + params)",
        type: "json",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "media",
        displayName: "Media URLs",
        type: "url_list",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      prompt: z
        .string()
        .min(1, "prompt must be a non-empty string")
        .refine((v) => v.trim().length > 0, "prompt must not be blank"),
      config: z
        .object({
          model: z
            .string()
            .min(1, "config.model must be a non-empty string")
            .refine((v) => v.trim().length > 0, "config.model must not be blank"),
        })
        .passthrough(),
      media: z.array(HTTP_URL_SCHEMA).optional(),
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    if (!ctx.models || typeof ctx.models.runModel !== "function") {
      throw new FlowInfrastructureError("Flow models port (runModel) is not configured", {
        code: "FLOW_MODELS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const { prompt, config, media } = ctx.params;
    const { model: rawModel, timeoutMs: _ignoredTimeout, ...forwardParams } = config;
    const modelId = rawModel.trim();

    // Domain guard only — all model-specific generation config is validated by `#models/tools` `runModel`.
    const catalogEntry = findCatalogEntry(ctx.models, modelId);
    if (catalogEntry && catalogEntry.domain && catalogEntry.domain !== "image") {
      throw new FlowValidationError(
        `Model "${modelId}" (domain "${catalogEntry.domain}") is not eligible for media.image (requires domain "image")`,
        {
          code: "FLOW_MODEL_DOMAIN_MISMATCH",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId, domain: catalogEntry.domain },
        }
      );
    }

    const mediaUrls = Array.isArray(media) ? media : [];
    let forwardImages;
    if (
      mediaUrls.length > 0 &&
      forwardParams.images === undefined &&
      forwardParams.input_image === undefined
    ) {
      const modelParams = catalogEntry?.parameters || null;
      const supportsImages = Boolean(modelParams && Object.prototype.hasOwnProperty.call(modelParams, "images"));
      const supportsInputImage = Boolean(modelParams && Object.prototype.hasOwnProperty.call(modelParams, "input_image"));

      if (supportsInputImage && !supportsImages && mediaUrls.length === 1) {
        forwardParams.input_image = mediaUrls[0];
      } else {
        forwardImages = mediaUrls;
      }
    }

    let res;
    try {
      res = await ctx.models.runModel({
        modelId,
        prompt,
        params: forwardParams,
        ...(forwardImages ? { images: forwardImages } : {}),
        userId: ctx.userId,
        timeoutMs: ctx.timeoutMs,
        abortSignal: ctx.signal,
      });
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId);
      if (mapped) throw mapped;
      throw err;
    }

    const url = extractFirstImageUrl(res);
    if (!url) {
      throw new FlowExecutionError(`Model "${modelId}" did not return a valid image URL`, {
        code: "FLOW_IMAGE_OUTPUT_MISSING",
        kind: "permanent",
        statusCode: 502,
        nodeId: ctx.nodeId,
        context: { modelId },
      });
    }

    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    return {
      kind: "output",
      outputs: [[{ json: { url, status: "completed" } }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default imageNode;
