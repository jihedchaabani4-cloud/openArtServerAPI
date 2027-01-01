/**
 * Built-in V1 LLM Base Node (`ai.llm@1`).
 *
 * Pure under Rule R21 (zero static `#models/tools` import): exposes focused
 * parameters (`model`, `systemPrompt`, `prompt`, plus optional `jsonMode` & `temperature`),
 * validates the chosen LLM-domain model when `ctx.models.validateModelInputs` is provided,
 * and invokes injected `ctx.models.runModel(...)`, returning `{ text }` (or `{ text, json }`
 * when `jsonMode: true`). Safety-neutral in V1.
 */
import { z } from "#shared";
import { FlowExecutionError, FlowInfrastructureError } from "../errors.js";
import { isPlainObject, sanitizeValueRecursive } from "../schema/objectUtils.js";
import { extractTextOutput, maybeMapModelValidationError } from "./modelNodeUtils.js";

export const DEFAULT_LLM_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const MAX_JSON_PARSE_ATTEMPTS = 32;
const MAX_JSON_PARSE_TOTAL_CHARS = 262_144;

function tryParseJson(candidate) {
  if (typeof candidate !== "string") return { ok: false, value: undefined };
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, value: undefined };
  try {
    const value = JSON.parse(trimmed);
    if (!isPlainObject(value) && !Array.isArray(value)) {
      return { ok: false, value: undefined };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function extractBalancedJson(text) {
  const len = text.length;
  const stack = [];
  const nestedCandidates = [];
  let inString = false;
  let escaped = false;
  let parseAttempts = 0;
  let parsedChars = 0;

  const attemptSpan = (start, end) => {
    const spanLen = end - start;
    if (parseAttempts >= MAX_JSON_PARSE_ATTEMPTS || parsedChars + spanLen > MAX_JSON_PARSE_TOTAL_CHARS) {
      return null;
    }
    parseAttempts += 1;
    parsedChars += spanLen;
    return tryParseJson(text.slice(start, end));
  };

  for (let i = 0; i < len; i += 1) {
    const ch = text[i];
    if (stack.length === 0) {
      if (ch === "{") {
        stack.push({ close: "}", start: i });
      } else if (ch === "[") {
        stack.push({ close: "]", start: i });
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push({ close: "}", start: i });
    } else if (ch === "[") {
      stack.push({ close: "]", start: i });
    } else if (ch === "}" || ch === "]") {
      const top = stack[stack.length - 1];
      if (top.close !== ch) {
        stack.length = 0;
        inString = false;
        escaped = false;
        continue;
      }
      stack.pop();
      if (stack.length === 0) {
        const parsed = attemptSpan(top.start, i + 1);
        if (parsed === null) break;
        if (parsed.ok) return parsed;
      } else if (nestedCandidates.length < MAX_JSON_PARSE_ATTEMPTS) {
        nestedCandidates.push({ start: top.start, end: i + 1 });
      }
    }
  }

  for (const span of nestedCandidates) {
    const parsed = attemptSpan(span.start, span.end);
    if (parsed === null) break;
    if (parsed.ok) return parsed;
  }

  return { ok: false, value: undefined };
}

function extractJsonOutput(res, text, nodeId) {
  let rawParsed;
  if (res?.json !== undefined && res?.json !== null && (isPlainObject(res.json) || Array.isArray(res.json))) {
    rawParsed = res.json;
  } else {
    let parsed = tryParseJson(text);
    if (!parsed.ok && typeof text === "string") {
      const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
      let match;
      while ((match = fenceRe.exec(text)) !== null) {
        parsed = tryParseJson(match[1]);
        if (parsed.ok) break;
      }
    }
    if (!parsed.ok && typeof text === "string") {
      parsed = extractBalancedJson(text);
    }
    if (!parsed.ok) {
      throw new FlowExecutionError("LLM did not return valid JSON", {
        code: "FLOW_LLM_INVALID_JSON",
        kind: "transient",
        statusCode: 502,
        nodeId,
      });
    }
    rawParsed = parsed.value;
  }

  return sanitizeValueRecursive(rawParsed, {
    nodeId,
    label: "ai.llm jsonMode output",
    plainJsonOnly: true,
  });
}

export const llmNode = {
  description: {
    name: "ai.llm",
    version: 1,
    layer: "base",
    displayName: "LLM",
    category: "ai",
    summary:
      "Runs a selected LLM model via the models port (runModel) using model, systemPrompt, prompt, and optional jsonMode/temperature.",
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
      {
        key: "jsonMode",
        displayName: "JSON Mode",
        type: "boolean",
        default: false,
        required: false,
      },
      {
        key: "temperature",
        displayName: "Temperature",
        type: "number",
        supportsExpressions: true,
        required: false,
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
    jsonMode: z.boolean().optional(),
    temperature: z.number().finite().min(0).max(2).optional(),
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

    const { model, systemPrompt, prompt, jsonMode, temperature } = ctx.params;

    if (typeof ctx.models.validateModelInputs === "function") {
      const candidateParams = {
        prompt,
        ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      };
      try {
        ctx.models.validateModelInputs(model, candidateParams, {
          allowSystemOnly: true,
          allowInactive: false,
          allowedDomains: ["llm"],
        });
      } catch (err) {
        throw maybeMapModelValidationError(err, model, ctx.nodeId, {
          nodeType: "ai.llm",
          label: "LLM",
          validationCode: "FLOW_MODEL_INVALID",
          fallbackToInvalid: true,
        });
      }
    }

    let res;
    try {
      res = await ctx.models.runModel({
        modelId: model,
        prompt,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(jsonMode !== undefined ? { jsonMode } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        userId: ctx.userId,
        timeoutMs: ctx.timeoutMs,
        abortSignal: ctx.signal,
      });
    } catch (err) {
      const mapped = maybeMapModelValidationError(err, model, ctx.nodeId, {
        nodeType: "ai.llm",
        label: "LLM",
      });
      if (mapped) throw mapped;
      throw err;
    }

    const text = extractTextOutput(res);
    const providerDurationMs =
      typeof res?.durationMs === "number" && Number.isFinite(res.durationMs)
        ? res.durationMs
        : undefined;

    if (jsonMode === true) {
      const parsedJson = extractJsonOutput(res, text, ctx.nodeId);
      return {
        outputs: [[{ json: { text, json: parsedJson } }]],
        ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
      };
    }

    return {
      outputs: [[{ json: { text } }]],
      ...(providerDurationMs !== undefined ? { providerDurationMs } : {}),
    };
  },
};

export default llmNode;
