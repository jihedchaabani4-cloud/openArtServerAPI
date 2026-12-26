/**
 * Built-in Image Generation Public Node (`media.image@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import):
 *   - Accepts `prompt`, optional reference `media`, and `model` + free-form
 *     generation `params` (nested under `params` or flat passthrough keys).
 *   - Does NOT validate model-specific generation config (`aspect_ratio`,
 *     `resolution`, `quality`, `seed`, etc.); delegates validation and execution
 *     directly to `#models/tools` `runModel(...)`.
 *   - Does NOT save generated files to Workspace/Storage — returns ONLY
 *     `{ url, mimeType }` (plus `images` array when a model returns > 1 image).
 */
import { z } from "#shared";
import { FlowExecutionError, FlowInfrastructureError, FlowValidationError } from "../errors.js";

export const DEFAULT_IMAGE_TIMEOUT_MS = 180_000;

const MEDIA_ITEM_SCHEMA = z.union([
  z.string(),
  z.object({ url: z.string() }).passthrough(),
]);

const MEDIA_INPUT_SCHEMA = z
  .union([
    z.string(),
    z.object({ url: z.string() }).passthrough(),
    z.object({ images: z.array(MEDIA_ITEM_SCHEMA) }).passthrough(),
    z.array(MEDIA_ITEM_SCHEMA),
    z.null(),
  ])
  .optional();

function extractUrlFromMediaItem(item) {
  if (typeof item === "string") {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (item && typeof item === "object" && typeof item.url === "string") {
    const trimmed = item.url.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function normalizeMediaUrls(media) {
  if (media === undefined || media === null) return [];
  if (typeof media === "string") {
    const u = extractUrlFromMediaItem(media);
    return u ? [u] : [];
  }
  if (Array.isArray(media)) {
    const urls = [];
    for (const item of media) {
      const u = extractUrlFromMediaItem(item);
      if (u) urls.push(u);
    }
    return urls;
  }
  if (typeof media === "object") {
    if (Array.isArray(media.images)) {
      return normalizeMediaUrls(media.images);
    }
    const u = extractUrlFromMediaItem(media);
    return u ? [u] : [];
  }
  return [];
}

function inferImageMimeType(url, outputFormat = null) {
  if (typeof url === "string") {
    const cleanPath = url.split("?")[0].split("#")[0].toLowerCase();
    if (cleanPath.endsWith(".jpg") || cleanPath.endsWith(".jpeg")) return "image/jpeg";
    if (cleanPath.endsWith(".webp")) return "image/webp";
    if (cleanPath.endsWith(".gif")) return "image/gif";
    if (cleanPath.endsWith(".avif")) return "image/avif";
    if (cleanPath.endsWith(".png")) return "image/png";
  }
  if (typeof outputFormat === "string") {
    const fmt = outputFormat.trim().toLowerCase();
    if (fmt === "jpg" || fmt === "jpeg") return "image/jpeg";
    if (fmt === "webp") return "image/webp";
    if (fmt === "png") return "image/png";
  }
  return "image/png";
}

function extractImageOutputs(res, outputFormat = null) {
  const candidates = [];
  const rawList =
    Array.isArray(res?.images) && res.images.length > 0
      ? res.images
      : Array.isArray(res?.data?.images) && res.data.images.length > 0
        ? res.data.images
        : [];

  for (const item of rawList) {
    if (typeof item === "string") {
      const url = item.trim();
      if (url) candidates.push({ url, mimeType: inferImageMimeType(url, outputFormat) });
    } else if (item && typeof item === "object") {
      const rawUrl = item.url || item.imageUri || item.uri || item.src;
      if (typeof rawUrl === "string" && rawUrl.trim()) {
        const url = rawUrl.trim();
        const rawMime = item.mimeType || item.contentType || item.mime_type;
        const mimeType =
          typeof rawMime === "string" && rawMime.trim()
            ? rawMime.trim()
            : inferImageMimeType(url, outputFormat);
        candidates.push({ url, mimeType });
      }
    }
  }

  if (candidates.length === 0) {
    const topUrl =
      (typeof res?.data?.url === "string" && res.data.url.trim()) ||
      (typeof res?.url === "string" && res.url.trim()) ||
      null;
    if (topUrl) {
      const rawMime = res?.data?.mimeType || res?.mimeType || res?.contentType;
      const mimeType =
        typeof rawMime === "string" && rawMime.trim()
          ? rawMime.trim()
          : inferImageMimeType(topUrl, outputFormat);
      candidates.push({ url: topUrl, mimeType });
    }
  }

  return candidates;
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
      "Generates image(s) via the models port (runModel) using prompt, optional reference media, and model generation params. Returns { url, mimeType } without saving.",
    capabilities: ["models.image"],
    defaultTimeoutMs: DEFAULT_IMAGE_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Image Output" }],
    properties: [
      {
        key: "model",
        displayName: "Model",
        type: "model_select",
        modelDomain: "image",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "prompt",
        displayName: "Prompt",
        type: "string",
        multiline: true,
        supportsExpressions: true,
        required: true,
      },
      {
        key: "media",
        displayName: "Reference Media",
        type: "media_list",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "params",
        displayName: "Generation Params",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      model: z.string().trim().min(1, "model must be a non-empty string").optional(),
      prompt: z
        .string()
        .min(1, "prompt must be a non-empty string")
        .refine((v) => v.trim().length > 0, "prompt must not be blank"),
      media: MEDIA_INPUT_SCHEMA,
      params: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough()
    .superRefine((data, ctx) => {
      const nestedModel = data.params?.model;
      const hasTopModel = typeof data.model === "string" && data.model.trim().length > 0;
      const hasNestedModel = typeof nestedModel === "string" && nestedModel.trim().length > 0;
      if (!hasTopModel && !hasNestedModel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["model"],
          message: "model is required (provide params.model or top-level model)",
        });
      }
    }),

  async execute(ctx) {
    if (!ctx.models || typeof ctx.models.runModel !== "function") {
      throw new FlowInfrastructureError("Flow models port (runModel) is not configured", {
        code: "FLOW_MODELS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const {
      model: topLevelModel,
      prompt,
      media,
      params: nestedParams,
      timeoutMs: _ignoredNodeTimeoutMs,
      ...extraTopLevelParams
    } = ctx.params;

    const cleanNested = nestedParams && typeof nestedParams === "object" ? { ...nestedParams } : {};
    const nestedModel = typeof cleanNested.model === "string" ? cleanNested.model.trim() : "";
    delete cleanNested.model;
    delete cleanNested.timeoutMs;

    const modelId = (typeof topLevelModel === "string" && topLevelModel.trim()) || nestedModel;

    // Domain guard only — all model-specific generation params are validated by `#models/tools` `runModel`.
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

    // Merge user-provided generation config without node-side schema restrictions
    const forwardParams = {
      ...cleanNested,
      ...extraTopLevelParams,
    };

    const mediaUrls = normalizeMediaUrls(media);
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

    const images = extractImageOutputs(res, forwardParams.output_format);
    if (images.length === 0) {
      throw new FlowExecutionError(`Model "${modelId}" did not return a valid image URL`, {
        code: "FLOW_IMAGE_OUTPUT_MISSING",
        kind: "permanent",
        statusCode: 502,
        nodeId: ctx.nodeId,
        context: { modelId },
      });
    }

    const jsonOutput = images.length === 1 ? images[0] : { ...images[0], images };
    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    return {
      kind: "output",
      outputs: [[{ json: jsonOutput }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default imageNode;
