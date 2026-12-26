/**
 * Built-in Image Generation Public Node (`media.image@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import):
 *   - Exposes 4 parameters: `model` (top-level image model selector), `prompt`,
 *     optional `config` (generation config), and optional `media` (strict http(s) URL list).
 *   - Security & filtering:
 *       1. Verifies the model exists, is active, and belongs strictly to `domain === "image"`.
 *       2. Filters `config` against the model's declared parameter schema, keeping ONLY
 *          config keys supported by the chosen model and stripping any extra/foreign keys
 *          (plus reserved keys `prompt`, `images`, `input_image`, `reference_images`, `model`).
 *       3. Validates the filtered parameters via `ctx.models.validateModelInputs` (and `runModel`).
 *   - Returns ONLY `{ url, status }` (no saving to Workspace/Storage).
 */
import { z } from "#shared";
import { FlowExecutionError, FlowInfrastructureError, FlowValidationError } from "../errors.js";

export const DEFAULT_IMAGE_TIMEOUT_MS = 180_000;
export const MAX_IMAGE_PROMPT_BYTES = 16_384;
export const MAX_IMAGE_MEDIA_URLS = 14;

const INACTIVE_MODEL_STATUSES = new Set(["maintenance", "deprecated", "disabled"]);
const RESERVED_CONFIG_KEYS = new Set([
  "model",
  "prompt",
  "images",
  "input_image",
  "reference_images",
  "output_count",
  "batch_size",
  "timeoutMs",
  "__proto__",
  "constructor",
  "prototype",
]);

function isPrivateOrLocalHostname(rawHost) {
  if (!rawHost) return true;
  const host = rawHost.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }

  // IPv6 unique local (fc00::/7 -> fc/fd), link-local (fe80::/10 -> fe8/fe9/fea/feb), or IPv4-mapped (::ffff:)
  if (host.includes(":")) {
    if (/^(fc|fd)/i.test(host) || /^fe[89ab]/i.test(host)) {
      return true;
    }
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mappedV4) {
      return isPrivateOrLocalHostname(mappedV4[1]);
    }
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(host)) {
      return true;
    }
    return false;
  }

  // Pure integer / hex / octal IPv4 encodings (e.g., 2130706433, 0x7f000001) -> reject fail-closed
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  // Standard dotted IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  return false;
}

function isSafePublicHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return !isPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

const HTTP_URL_SCHEMA = z
  .string()
  .trim()
  .url("Each media entry must be a valid URL")
  .refine(isSafePublicHttpUrl, "Each media entry must be a public http(s) URL");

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

function maybeMapModelValidationError(err, modelId, nodeId) {
  if (!err || typeof err !== "object") return null;
  if (err instanceof FlowValidationError) return err;
  const name = err.name || "";
  if (err.code === "MODEL_DOMAIN_MISMATCH") {
    return new FlowValidationError(
      err.message || `Model "${modelId}" is not eligible for media.image (requires domain "image")`,
      {
        code: "FLOW_MODEL_DOMAIN_MISMATCH",
        statusCode: 400,
        nodeId,
        context: { modelId },
        cause: err,
      }
    );
  }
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
    return new FlowValidationError(err.message || `Invalid generation config for "${modelId}"`, {
      code: "FLOW_MODEL_PARAMS_INVALID",
      statusCode: 400,
      nodeId,
      context: { modelId, ...(err.code ? { upstreamCode: err.code } : {}) },
      cause: err,
    });
  }
  return null;
}

