/**
 * Built-in V1 LLM Public Node (`ai.llm@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import): validates the chosen
 * LLM-domain model when `ctx.models.validateModelInputs` is provided, then invokes
 * injected `ctx.models.runModel(...)` with `modelId`, `prompt`, `systemPrompt`,
 * `images`, `temperature`, `maxTokens`, `top_p`, `jsonMode`, `userId`, `timeoutMs`,
 * and `abortSignal`, normalizing `{ content, text, raw }` into `{ text }` (plus
 * `{ json }` when `jsonMode: true`). Safety-neutral in V1.
 */
import { z } from "#shared";
import { FlowInfrastructureError, FlowValidationError } from "../errors.js";

export const DEFAULT_LLM_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_LLM_TIMEOUT_MS = 60_000;
export const MAX_LLM_IMAGES = 16;

function extractTextOutput(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object") {
    if (typeof res.content === "string") return res.content;
    if (typeof res.text === "string") return res.text;
    if (typeof res.raw === "string") return res.raw;
  }
  return "";
}

function normalizeModelValidationError(err, modelId, nodeId) {
  if (err instanceof FlowValidationError) {
    return err;
  }
  const message = err instanceof Error && err.message ? err.message : `Invalid LLM model "${modelId}"`;
  if (err?.code === "MODEL_DOMAIN_MISMATCH") {
    return new FlowValidationError(message, {
      code: "FLOW_MODEL_DOMAIN_MISMATCH",
      statusCode: 400,
      nodeId,
      context: { modelId },
      cause: err,
    });
  }
  if (err?.statusCode === 404 || err?.name === "ModelsNotFoundError") {
    return new FlowValidationError(message, {
      code: "FLOW_MODEL_NOT_FOUND",
      statusCode: 404,
      nodeId,
      context: { modelId },
      cause: err,
    });
  }
  return new FlowValidationError(message, {
    code: "FLOW_MODEL_INVALID",
    statusCode: 400,
    nodeId,
    context: { modelId },
    cause: err,
  });
}

export const llmNode = {
  defaultTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,

  description: {
    name: "ai.llm",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "LLM",
    category: "ai",
    summary: "Runs any registered LLM model via the models port (runModel) and outputs { text } (plus { json } in jsonMode).",
    capabilities: ["models.llm"],
    defaultTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Text Output" }],
    properties: [
      { key: "model", displayName: "Model", type: "model_select", modelDomain: "llm", default: DEFAULT_LLM_MODEL, supportsExpressions: true, required: false },
      { key: "systemPrompt", displayName: "System Prompt", type: "string", multiline: true, supportsExpressions: true, required: false },
      { key: "prompt", displayName: "Prompt", type: "string", multiline: true, supportsExpressions: true, required: true },
      { key: "images", displayName: "Images", type: "array", supportsExpressions: true, required: false },
      { key: "temperature", displayName: "Temperature", type: "number", min: 0, max: 2, required: false },
      { key: "maxTokens", displayName: "Max Tokens", type: "number", required: false },
      { key: "topP", displayName: "Top P", type: "number", min: 0, max: 1, required: false },
      { key: "jsonMode", displayName: "JSON Mode", type: "boolean", default: false, required: false },
    ],
  },

  paramsSchema: z.object({
    model: z.string().trim().min(1).default(DEFAULT_LLM_MODEL),
    systemPrompt: z.string().optional(),
    prompt: z
      .string()
      .min(1, "prompt must be a non-empty string")
      .refine((v) => v.trim().length > 0, "prompt must not be blank"),
    images: z
      .array(
        z
          .string()
          .min(1, "image entry must be a non-empty string")
          .refine((v) => v.trim().length > 0, "image entry must not be blank")
      )
      .max(MAX_LLM_IMAGES, `images supports at most ${MAX_LLM_IMAGES} items`)
      .optional(),
    temperature: z.number().min(0, "temperature must be >= 0").max(2, "temperature must be <= 2").optional(),
    maxTokens: z.number().int().positive("maxTokens must be a positive integer").optional(),
    topP: z.number().min(0, "topP must be >= 0").max(1, "topP must be <= 1").optional(),
    jsonMode: z.boolean().optional(),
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

    const { model, systemPrompt, prompt, images, temperature, maxTokens, topP, jsonMode } = ctx.params;

    if (typeof ctx.models.validateModelInputs === "function") {
      const candidateParams = {
        prompt,
        ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
        ...(images !== undefined && images.length > 0 ? { images } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        ...(topP !== undefined ? { top_p: topP } : {}),
      };
      try {
        ctx.models.validateModelInputs(model, candidateParams, {
          allowSystemOnly: true,
          allowInactive: false,
          allowedDomains: ["llm"],
        });
      } catch (err) {
        throw normalizeModelValidationError(err, model, ctx.nodeId);
      }
    }

    const extraParams = topP !== undefined ? { top_p: topP } : undefined;
    const res = await ctx.models.runModel({
      modelId: model,
      prompt,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(images !== undefined && images.length > 0 ? { images } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(jsonMode === true ? { jsonMode: true } : {}),
      ...(extraParams ? { params: extraParams } : {}),
      userId: ctx.userId,
      timeoutMs: ctx.timeoutMs,
      abortSignal: ctx.signal,
    });

    const text = extractTextOutput(res);
    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    const outputJson = jsonMode === true ? { text, json: res?.json ?? null } : { text };

    return {
      kind: "output",
      outputs: [[{ json: outputJson }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default llmNode;
