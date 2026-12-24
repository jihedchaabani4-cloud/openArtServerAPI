/**
 * Built-in V1 LLM Public Node (`ai.llm@1`, visibility: "public").
 *
 * Pure under Rule R21 (zero static `#models/tools` import): invokes injected
 * `ctx.models.executeLLM(...)` with `userId`, `systemInstruction`, `prompt`,
 * `maxTokens`, `timeoutMs`, and `abortSignal`, normalizing `{ content, text, raw }`
 * into `{ text }`. Safety-neutral in V1 (provider safety applies).
 */
import { z } from "#shared";
import { FlowInfrastructureError } from "../errors.js";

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

export const llmNode = {
  defaultTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,

  description: {
    name: "ai.llm",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "LLM",
    category: "ai",
    summary: "Executes a text prompt via the configured models port and outputs { text }.",
    capabilities: ["models.llm"],
    defaultTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Text Output" }],
    properties: [
      { key: "model", displayName: "Model", type: "string", default: DEFAULT_LLM_MODEL, required: false },
      { key: "systemPrompt", displayName: "System Prompt", type: "string", multiline: true, supportsExpressions: true, required: false },
      { key: "prompt", displayName: "Prompt", type: "string", multiline: true, supportsExpressions: true, required: true },
      { key: "maxTokens", displayName: "Max Tokens", type: "number", required: false },
    ],
  },

  paramsSchema: z.object({
    model: z.string().trim().min(1).default(DEFAULT_LLM_MODEL),
    systemPrompt: z.string().optional(),
    prompt: z
      .string()
      .min(1, "prompt must be a non-empty string")
      .refine((v) => v.trim().length > 0, "prompt must not be blank"),
    maxTokens: z.number().int().positive("maxTokens must be a positive integer").optional(),
  }),

  async execute(ctx) {
    if (!ctx.models || typeof ctx.models.executeLLM !== "function") {
      throw new FlowInfrastructureError("Flow models port (executeLLM) is not configured", {
        code: "FLOW_MODELS_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const { model, systemPrompt, prompt, maxTokens } = ctx.params;

    const res = await ctx.models.executeLLM({
      model,
      prompt,
      ...(systemPrompt !== undefined ? { systemInstruction: systemPrompt } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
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