function resolveModelSchema(modelsPort, modelId, nodeId) {
  if (typeof modelsPort?.getModelSchema === "function") {
    try {
      return modelsPort.getModelSchema(modelId);
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, modelId, nodeId);
      if (mapped) throw mapped;
      throw err;
    }
  }
  if (typeof modelsPort?.getCatalog === "function") {
    const catalog = modelsPort.getCatalog({ includeSystem: true }) || [];
    const found = catalog.find((m) => m.id === modelId || m.modelId === modelId) || null;
    if (!found) {
      throw new FlowValidationError(`Image model "${modelId}" not found`, {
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

function filterConfigForModel(rawConfig, modelParameters) {
  const safeConfig = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const filtered = {};
  const droppedKeys = [];

  for (const [key, value] of Object.entries(safeConfig)) {
    if (RESERVED_CONFIG_KEYS.has(key)) {
      droppedKeys.push(key);
      continue;
    }
    if (modelParameters && !Object.prototype.hasOwnProperty.call(modelParameters, key)) {
      droppedKeys.push(key);
      continue;
    }
    if (value !== undefined) {
      filtered[key] = value;
    }
  }

  return { filtered, droppedKeys };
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
      "Generates an image via the models port (runModel) using an image model, prompt, filtered model config, and optional media URL list. Returns { url, status } only.",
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
        key: "config",
        displayName: "Generation Config",
        type: "json",
        supportsExpressions: true,
        required: false,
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
      model: z
        .string()
        .min(1, "model must be a non-empty string")
        .refine((v) => v.trim().length > 0, "model must not be blank"),
      prompt: z
        .string()
        .min(1, "prompt must be a non-empty string")
        .refine((v) => v.trim().length > 0, "prompt must not be blank")
        .refine(
          (v) => Buffer.byteLength(v, "utf8") <= MAX_IMAGE_PROMPT_BYTES,
          `prompt must not exceed ${MAX_IMAGE_PROMPT_BYTES} UTF-8 bytes`
        ),
      config: z.record(z.string(), z.unknown()).default({}),
      media: z
        .array(HTTP_URL_SCHEMA)
        .max(MAX_IMAGE_MEDIA_URLS, `media must contain at most ${MAX_IMAGE_MEDIA_URLS} URLs`)
        .optional(),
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

    const { model: rawModel, prompt, config, media } = ctx.params;
    const modelId = rawModel.trim();

    // 1. Security check: verify model exists, is active, and is strictly an "image" domain model
    const modelSchema = resolveModelSchema(ctx.models, modelId, ctx.nodeId);
    if (modelSchema) {
      const status = modelSchema.status || "active";
      if (INACTIVE_MODEL_STATUSES.has(status)) {
        throw new FlowValidationError(`Image model "${modelId}" is currently ${status} and unavailable`, {
          code: "FLOW_MODEL_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId, status },
        });
      }
      if (modelSchema.domain !== "image") {
        throw new FlowValidationError(
          `Model "${modelId}" (domain "${modelSchema.domain}") is not eligible for media.image (requires domain "image")`,
          {
            code: "FLOW_MODEL_DOMAIN_MISMATCH",
            statusCode: 400,
            nodeId: ctx.nodeId,
            context: { modelId, domain: modelSchema.domain },
          }
        );
      }
    }

    // 2. Filter config to keep ONLY parameters supported by this model (drop extra/foreign keys)
    const modelParameters = modelSchema?.parameters || null;
    const { filtered: forwardParams, droppedKeys } = filterConfigForModel(config, modelParameters);
    if (droppedKeys.length > 0) {
      ctx.logger.debug({ modelId, droppedKeys }, "FLOW_IMAGE_CONFIG_KEYS_FILTERED");
    }

    // 3. Map strict media URL list to model's supported media input parameter (fail closed if unsupported)
    const mediaUrls = Array.isArray(media) ? media : [];
    let forwardImages;
    if (mediaUrls.length > 0) {
      const supportsImages = Boolean(modelParameters && Object.prototype.hasOwnProperty.call(modelParameters, "images"));
      const supportsInputImage = Boolean(modelParameters && Object.prototype.hasOwnProperty.call(modelParameters, "input_image"));

      if (modelParameters && !supportsImages && !supportsInputImage) {
        throw new FlowValidationError(`Model "${modelId}" does not support reference media inputs`, {
          code: "FLOW_MODEL_PARAMS_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId },
        });
      }

      if (supportsInputImage && !supportsImages) {
        if (mediaUrls.length > 1) {
          throw new FlowValidationError(`Model "${modelId}" supports at most 1 reference media URL`, {
            code: "FLOW_MODEL_PARAMS_INVALID",
            statusCode: 400,
            nodeId: ctx.nodeId,
            context: { modelId, mediaCount: mediaUrls.length },
          });
        }
        forwardParams.input_image = mediaUrls[0];
      } else {
        forwardImages = mediaUrls;
      }
    }

    // 4. Validate filtered config values + domain via `#models/tools` validateModelInputs before provider execution
    if (typeof ctx.models.validateModelInputs === "function") {
      const candidateParams = {
        ...forwardParams,
        prompt,
        ...(forwardImages ? { images: forwardImages } : {}),
      };
      try {
        ctx.models.validateModelInputs(modelId, candidateParams, {
          allowedDomains: ["image"],
          allowSystemOnly: false,
          allowInactive: false,
        });
      } catch (err) {
        const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId);
        if (mapped) throw mapped;
        throw err;
      }
    }

    // 5. Execute via unified `#models/tools` `runModel`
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
