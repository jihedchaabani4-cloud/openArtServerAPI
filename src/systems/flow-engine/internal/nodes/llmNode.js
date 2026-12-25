/**
 * Built-in V1 LLM Public Node (`ai.llm@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import): exposes 3 focused
 * parameters (`model`, `systemPrompt`, `prompt`), validates the chosen LLM-domain
 * model when `ctx.models.validateModelInputs` is provided, and invokes injected
 * `ctx.models.runModel(...)`, normalizing `{ content, text, raw }` into `{ text }`.
 * Safety-neutral in V1.
 */
import { z } from "#shared";
import { FlowInfrastructureError, FlowValidationError } from "../errors.js";

export const DEFAULT_LLM_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_LLM_TIMEOUT_MS = 60_000;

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
    summary: "Runs a selected LLM model via the models port (runModel) using model, systemPrompt, and prompt.",
    capabilities: ["models.llm"],
    defaultTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Text Output" }],
    properties: [
      {
        key: "model",
        displayName: "Model",
        type: "model_select",
        modelDomain: "llm",
        default: DEFAULT_LLM_MODEL,
        supportsExpressions: true,
        required: false,
      },
      {
        key: "systemPrompt",
        displayName: "System Prompt",
        type: "string",
        multiline: true,
        supportsExpressions: true,
        required: false,
      },
      {
        key: "prompt",
        displayName: "Prompt",
        type: "string",
        multiline: true,
        supportsExpressions: true,
        required: true,
      },
    ],
  },

  paramsSchema: z.object({
    model: z.string().trim().min(1).default(DEFAULT_LLM_MODEL),
    systemPrompt: z.string().optional(),
    prompt: z
      .string()
      .min(1, "prompt must be a non-empty string")
      .refine((v) => v.trim().length > 0, "prompt must not be blank"),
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

    const { model, systemPrompt, prompt } = ctx.params;

    if (typeof ctx.models.validateModelInputs === "function") {
      const candidateParams = {
        prompt,
        ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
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

    const res = await ctx.models.runModel({
      modelId: model,
      prompt,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      userId: ctx.userId,
      timeoutMs: ctx.timeoutMs,
      abortSignal: ctx.signal,
    });

    const text = extractTextOutput(res);
    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    return {
      kind: "output",
      outputs: [[{ json: { text } }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default llmNode;
