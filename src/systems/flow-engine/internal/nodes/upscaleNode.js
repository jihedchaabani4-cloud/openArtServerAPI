/**
 * Built-in Unified Media Upscale Public Base Node (`media.upscale@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import):
 *   - Unified base node supporting BOTH image upscaling (`image_upscale`) and
 *     video upscaling (`video_upscale`) with 3 clean parameters:
 *       1. `model`  (required `model_select` filtered to active `image_upscale` / `video_upscale` models)
 *       2. `media`  (required single public http(s) URL, SSRF-protected)
 *       3. `config` (optional JSON object filtered strictly against `modelSchema.parameters`)
 *   - Routes `media` automatically to `input_image` (image upscalers) or `input_video` (video upscalers).
 *   - Validates filtered inputs via `ctx.models.validateModelInputs` and executes via unified `runModel`.
 *   - Returns ONLY `{ url, status: "completed" }` (no saving to Workspace/Storage).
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

export const DEFAULT_UPSCALE_TIMEOUT_MS = 600_000;
export const MAX_UPSCALE_PROMPT_BYTES = 16_384;
export const ALLOWED_UPSCALE_TASKS = Object.freeze(["image_upscale", "video_upscale"]);

const ALLOWED_TASK_SET = new Set(ALLOWED_UPSCALE_TASKS);
const RESERVED_CONFIG_KEYS = new Set([
  ...BASE_RESERVED_CONFIG_KEYS,
  "media",
  "url",
  "input_image",
  "input_video",
  "images",
  "videos",
  "reference_images",
]);

const MEDIA_URL_SCHEMA = createPublicHttpUrlSchema("media");
const UPSCALE_ERROR_OPTS = Object.freeze({ nodeType: "media.upscale", label: "Upscale" });

function resolveUpscaleKind(modelSchema, modelId, nodeId) {
  if (!modelSchema) {
    return { kind: "image", targetParam: "input_image", allowedDomains: ["upscale", "video"] };
  }

  const tasks = Array.isArray(modelSchema.tasks) ? modelSchema.tasks : [];
  const hasImageTask = tasks.includes("image_upscale");
  const hasVideoTask = tasks.includes("video_upscale");
  const hasUpscaleTask = tasks.some((t) => ALLOWED_TASK_SET.has(t));

  // Fall back to domain === "upscale" only if a lightweight stub schema omits `tasks` altogether
  const isEligible = hasUpscaleTask || (tasks.length === 0 && modelSchema.domain === "upscale");
  if (!isEligible) {
    throw new FlowValidationError(
      `Model "${modelId}" is not eligible for media.upscale (requires task "image_upscale" or "video_upscale")`,
      {
        code: "FLOW_MODEL_DOMAIN_MISMATCH",
        statusCode: 400,
        nodeId,
        context: { modelId, domain: modelSchema.domain, tasks },
      }
    );
  }

  const params = modelSchema.parameters || null;
  const hasInputVideo = Boolean(params && Object.prototype.hasOwnProperty.call(params, "input_video"));
  const hasInputImage = Boolean(params && Object.prototype.hasOwnProperty.call(params, "input_image"));

  if (hasInputVideo || (hasVideoTask && !hasInputImage)) {
    return { kind: "video", targetParam: "input_video", allowedDomains: [modelSchema.domain || "video"] };
  }
  if (hasInputImage || !params || hasImageTask || modelSchema.domain === "upscale") {
    return { kind: "image", targetParam: "input_image", allowedDomains: [modelSchema.domain || "upscale"] };
  }

  throw new FlowValidationError(`Upscale model "${modelId}" does not declare input_image or input_video`, {
    code: "FLOW_MODEL_PARAMS_INVALID",
    statusCode: 400,
    nodeId,
    context: { modelId },
  });
}

export const upscaleNode = {
  defaultTimeoutMs: DEFAULT_UPSCALE_TIMEOUT_MS,

  description: {
    name: "media.upscale",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Upscale Media",
    category: "media",
    summary:
      "General-purpose base node for image and video upscaling via the models port (runModel). Takes model, media URL, and filtered config; returns { url, status } only.",
    capabilities: ["models.upscale"],
    defaultTimeoutMs: DEFAULT_UPSCALE_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Upscaled Media" }],
    properties: [
      {
        key: "model",
        displayName: "Model",
        type: "model_select",
        modelTasks: [...ALLOWED_UPSCALE_TASKS],
        supportsExpressions: true,
        required: true,
      },
      {
        key: "media",
        displayName: "Media URL",
        type: "url",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "config",
        displayName: "Upscale Config",
        type: "json",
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
      media: MEDIA_URL_SCHEMA,
      config: z.record(z.string(), z.unknown()).default({}),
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

    const { model: rawModel, media, config } = ctx.params;
    const modelId = rawModel.trim();

    // 1. Security check: verify model exists, is active, and supports image_upscale or video_upscale
    const modelSchema = resolveModelSchema(ctx.models, modelId, ctx.nodeId, UPSCALE_ERROR_OPTS);
    assertModelActive(modelSchema, modelId, ctx.nodeId, "Upscale");
    const { kind, targetParam, allowedDomains } = resolveUpscaleKind(modelSchema, modelId, ctx.nodeId);

    // 2. Filter config to keep ONLY parameters declared by this upscale model (strip foreign/reserved keys)
    const modelParameters = modelSchema?.parameters || null;
    const { filtered: forwardParams, droppedKeys } = filterConfigForModel(
      config,
      modelParameters,
      RESERVED_CONFIG_KEYS
    );
    if (droppedKeys.length > 0) {
      ctx.logger.debug({ modelId, droppedKeys }, "FLOW_UPSCALE_CONFIG_KEYS_FILTERED");
    }

    if (
      typeof forwardParams.prompt === "string" &&
      Buffer.byteLength(forwardParams.prompt, "utf8") > MAX_UPSCALE_PROMPT_BYTES
    ) {
      throw new FlowValidationError(
        `config.prompt must not exceed ${MAX_UPSCALE_PROMPT_BYTES} UTF-8 bytes`,
        {
          code: "FLOW_MODEL_PARAMS_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
          context: { modelId },
        }
      );
    }

    // 3. Inject validated media URL into the model's exact media input parameter (input_image or input_video)
    forwardParams[targetParam] = media;

    // 4. Validate filtered config values via `#models/tools` validateModelInputs before provider execution
    if (typeof ctx.models.validateModelInputs === "function") {
      try {
        ctx.models.validateModelInputs(modelId, forwardParams, {
          allowedDomains,
          allowSystemOnly: false,
          allowInactive: false,
        });
      } catch (err) {
        const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, UPSCALE_ERROR_OPTS);
        if (mapped) throw mapped;
        throw err;
      }
    }

    // 5. Execute via unified `#models/tools` `runModel`
    let res;
    try {
      res = await ctx.models.runModel({
        modelId,
        params: forwardParams,
        userId: ctx.userId,
        timeoutMs: ctx.timeoutMs,
        abortSignal: ctx.signal,
      });
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, modelId, ctx.nodeId, UPSCALE_ERROR_OPTS);
      if (mapped) throw mapped;
      throw err;
    }

    const url = extractFirstMediaUrl(res, kind === "video" ? ["videos", "images"] : ["images", "videos"]);
    if (!url) {
      throw new FlowExecutionError(`Model "${modelId}" did not return a valid upscaled media URL`, {
        code: "FLOW_UPSCALE_OUTPUT_MISSING",
        kind: "permanent",
        statusCode: 502,
        nodeId: ctx.nodeId,
        context: { modelId, kind },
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

export default upscaleNode;
