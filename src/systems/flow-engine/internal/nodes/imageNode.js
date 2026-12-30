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
import { createPublicHttpUrlSchema } from "./urlUtils.js";
import {
  BASE_RESERVED_CONFIG_KEYS,
  assertModelActive,
  extractFirstMediaUrl,
  filterConfigForModel,
  maybeMapModelValidationError,
  resolveModelSchema,
} from "./modelNodeUtils.js";

export const DEFAULT_IMAGE_TIMEOUT_MS = 180_000;
export const MAX_IMAGE_PROMPT_BYTES = 16_384;
export const MAX_IMAGE_MEDIA_URLS = 14;

const RESERVED_CONFIG_KEYS = new Set([
  ...BASE_RESERVED_CONFIG_KEYS,
  "prompt",
  "images",
  "input_image",
  "reference_images",
]);

const HTTP_URL_SCHEMA = createPublicHttpUrlSchema("Each media entry");
const IMAGE_ERROR_OPTS = Object.freeze({ nodeType: "media.image", label: "Image" });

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
    const modelSchema = resolveModelSchema(ctx.models, modelId, ctx.nodeId, IMAGE_ERROR_OPTS);
    if (modelSchema) {
      assertModelActive(modelSchema, modelId, ctx.nodeId, "Image");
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
    const { filtered: forwardParams, droppedKeys } = filterConfigForModel(
      config,
      modelParameters,
      RESERVED_CONFIG_KEYS
    );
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
        const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, IMAGE_ERROR_OPTS);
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
      const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, IMAGE_ERROR_OPTS);
      if (mapped) throw mapped;
      throw err;
    }

    const url = extractFirstMediaUrl(res, ["images"]);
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
